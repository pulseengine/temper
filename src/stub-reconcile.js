/**
 * Apply the standard to a repo once its default branch gains a required
 * workflow's stub (standards.stub_reconcile, off by default).
 *
 * The owner pushes each stub (the temper App has no workflows permission).
 * Until now a /configure-repo had to follow, so that the stub's context became
 * required. This does that step from the push itself, under these conditions:
 *
 *   stubPushTarget  (webhook, payload only): a non-forced push to the default
 *                   branch of a repo temper governs, adding or modifying a
 *                   required workflow's path.
 *   reconcileStub   (scheduler task): every commit of that push touching the
 *                   path is verified and committed by an allowed user (or
 *                   merged by GitHub for an allowed author); the file at the
 *                   head equals the template rendered at the pin; every run of
 *                   the stub's check on the head passed. Only then does it run
 *                   the standards enforcement (managed ruleset, never
 *                   templates, labels or file pushes).
 *
 * A 404 or a failed condition refuses; a pending run or a read that may
 * succeed later (5xx, rate limit) is retried. A refused or missed repo stays visible in the
 * report as drift, and /configure-repo stays the manual path.
 */

import { commandAllowlist } from './authorization.js';
import { stubState } from './standards.js';

export const STUB_RECONCILE_TASK = 'stub-reconcile';

/** Attempts while the stub's run is pending: backoff 1, 2, 4 ... 60 min, about 2 h. */
export const STUB_RECONCILE_ATTEMPTS = 8;

/** Thrown while the stub's check run has not completed; the task store retries. */
export class StubRunPending extends Error {}

const skip = (reason) => ({ target: null, reason });

/**
 * Decide from a push payload alone whether a reconcile task is due.
 * @returns {{target: object|null, reason: string}}
 */
export function stubPushTarget(payload, std, { isControlSurface = () => false } = {}) {
  if (!std?.enabled || std.stub_reconcile !== true) return skip('standards.stub_reconcile off');
  const r = payload?.repository;
  if (!r?.name || !r.default_branch) return skip('no repository in the payload');
  if (payload.deleted || payload.forced) return skip('branch deleted or force-pushed');
  if (payload.ref !== `refs/heads/${r.default_branch}`) return skip('not the default branch');
  if (r.archived) return skip('archived');
  if (r.fork && !std.include_forks) return skip('fork');
  const owner = r.owner?.login || r.owner?.name;
  if (!owner) return skip('no owner in the payload');
  if (isControlSurface(`${owner}/${r.name}`)) return skip('control-surface repo');
  if (!/^[0-9a-f]{40}$/.test(String(payload.after || ''))) return skip('no head commit');

  const workflows = std.required_workflows.filter((w) => (payload.commits || []).some((c) =>
    (c.added || []).includes(w.path) || (c.modified || []).includes(w.path)));
  if (workflows.length === 0) return skip('no required workflow stub added or modified');
  const commits = [...new Set((payload.commits || [])
    .filter((c) => workflows.some((w) => (c.added || []).includes(w.path) || (c.modified || []).includes(w.path)))
    .map((c) => c.id))];
  return {
    target: { owner, repo: r.name, sha: payload.after, defaultBranch: r.default_branch, paths: workflows.map((w) => w.path), commits },
    reason: 'stub added or modified on the default branch'
  };
}

/** The task-store key: one task per repo and head commit, never repeated. */
export function stubTaskKey(t) {
  return `${STUB_RECONCILE_TASK}:${t.owner}/${t.repo}@${t.sha}`;
}

/** Thrown on a read that may succeed later (5xx, rate limit); the task store retries. */
export class StubReadRetry extends Error {}

/** null on 404 (refuse); any other failure throws StubReadRetry. */
async function read(octokit, route, params) {
  try {
    return (await octokit.request(route, params)).data;
  } catch (err) {
    if (err?.status === 404) return null;
    throw new StubReadRetry(`${route}: ${err?.status || 'error'}`);
  }
}

/**
 * A verified commit whose committer is an allowed user, or GitHub's web-flow
 * (a merge in the UI or the queue, which GitHub signs) for an allowed author.
 * The committer is what the signature binds; the author alone can be set by
 * anyone who signs with their own key.
 */
function allowedCommit(c, allowedUsers) {
  if (c?.commit?.verification?.verified !== true) return 'not verified';
  const committer = c.committer?.login;
  if (allowedUsers.includes(committer)) return null;
  if (committer === 'web-flow' && allowedUsers.includes(c.author?.login)) return null;
  return 'not committed by an allowed user';
}

/**
 * The scheduler task. Returns {applied, reason, actions}; throws
 * StubRunPending while the stub's run on the head is not complete.
 *
 * @param {object} deps
 * @param {object} deps.std           getStandards(config)
 * @param {string[]} deps.allowedUsers config.allowed_command_users
 * @param {Function} deps.applyStandards async (owner, repo) => {actions}
 */
export async function reconcileStub(octokit, task, { std, allowedUsers, applyStandards }) {
  const { owner, repo, sha, defaultBranch, paths = [], commits = [] } = task || {};
  const refuse = (reason) => ({ applied: false, reason, actions: [] });
  if (!std?.enabled || std.stub_reconcile !== true) return refuse('standards.stub_reconcile off');
  if (!commandAllowlist({ allowed_command_users: allowedUsers })) return refuse('no usable allowed_command_users list');
  if (commits.length === 0 || paths.length === 0) return refuse('no stub commit in the task');

  // Every commit that touched the stub: verified, authored by an allowed user.
  for (const id of commits) {
    const c = await read(octokit, 'GET /repos/{owner}/{repo}/commits/{ref}', { owner, repo, ref: id });
    if (!c) return refuse(`commit ${String(id).slice(0, 7)} unreadable`);
    const why = allowedCommit(c, allowedUsers);
    if (why) return refuse(`commit ${String(id).slice(0, 7)} ${why}`);
  }

  for (const p of paths) {
    const wf = std.required_workflows.find((w) => w.path === p);
    if (!wf) return refuse(`${p} is no longer a required workflow`);
    // The file at the head equals the template at the pin.
    const file = await read(octokit, 'GET /repos/{owner}/{repo}/contents/{path}', { owner, repo, path: p, ref: sha });
    if (!file || typeof file.content !== 'string') return refuse(`${p} unreadable at the head`);
    const state = {
      workflowFiles: [p],
      workflowText: new Map([[p, Buffer.from(file.content, 'base64').toString('utf8')]]),
      branch: defaultBranch
    };
    const stub = stubState(state, wf);
    if (stub !== 'matches') return refuse(`${p} ${stub === 'differs' ? 'differs from the template at the pin' : 'could not be compared'}`);

    // The stub's own run on the head passed: runs of that name from the app
    // the required check is bound to, every one of them a success.
    const runs = await read(octokit, 'GET /repos/{owner}/{repo}/commits/{ref}/check-runs',
      { owner, repo, ref: sha, check_name: wf.context, app_id: std.checks_app_id, filter: 'latest', per_page: 100 });
    if (!runs || !Array.isArray(runs.check_runs)) return refuse(`check runs for ${wf.context} unreadable`);
    const list = runs.check_runs;
    const failed = list.filter((r) => r.status === 'completed' && !['success', 'cancelled'].includes(r.conclusion));
    if (failed.length > 0) return refuse(`${wf.context} did not pass on ${sha.slice(0, 7)}`);
    // None yet, still running, or cancelled by a later push's run: retry.
    if (list.length === 0 || list.some((r) => r.status !== 'completed' || r.conclusion !== 'success')) {
      throw new StubRunPending(`${wf.context} has not passed yet on ${sha.slice(0, 7)}`);
    }
  }

  const res = await applyStandards(owner, repo);
  return { applied: true, reason: 'stub verified', actions: res?.actions || [] };
}
