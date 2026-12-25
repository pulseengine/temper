/**
 * Org standards: one definition of "intended", one drift function, one apply.
 *
 *   snapshot  — everything GitHub reports about a repo's enforcement state
 *               (repo settings, classic protection, every ruleset in full,
 *               the effective rules on the default branch, workflow files).
 *   evaluate  — snapshot × standards → findings (rule / intended / actual /
 *               drift / how it gets fixed). Pure; the dashboard, the CLI and
 *               the dry-run all read this, so there is no second definition.
 *   enforce   — the writes that close the auto-fixable drift. The dry-run runs
 *               this exact function against an octokit that records writes
 *               instead of sending them, so the plan is what apply would do.
 *
 * What the rules mean (config.yml `standards:` documents the knobs):
 *   required_checks      a non-empty set of required status checks that binds
 *                        admins (rule 1: never merge around red).
 *   no_bypass            classic protection has enforce_admins, and no ruleset
 *                        on the default branch lists bypass actors (rule 1).
 *                        enforce_admins off can be an accepted deviation.
 *   required_signatures  signed commits on the default branch (rule 2).
 *   update_branch        "Always suggest updating PR branches" off; strict
 *                        up-to-date off on merge-queue repos (rule 3).
 *   hostname_scan        the hostname-scan stub is present and required (rule 4).
 *   tag_protection       release tags cannot be deleted or force-moved; who may
 *                        bypass is limited to the standard's list (rule 5).
 *   accepted deviations  standards.accepted_deviations names differences the
 *                        owner accepted; they report as divergent_declared.
 *   pull_request, merge_queue, merge_methods, auto_merge  supporting settings.
 */

import { analyzeGateSkips, remoteReusableCalls, PROBE_CONTRACT } from './gate-skip.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getLogger } from './logger.js';
import {
  actorAllowed,
  assertBypassRead,
  ensureRepositoryRuleset,
  readRuleset,
  updateRuleset,
  requiredContexts,
  rulesRead,
  isRepositoryOwned,
  releaseActors,
  releasesStop,
  rulesetUpdate,
  weakenedBy,
  translateBranchProtectionToRuleset,
  TEMPER_RULESET_NAME
} from './rulesets.js';

export const TEMPER_TAG_RULESET_NAME = 'tag-v-protection';
import { SHA_RE } from './standards-schema.js';

export { validateStandards } from './standards-schema.js';

// RepositoryRole 5 is the built-in "admin" role.
const DEFAULT_TAG_BYPASS = [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }];

// The differences from the standard the owner may accept (report-only).
export const DEVIATIONS = ['enforce_admins', 'required_reviews'];

export function getStandards(config = {}) {
  const s = config?.standards || {};
  const tp = s.tag_protection || {};
  return {
    enabled: s.enabled === true,
    include_forks: s.include_forks === true,
    // Reconcile a repo when a verified push to its default branch adds a
    // required workflow's stub (stub-reconcile.js). Off by default.
    stub_reconcile: s.stub_reconcile === true,
    required_signatures: s.required_signatures !== false,
    no_bypass: s.no_bypass !== false,
    accepted_deviations: new Set(Array.isArray(s.accepted_deviations) ? s.accepted_deviations : []),
    fix_foreign_bypass: s.fix_foreign_bypass !== false,
    require_status_checks: s.require_status_checks !== false,
    require_pull_request: s.require_pull_request !== false,
    merge_queue_repos: s.merge_queue?.repos || [],
    queue_strict: s.merge_queue?.strict_up_to_date ?? false,
    merge: config?.settings?.merge || {},
    tag_protection: {
      enabled: tp.enabled !== false,
      include: tp.include || ['refs/tags/v*'],
      name: tp.name || TEMPER_TAG_RULESET_NAME,
      rules: Array.isArray(tp.rules) && tp.rules.length ? tp.rules : ['deletion', 'update'],
      bypass_actors: Array.isArray(tp.bypass_actors) ? tp.bypass_actors : DEFAULT_TAG_BYPASS
    },
    required_workflows: s.required_workflows || [],
    repos: s.repos || {},
    // The app a check temper names itself must come from (temper#100).
    checks_app_id: Number.isInteger(s.checks_app_id) ? s.checks_app_id : GITHUB_ACTIONS_APP_ID,
    managed_ruleset_name: config?.rulesets?.name || TEMPER_RULESET_NAME
  };
}

// ── Snapshot ────────────────────────────────────────────────────────────────

async function getWithStatus(octokit, route, params) {
  try {
    const res = await octokit.request(route, params);
    return { status: res.status || 200, body: res.data };
  } catch (err) {
    return { status: err.status || 0, body: { message: err.message } };
  }
}

/** Remote reusable workflows read per repository; more are reported unread. */
const MAX_REMOTE_WORKFLOWS = 20;

/** Fetch a repo's enforcement snapshot (read-only). */
export async function fetchSnapshot(octokit, owner, name) {
  const repo = await getWithStatus(octokit, 'GET /repos/{owner}/{repo}', { owner, repo: name });
  const branch = repo.body?.default_branch || 'main';
  const p = { owner, repo: name, branch };
  const protection = await getWithStatus(octokit, 'GET /repos/{owner}/{repo}/branches/{branch}/protection', p);
  const branchRules = await getWithStatus(octokit, 'GET /repos/{owner}/{repo}/rules/branches/{branch}', {
    ...p,
    per_page: 100
  });
  const list = await getWithStatus(octokit, 'GET /repos/{owner}/{repo}/rulesets', {
    owner,
    repo: name,
    includes_parents: true,
    per_page: 100
  });
  const items = [];
  if (list.status === 200 && Array.isArray(list.body)) {
    for (const rs of list.body) {
      const full = await getWithStatus(octokit, 'GET /repos/{owner}/{repo}/rulesets/{ruleset_id}', {
        owner,
        repo: name,
        ruleset_id: rs.id
      });
      items.push(full.status === 200 ? full.body : { ...rs, _fetch_status: full.status });
    }
  }
  const workflows = await getWithStatus(octokit, 'GET /repos/{owner}/{repo}/contents/{path}', {
    owner,
    repo: name,
    path: '.github/workflows',
    ref: branch
  });
  // Workflow texts and the probe contract, for the skipped-required-check
  // analysis (gate-skip.js). Absent from older sweep caches: then that
  // finding is not evaluated.
  const workflowTexts = [];
  const workflowUnread = []; // listed but not read: {path, status}
  if (workflows.status === 200 && Array.isArray(workflows.body)) {
    for (const f of workflows.body) {
      if (!/\.ya?ml$/.test(f.name || '')) continue;
      const file = await getWithStatus(octokit, 'GET /repos/{owner}/{repo}/contents/{path}', {
        owner, repo: name, path: f.path || `.github/workflows/${f.name}`, ref: branch
      });
      if (file.status === 200 && typeof file.body?.content === 'string') {
        workflowTexts.push({ path: f.path || `.github/workflows/${f.name}`, text: Buffer.from(file.body.content, 'base64').toString('utf8') });
      } else {
        workflowUnread.push({ path: f.path || `.github/workflows/${f.name}`, status: file.status });
      }
    }
  }
  // A fork's upstream workflow names (one listing of the parent's default
  // branch), so ci.concurrency checks only the workflows the fork added.
  let upstreamWorkflows = null;
  const parent = repo.body?.fork === true ? repo.body?.parent : null;
  if (parent?.owner?.login && parent?.name) {
    const up = await getWithStatus(octokit, 'GET /repos/{owner}/{repo}/contents/{path}', {
      owner: parent.owner.login, repo: parent.name, path: '.github/workflows', ref: parent.default_branch || undefined
    });
    upstreamWorkflows = {
      status: up.status,
      names: up.status === 200 && Array.isArray(up.body) ? up.body.map((f) => f.name) : []
    };
  }
  // A fork's own workflows that cannot run: Actions off for the repo, or a
  // workflow disabled manually or for inactivity. null when unread.
  let forkActions = null;
  if (repo.body?.fork === true) {
    const perm = await getWithStatus(octokit, 'GET /repos/{owner}/{repo}/actions/permissions', { owner, repo: name });
    const enabled = perm.status === 200 ? perm.body?.enabled !== false : null;
    let disabled = [];
    if (enabled) {
      const wfs = await getWithStatus(octokit, 'GET /repos/{owner}/{repo}/actions/workflows', { owner, repo: name, per_page: 100 });
      disabled = wfs.status === 200 && Array.isArray(wfs.body?.workflows)
        ? wfs.body.workflows.filter((w) => w.state === 'disabled_manually' || w.state === 'disabled_inactivity').map((w) => w.path)
        : [];
    }
    forkActions = { enabled, disabled };
  }
  // Remote reusable workflows the default branch calls: read only those in
  // this org pinned to a full commit sha, at that sha (temper#103). The rest
  // keep their reason and surface as required_unmatched.
  const remoteWorkflows = [];
  for (const call of remoteReusableCalls(workflowTexts, owner).slice(0, MAX_REMOTE_WORKFLOWS)) {
    if (!call.fetchable) {
      remoteWorkflows.push({ uses: call.uses, reason: call.reason });
      continue;
    }
    const file = await getWithStatus(octokit, 'GET /repos/{owner}/{repo}/contents/{path}', {
      owner: call.owner, repo: call.repo, path: call.path, ref: call.ref
    });
    remoteWorkflows.push(file.status === 200 && typeof file.body?.content === 'string'
      ? { uses: call.uses, text: Buffer.from(file.body.content, 'base64').toString('utf8') }
      : { uses: call.uses, reason: `could not be read at the pin (status ${file.status})` });
  }
  const probe = await getWithStatus(octokit, 'GET /repos/{owner}/{repo}/contents/{path}', {
    owner, repo: name, path: PROBE_CONTRACT, ref: branch
  });
  // The repo's mirror of its required checks (report check
  // protection.required_contexts_mirror): {status, text}.
  const rc = await getWithStatus(octokit, 'GET /repos/{owner}/{repo}/contents/{path}', {
    owner, repo: name, path: '.github/required-contexts.txt', ref: branch
  });
  const requiredContextsFile = {
    status: rc.status === 200 && typeof rc.body?.content !== 'string' ? 404 : rc.status,
    text: rc.status === 200 && typeof rc.body?.content === 'string' ? Buffer.from(rc.body.content, 'base64').toString('utf8') : null
  };
  // .github/dependabot.yml (or .yaml) and the repo's label names, for
  // labels.synced. status 404 = no dependabot file.
  let dependabotFile = { status: 404, text: null };
  for (const p of ['.github/dependabot.yml', '.github/dependabot.yaml']) {
    const d = await getWithStatus(octokit, 'GET /repos/{owner}/{repo}/contents/{path}', { owner, repo: name, path: p, ref: branch });
    if (d.status === 404) continue;
    dependabotFile = d.status === 200 && typeof d.body?.content === 'string'
      ? { status: 200, text: Buffer.from(d.body.content, 'base64').toString('utf8') }
      : { status: d.status === 200 ? 404 : d.status, text: null };
    break;
  }
  let repoLabels = null;
  if (dependabotFile.status === 200) {
    try {
      const all = await octokit.paginate('GET /repos/{owner}/{repo}/labels', { owner, repo: name, per_page: 100 });
      repoLabels = { status: 200, names: all.map((l) => l.name) };
    } catch (err) {
      repoLabels = { status: err.status || 0, names: [] };
    }
  }
  return {
    name,
    owner,
    repo,
    dependabotFile,
    repoLabels,
    protection,
    branchRules,
    // complete: the answer was a list (a 200 that is not one holds no items).
    rulesets: { status: list.status, body: list.status === 200 ? undefined : list.body, items, complete: list.status === 200 && Array.isArray(list.body) },
    workflows,
    workflowTexts,
    workflowUnread,
    upstreamWorkflows,
    forkActions,
    remoteWorkflows,
    // The contract's text (null when absent): which outputs it probes or exempts.
    requiredContextsFile,
    probeContract: probe.status === 200 && typeof probe.body?.content === 'string'
      ? Buffer.from(probe.body.content, 'base64').toString('utf8')
      : null
  };
}

/**
 * Load a snapshot from a sweep cache directory (one dir per repo holding
 * repo.json, protection.json, branch_rules.json, rulesets_list.json,
 * ruleset_<id>.json, workflows.json — each `{status, body}`). Lets the
 * evaluation run offline on data gathered by any read-only sweep.
 */
export function loadSnapshotDir(dir, owner = 'pulseengine') {
  const read = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const list = read('rulesets_list.json');
  const items = list.status === 200 ? (list.body || []).map((r) => {
    const f = `ruleset_${r.id}.json`;
    if (!fs.existsSync(path.join(dir, f))) return { ...r, _fetch_status: 0 };
    const full = read(f);
    return full.status === 200 ? full.body : { ...r, _fetch_status: full.status };
  }) : [];
  return {
    name: path.basename(dir),
    owner,
    repo: read('repo.json'),
    protection: read('protection.json'),
    branchRules: read('branch_rules.json'),
    rulesets: { status: list.status, body: list.status === 200 ? undefined : list.body, items },
    workflows: read('workflows.json'),
    // Optional: caches written before the stub comparison carry no texts.
    ...(fs.existsSync(path.join(dir, 'workflow_texts.json')) ? { workflowTexts: read('workflow_texts.json') } : {})
  };
}

// ── Derivation ──────────────────────────────────────────────────────────────

const uniq = (xs) => [...new Set(xs)];

/** GitHub Actions' app id: the integration a workflow job's check run comes from. */
export const GITHUB_ACTIONS_APP_ID = 15368;

function globToRegExp(glob) {
  const esc = (part) => part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*');
  return new RegExp('^' + glob.split('**').map(esc).join('.*') + '$');
}

function tagRulesetCovers(rs, sampleRef) {
  const inc = rs?.conditions?.ref_name?.include || [];
  const exc = rs?.conditions?.ref_name?.exclude || [];
  const hit = (pats) => pats.some((p) => p === '~ALL' || globToRegExp(p).test(sampleRef));
  return hit(inc) && !hit(exc);
}

/** The release-tag patterns a repo is held to: per-repo tag_include, else the org default. */
export function tagIncludeFor(std, repo) {
  const own = std.repos?.[repo]?.tag_include;
  return Array.isArray(own) && own.length ? own : std.tag_protection.include;
}

/**
 * Do the release tags matching every pattern in `include` meet the tag
 * standard `tp` ({rules, bypass_actors})? Each pattern is sampled (its `*`
 * replaced by a version) and must be covered by an active ruleset carrying
 * every standard rule whose bypass actors are all in the standard's list.
 *
 *   present   every pattern has some active covering tag ruleset
 *   meets     every pattern has a covering ruleset that meets the standard
 *   stricter  it meets, and some covering ruleset adds a rule (creation,
 *             required_signatures, ...) or leaves out an allowed bypass actor
 */
export function releaseTagCoverage(snap, include, tp = { rules: ['deletion', 'update'], bypass_actors: DEFAULT_TAG_BYPASS }) {
  const active = (snap.rulesets?.items || []).filter((r) => r.target === 'tag' && r.enforcement === 'active');
  const types = (r) => new Set((r.rules || []).map((x) => x.type));
  const actorKey = (a) => `${a.actor_type}:${a.actor_id ?? '-'}`;
  const allowed = new Set(tp.bypass_actors.map(actorKey));
  const meetsOne = (r) => tp.rules.every((t) => types(r).has(t))
    && Array.isArray(r.bypass_actors) && r.bypass_actors.every((a) => allowed.has(actorKey(a)));
  let present = true;
  let meets = true;
  let stricter = false;
  for (const pattern of include) {
    const sample = String(pattern).replace(/\*/g, '1.0.0');
    const covering = active.filter((r) => tagRulesetCovers(r, sample));
    const meeting = covering.filter(meetsOne);
    present = present && covering.length > 0;
    meets = meets && meeting.length > 0;
    stricter = stricter
      || covering.some((r) => [...types(r)].some((t) => !tp.rules.includes(t)))
      || meeting.some((r) => [...allowed].some((k) => !r.bypass_actors.map(actorKey).includes(k)));
  }
  return { include, present, meets, stricter: meets && stricter };
}

/** Facts derived from a snapshot, independent of what is intended. */
export function deriveState(snap) {
  const repo = snap.repo?.body || {};
  const prot = snap.protection?.status === 200 ? snap.protection.body : null;
  const rules = snap.branchRules?.status === 200 && Array.isArray(snap.branchRules.body) ? snap.branchRules.body : [];
  const rulesets = snap.rulesets?.items || [];
  const ruleTypes = new Set(rules.map((r) => r.type));
  const applyingIds = new Set(rules.map((r) => r.ruleset_id).filter((x) => x !== undefined));
  const branchRulesets = rulesets.filter((r) => applyingIds.has(r.id));

  const legacyContexts = prot
    ? uniq([
        ...(prot.required_status_checks?.contexts || []),
        ...(prot.required_status_checks?.checks || []).map((c) => c.context)
      ])
    : [];
  const enforceAdmins = prot ? prot.enforce_admins?.enabled === true : null;

  const bypassOf = (rs) => (Array.isArray(rs.bypass_actors) ? rs.bypass_actors : null);
  const rulesetBypass = branchRulesets
    .filter((rs) => (bypassOf(rs) === null ? true : bypassOf(rs).length > 0))
    .map((rs) => ({
      id: rs.id,
      name: rs.name,
      source_type: rs.source_type,
      actors: bypassOf(rs),
      current_user_can_bypass: rs.current_user_can_bypass
    }));
  const bypassIds = new Set(rulesetBypass.map((b) => b.id));

  // The app each required context is bound to. contextApps: any source, so a
  // sync carries a binding over. bindingApps: only sources that bind admins
  // (classic with enforce_admins, rulesets without bypass), for drift.
  const isApp = (x) => Number.isInteger(x) && x > 0;
  const contextApps = new Map();
  const bindingApps = new Map();
  for (const c of prot?.required_status_checks?.checks || []) {
    if (!isApp(c.app_id)) continue;
    contextApps.set(c.context, c.app_id);
    if (prot.enforce_admins?.enabled === true) bindingApps.set(c.context, c.app_id);
  }
  const rulesetContexts = [];
  const bindingRulesetContexts = [];
  let rulesetStrict = false;
  for (const r of rules.filter((x) => x.type === 'required_status_checks')) {
    const checks = r.parameters?.required_status_checks || [];
    for (const c of checks) {
      if (!isApp(c.integration_id)) continue;
      if (!contextApps.has(c.context)) contextApps.set(c.context, c.integration_id);
      if (!bypassIds.has(r.ruleset_id) && !bindingApps.has(c.context)) bindingApps.set(c.context, c.integration_id);
    }
    const ctxs = checks.map((c) => c.context);
    rulesetContexts.push(...ctxs);
    if (!bypassIds.has(r.ruleset_id)) bindingRulesetContexts.push(...ctxs);
    if (r.parameters?.strict_required_status_checks_policy) rulesetStrict = true;
  }
  const bindingContexts = uniq([...(enforceAdmins ? legacyContexts : []), ...bindingRulesetContexts]);

  const workflowFiles =
    snap.workflows?.status === 200 && Array.isArray(snap.workflows.body)
      ? snap.workflows.body.map((f) => f.path || `.github/workflows/${f.name}`)
      : [];

  // Active branch rulesets whose ref include list is empty match no branch:
  // they look like protection in the UI but enforce nothing.
  const inertRulesets = rulesets
    .filter((r) => (r.target || 'branch') === 'branch' && r.enforcement === 'active' &&
      Array.isArray(r.conditions?.ref_name?.include) && r.conditions.ref_name.include.length === 0)
    .map((r) => r.name);
  const tagRulesets = rulesets.filter((r) => r.target === 'tag');

  // Checks by ruleset name, whether or not the ruleset applies right now: the
  // managed one keeps its checks when a sync switches it back on.
  const checksByRuleset = new Map(rulesets.filter(isRepositoryOwned).map((r) => {
    const params = (r.rules || []).filter((x) => x.type === 'required_status_checks').map((x) => x.parameters || {});
    return [r.name, {
      checks: params.flatMap((p) => p.required_status_checks || []),
      strict: params.some((p) => p.strict_required_status_checks_policy === true)
    }];
  }));

  const forbidden = [snap.protection, snap.rulesets].some(
    (x) => x?.status === 403 && /upgrade to github pro|make this repository public/i.test(x?.body?.message || '')
  );

  return {
    name: snap.name,
    branch: repo.default_branch || 'main',
    private: repo.private === true,
    fork: repo.fork === true,
    archived: repo.archived === true,
    planBlocked: forbidden && repo.private === true,
    protectionStatus: snap.protection?.status,
    hasLegacy: Boolean(prot),
    enforceAdmins,
    legacyContexts,
    legacyStrict: prot ? prot.required_status_checks?.strict === true : false,
    legacySignatures: prot ? prot.required_signatures?.enabled === true : false,
    legacyPullRequest: prot ? Boolean(prot.required_pull_request_reviews) : false,
    legacyLinear: prot ? prot.required_linear_history?.enabled === true : false,
    ruleTypes: [...ruleTypes].sort(),
    rulesetContexts: uniq(rulesetContexts),
    bindingContexts,
    allContexts: uniq([...legacyContexts, ...rulesetContexts]),
    contextApps,
    // By ruleset id, from the branch rules: known also where a ruleset is not readable.
    effectiveChecks: rules.filter((r) => r.type === 'required_status_checks').map((r) => ({ id: r.ruleset_id, contexts: requiredContexts({ rules: [r] }) })),
    checksByRuleset,
    bindingApps,
    rulesetStrict,
    rulesetBypass,
    inertRulesets,
    branchRulesets: branchRulesets.map((r) => ({ id: r.id, name: r.name, source_type: r.source_type })),
    mergeQueue: ruleTypes.has('merge_queue'),
    signatures: (prot ? prot.required_signatures?.enabled === true : false) || ruleTypes.has('required_signatures'),
    pullRequest: (prot ? Boolean(prot.required_pull_request_reviews) : false) || ruleTypes.has('pull_request'),
    requiredApprovals: Math.max(0,
      prot?.required_pull_request_reviews?.required_approving_review_count || 0,
      ...rules.filter((r) => r.type === 'pull_request').map((r) => r.parameters?.required_approving_review_count || 0)),
    linearHistory: (prot ? prot.required_linear_history?.enabled === true : false) || ruleTypes.has('required_linear_history'),
    workflowFiles,
    // Default-branch workflow texts by path; absent when the snapshot did
    // not read them (older sweep caches).
    workflowText: new Map(Array.isArray(snap.workflowTexts) ? snap.workflowTexts.map((t) => [t.path, t.text]) : []),
    tagRulesets: tagRulesets.map((r) => ({
      id: r.id,
      name: r.name,
      enforcement: r.enforcement,
      include: r.conditions?.ref_name?.include || [],
      rules: (r.rules || []).map((x) => x.type),
      bypass_actors: r.bypass_actors ?? null
    })),
    settings: {
      allow_merge_commit: repo.allow_merge_commit,
      allow_squash_merge: repo.allow_squash_merge,
      allow_rebase_merge: repo.allow_rebase_merge,
      allow_auto_merge: repo.allow_auto_merge,
      allow_update_branch: repo.allow_update_branch,
      delete_branch_on_merge: repo.delete_branch_on_merge
    }
  };
}

// ── Evaluation ──────────────────────────────────────────────────────────────

/**
 * Auto-merge as temper intends it: standards.merge.allow_auto_merge, but
 * never on while the repo would have no required check (the managed ruleset
 * a sync writes carries intendedContexts).
 */
export function intendedAutoMerge(state, std) {
  return std.merge.allow_auto_merge === true && intendedContexts(state, std).length > 0;
}

const TEMPER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const templateCache = new Map();

/** A required workflow's template text from temper's tree, or null when unreadable. */
export function readTemplateText(rel) {
  if (!rel) return null;
  if (!templateCache.has(rel)) {
    let text = null;
    try { text = fs.readFileSync(path.resolve(TEMPER_ROOT, rel), 'utf8'); } catch { text = null; }
    templateCache.set(rel, text);
  }
  return templateCache.get(rel);
}

/**
 * A required workflow's stub on the default branch, compared with the
 * template rendered at the pin: 'absent', 'matches', 'differs', or
 * 'unread' (file text, template or pin unavailable). Only a matching stub
 * makes its context intended.
 */
export function stubState(state, wf) {
  if (!state.workflowFiles.includes(wf.path)) return 'absent';
  const text = state.workflowText?.get(wf.path);
  const template = readTemplateText(wf.template);
  if (text === undefined || template === null || !SHA_RE.test(String(wf.pin || ''))) return 'unread';
  return text === renderWorkflowTemplate(template, { pin: wf.pin, defaultBranch: state.branch }) ? 'matches' : 'differs';
}

/**
 * A required workflow's context is intended when its stub matches the
 * template, or when the context is already required: a sync never removes
 * it, even with a per-repo required_checks override and a stub that differs
 * or could not be read.
 */
function stubIntended(state, wf) {
  return state.allContexts.includes(wf.context) || stubState(state, wf) === 'matches';
}

const managedChecks = (state, std) => state.checksByRuleset?.get(std.managed_ruleset_name)?.checks || [];

/** The required-status-check contexts temper intends for a repo. */
export function intendedContexts(state, std) {
  const override = std.repos?.[state.name]?.required_checks;
  const base = Array.isArray(override) ? override : uniq([...state.allContexts, ...managedChecks(state, std).map((c) => c.context)]);
  const wf = std.required_workflows
    .filter((w) => stubIntended(state, w))
    .map((w) => w.context);
  return uniq([...base, ...wf]);
}

function finding(rule, intended, actual, drift, fix = null, note = '') {
  return { rule, intended, actual, drift, fix: drift ? fix : null, note };
}

/** A difference the owner accepted (standards.accepted_deviations): reported, never fixed. */
function accepted(rule, intended, actual) {
  return { ...finding(rule, intended, actual, false), accepted: true, note: 'accepted deviation (standards.accepted_deviations)' };
}

const fmt = (v) => (v === undefined || v === null ? 'unknown' : String(v));

/**
 * Evaluate one repo snapshot against the standards.
 * `fix` is 'auto' (temper apply closes it), 'owner' (a decision or a name
 * temper cannot invent), or 'blocked' (a precondition is missing).
 */
export function evaluateRepo(snap, std) {
  const st = deriveState(snap);
  const out = { repo: st.name, scope: 'enforced', blocker: null, findings: [], state: st };
  out.tags = releaseTagCoverage(snap, tagIncludeFor(std, st.name), std.tag_protection);

  if (st.archived) {
    out.scope = 'archived';
    return out;
  }
  if (st.fork && !std.include_forks) {
    out.scope = 'fork';
    out.blocker = 'fork of an upstream project: excluded from the floor (standards.include_forks: false)';
    return out;
  }
  const f = out.findings;
  const queue = std.merge_queue_repos.includes(st.name);
  // A repo whose own automation the floor would break: report, never enforce.
  const hold = std.repos?.[st.name]?.report_only;
  if (hold) {
    out.scope = 'held';
    out.blocker = `report-only: ${hold}`;
  }

  // Repo settings work on every plan, so they are evaluated even when blocked.
  const m = std.merge;
  for (const key of ['allow_merge_commit', 'allow_squash_merge', 'allow_rebase_merge']) {
    if (m[key] !== undefined) {
      f.push(finding('merge_methods', `${key}=${m[key]}`, `${key}=${fmt(st.settings[key])}`, st.settings[key] !== m[key], 'auto'));
    }
  }
  if (m.allow_auto_merge !== undefined) {
    // Never auto-merge on + 0 required checks: auto-merge then merges a PR
    // before CI runs (zwinger#86, 2026-12-02). Intended on only when the
    // repo will have a required check after a sync; on while none binds
    // admins today is drift.
    const want = intendedAutoMerge(st, std);
    const actual = st.settings.allow_auto_merge;
    const unguarded = actual === true && st.bindingContexts.length === 0;
    f.push(finding('auto_merge', fmt(want), fmt(actual) + (unguarded ? ' with 0 required checks binding' : ''),
      actual !== want || unguarded, st.planBlocked ? 'blocked' : 'auto',
      st.planBlocked ? 'auto-merge on a private repo needs a paid plan'
        : (m.allow_auto_merge === true && !want ? 'auto-merge stays off until the repo has required checks (standards.repos.<repo>.required_checks)' : '')));
  }
  if (m.allow_update_branch !== undefined) {
    f.push(finding('update_branch', `allow_update_branch=${m.allow_update_branch}`,
      `allow_update_branch=${fmt(st.settings.allow_update_branch)}`,
      st.settings.allow_update_branch !== m.allow_update_branch, 'auto'));
  }

  if (st.planBlocked) {
    out.scope = 'unenforceable';
    out.blocker = 'private repo on GitHub Free: branch protection and rulesets return 403';
    return out;
  }

  const contexts = intendedContexts(st, std);
  if (std.require_status_checks) {
    const empty = st.allContexts.length === 0;
    f.push(finding('required_checks',
      contexts.length ? `non-empty, binding (${contexts.length})` : 'non-empty, binding',
      empty ? 'none' : `${st.allContexts.length} required, ${st.bindingContexts.length} binding admins`,
      contexts.length === 0 || st.bindingContexts.length < contexts.length,
      contexts.length === 0 ? 'owner' : 'auto',
      contexts.length === 0 ? 'no required checks to carry over: owner must name them (standards.repos.<repo>.required_checks)' : ''));
    // A check temper names but GitHub accepts from any app (temper#100).
    const unbound = intendedChecks(st, std)
      .filter((c) => c.integration_id && st.bindingApps?.get(c.context) !== c.integration_id)
      .map((c) => c.context);
    f.push(finding('check_source', `named checks bound to app ${std.checks_app_id}`,
      unbound.length ? `accepted from any app: ${unbound.join(', ')}` : 'bound',
      unbound.length > 0, 'auto'));
  }

  if (std.no_bypass) {
    const adminsAccepted = std.accepted_deviations?.has('enforce_admins');
    const legacyBypass = st.hasLegacy && st.enforceAdmins !== true && !adminsAccepted;
    const parts = [];
    if (st.hasLegacy) parts.push(`enforce_admins=${fmt(st.enforceAdmins)}`);
    for (const b of st.rulesetBypass) {
      const who = b.actors === null ? 'unknown actors' : b.actors.map((a) => `${a.actor_type}:${a.actor_id ?? '-'}/${a.bypass_mode}`).join(',');
      parts.push(`ruleset "${b.name}" bypass=${who}`);
    }
    const foreign = st.rulesetBypass.filter((b) => b.name !== std.managed_ruleset_name);
    f.push(finding('no_bypass', 'enforce_admins=true, no bypass actors',
      parts.join('; ') || 'no classic protection, no bypass actors',
      legacyBypass || st.rulesetBypass.length > 0,
      foreign.some((b) => b.source_type && b.source_type !== 'Repository') ? 'owner'
        : (foreign.length && !std.fix_foreign_bypass ? 'owner' : 'auto'),
      st.inertRulesets.length ? `inert ruleset(s) matching no branch: ${st.inertRulesets.map((n) => `"${n}"`).join(', ')}` : ''));
    if (adminsAccepted && st.hasLegacy && st.enforceAdmins !== true) {
      f.push(accepted('enforce_admins', 'enforce_admins=true', `enforce_admins=${fmt(st.enforceAdmins)}`));
    }
  }

  if (std.required_signatures) {
    f.push(finding('required_signatures', 'true', fmt(st.signatures), !st.signatures, 'auto'));
  }
  if (std.require_pull_request) {
    f.push(finding('pull_request', 'true', fmt(st.pullRequest), !st.pullRequest, 'auto'));
  }
  // A repo-level count (standards.repos.<repo>.required_approving_review_count)
  // is enforced, so the accepted org-wide deviation does not cover it.
  const repoReviews = repoReviewCount(std, st.name);
  if (repoReviews !== null) {
    f.push(finding('required_reviews', `required approving reviews >= ${repoReviews}`,
      `required approving reviews = ${st.requiredApprovals}`, st.requiredApprovals < repoReviews, 'auto'));
  } else if (std.accepted_deviations?.has('required_reviews') && st.pullRequest && st.requiredApprovals < 1) {
    f.push(accepted('required_reviews', 'required approving reviews >= 1', `required approving reviews = ${st.requiredApprovals}`));
  }

  // Strict up-to-date is only switched off where a queue actually runs: the
  // queue is what re-tests against the latest main. Elsewhere temper keeps the
  // repo's current strictness (turning it on costs ~N^2/2 CI runs; turning it
  // off without a queue merges PRs never tested against main).
  const strictActual = st.legacyStrict || st.rulesetStrict;
  if (st.mergeQueue && (st.allContexts.length > 0 || contexts.length > 0)) {
    const want = std.queue_strict;
    f.push(finding('update_branch', `strict_up_to_date=${want} (queue repo)`,
      `strict_up_to_date=${strictActual}`, strictActual !== want,
      st.rulesetStrict ? 'owner' : 'auto',
      strictActual ? 'the queue already tests against the latest main; strict only adds update-branch pressure' : ''));
  } else if (queue && strictActual) {
    f.push(finding('update_branch', 'strict_up_to_date=false once the queue is live',
      'strict_up_to_date=true (no queue yet)', false, null, 'switch strict off in the same change that turns the queue on'));
  }

  f.push(finding('merge_queue', queue ? 'present' : 'not required', st.mergeQueue ? 'present' : 'absent',
    queue && !st.mergeQueue, 'owner',
    queue && !st.mergeQueue ? 'per-repo rollout: every required workflow needs a merge_group trigger first' : ''));

  for (const wf of std.required_workflows) {
    const stub = stubState(st, wf);
    const required = st.allContexts.includes(wf.context);
    const pinned = SHA_RE.test(String(wf.pin || ''));
    const req = required ? 'required' : 'not required';
    if (stub === 'absent') {
      f.push(finding(wf.name, 'stub present and required', `stub absent, ${req}`, true, pinned ? 'owner' : 'blocked',
        pinned ? `the temper App cannot write .github/workflows; the owner pushes a prepared stub branch (owner, 2026-12-03)`
          : `standards.required_workflows "${wf.name}".pin is unset (pin to a merged temper sha)`));
    } else if (stub === 'matches') {
      f.push(finding(wf.name, 'stub present and required', `stub present, ${req}`, !required, 'auto'));
    } else if (stub === 'differs') {
      f.push(finding(wf.name, 'stub present and required', `stub differs from the template at the pin, ${req}`, true, 'owner',
        `the owner pushes the rendered template (${wf.template} at ${String(wf.pin).slice(0, 7)})`));
    } else {
      f.push({ ...finding(wf.name, 'stub present and required', `stub text unread, ${req}`, true, 'blocked',
        pinned ? 'the stub or its template could not be read' : `standards.required_workflows "${wf.name}".pin is unset`), unread: true });
    }
  }

  // A skipped required check passes: the filters in front of it must fail
  // closed. Report only; the fix lives in each repo (owner).
  if (Array.isArray(snap.workflowTexts)) {
    const hits = analyzeGateSkips(snap.workflowTexts, st.allContexts, {
      probeContract: snap.probeContract ?? null,
      publicRepo: !st.private,
      remoteWorkflows: snap.remoteWorkflows || [],
      actionsContexts: [...(st.contextApps || new Map())].filter(([, app]) => app === GITHUB_ACTIONS_APP_ID).map(([c]) => c)
    });
    f.push(finding('gate_skip', 'skipped required checks fail closed',
      hits.length ? hits.map((h) => `${h.rule} ${h.workflow}${h.job ? `#${h.job}` : ''}`).join('; ') : 'none found',
      hits.length > 0, 'owner', hits.map((h) => h.detail).join('; ')));
  }

  if (std.tag_protection.enabled) {
    const desc = st.tagRulesets.length
      ? st.tagRulesets.map((t) => `"${t.name}" ${t.enforcement} [${t.include.join(',')}] rules=${t.rules.join('+')}`).join('; ')
      : 'none';
    const tp = std.tag_protection;
    const bypass = tp.bypass_actors.map((a) => `${a.actor_type}:${a.actor_id ?? '-'}`).join(',') || 'none';
    const t = finding('tag_protection', `${out.tags.include.join(',')}: rules ${tp.rules.join('+')}, bypass only ${bypass}`,
      desc, !out.tags.meets, 'auto',
      !out.tags.meets ? (out.tags.present ? 'a covering ruleset lacks a standard rule or has another bypass actor' : 'no active tag ruleset covers it')
        : (out.tags.stricter ? 'stricter than the standard' : ''));
    if (out.tags.stricter) t.stricter = true;
    f.push(t);
  }

  return out;
}

export function hasDrift(evaluation) {
  return evaluation.findings.some((x) => x.drift);
}

// ── Enforcement ─────────────────────────────────────────────────────────────

/** The tag standard as one ruleset: the standard's rules and bypass list. */
export function buildTagRuleset(std, include = std.tag_protection.include) {
  return {
    name: std.tag_protection.name,
    target: 'tag',
    enforcement: 'active',
    conditions: { ref_name: { include, exclude: [] } },
    rules: std.tag_protection.rules.map((type) => ({ type })),
    bypass_actors: std.tag_protection.bypass_actors
  };
}

/**
 * Required checks as ruleset entries. A context temper names itself
 * (standards.repos.<repo>.required_checks or a required workflow) is always
 * bound to std.checks_app_id: temper knows it is a workflow job, so another
 * app's binding is wrong, not stricter. A context only carried over keeps the
 * app it is bound to, or stays unbound: temper cannot know which app reports it.
 */
export function intendedChecks(state, std) {
  const override = std.repos?.[state.name]?.required_checks;
  const named = new Set([
    ...(Array.isArray(override) ? override : []),
    ...std.required_workflows.filter((w) => stubIntended(state, w)).map((w) => w.context)
  ]);
  return intendedContexts(state, std).map((context) => {
    const app = named.has(context) ? std.checks_app_id
      : managedChecks(state, std).find((c) => c.context === context)?.integration_id || state.contextApps?.get(context);
    return app ? { context, integration_id: app } : { context };
  });
}

/** standards.repos.<repo>.required_approving_review_count, or null when unset. */
export function repoReviewCount(std, repo) {
  const n = std.repos?.[repo]?.required_approving_review_count;
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * What protects the default branch (REQ-091): `unread` is why that is not
 * known, `none` that no rule applies, `missing` the basic rules nothing has.
 * A private repository on a plan without rules has none.
 */
export function defaultBranchProtection(snap, state) {
  const prot = snap.protection;
  const rules = snap.branchRules;
  if (!state.planBlocked) {
    const bare = prot?.status === 404 && /branch not (protected|found)/i.test(prot.body?.message || '');
    const read = prot?.status === 200 && prot.body?.enforce_admins;
    const failed = [!(snap.repo?.status === 200 && snap.repo.body?.default_branch) && snap.repo, !bare && !read && prot, !(rules?.status === 200 && Array.isArray(rules.body)) && rules].filter((x) => x !== false);
    if (failed.length) return { unread: failed.map((x) => (x?.status ? `HTTP ${x.status}` : 'no answer')).join(', ') };
    const out = rules.body.length ? null : (snap.rulesets?.items || []).find((rs) => rs.rules?.length && coversDefault(rs, state.branch));
    if (out) return { unread: `the branch rules leave out ruleset ${out.id}` };
  }
  const classic = prot?.status === 200 ? prot.body : null;
  const has = {
    deletion: classic?.allow_deletions?.enabled === false,
    non_fast_forward: classic?.allow_force_pushes?.enabled === false,
    required_signatures: state.signatures,
    pull_request: state.pullRequest
  };
  return {
    none: !classic && state.ruleTypes.length === 0,
    missing: Object.keys(has).filter((x) => !has[x] && !state.ruleTypes.includes(x))
  };
}

export function buildManagedRuleset(protectionConfig, state, std) {
  const contexts = intendedChecks(state, std);
  const strict = state.mergeQueue ? std.queue_strict
    : state.legacyStrict || state.rulesetStrict || state.checksByRuleset?.get(std.managed_ruleset_name)?.strict === true;
  // A repo-level review count overrides branch_protection's, so a sync keeps
  // an owner-approved tightening instead of writing the org default back.
  const reviews = repoReviewCount(std, state.name);
  const reviewConfig = reviews === null ? {} : {
    required_pull_request_reviews: { ...(protectionConfig.required_pull_request_reviews || {}), required_approving_review_count: reviews }
  };
  return translateBranchProtectionToRuleset(
    {
      ...protectionConfig,
      ...reviewConfig,
      require_signed_commits: std.required_signatures || protectionConfig.require_signed_commits,
      required_status_checks: {
        strict,
        contexts
      }
    },
    std.managed_ruleset_name
  );
}

export function renderWorkflowTemplate(text, { pin, defaultBranch }) {
  return text.replace(/__TEMPER_PIN__/g, pin).replace(/__TEMPER_DEFAULT_BRANCH__/g, defaultBranch);
}

// GitHub returns at most 100 entries a page; a full page may not be all of them.
const PAGE = 100;

/** What temper changes in its own ruleset on purpose (weakenedBy). */
function intendedChanges(state, std) {
  const override = std.repos?.[state.name]?.required_checks;
  return {
    rebind: [...(Array.isArray(override) ? override : []), ...std.required_workflows.map((w) => w.context)],
    strictOff: state.mergeQueue && std.queue_strict === false,
    defaultBranch: state.branch
  };
}

/** Rulesets temper does not manage whose bypass actors a sync removes. */
function foreignBypass(state, std) {
  if (!std.no_bypass || !std.fix_foreign_bypass) return [];
  return state.rulesetBypass.filter((b) => b.name !== std.managed_ruleset_name && isRepositoryOwned(b));
}

/** The ruleset without its bypass actors; throws when they are unread or a release may need one. */
function bypassRemoval(where, rs) {
  assertBypassRead(where, rs);
  const { name, target, enforcement, conditions, rules } = rs;
  return rulesetUpdate(where, rs, { name, target, enforcement, conditions, rules, bypass_actors: [] });
}

/** Does an active ruleset cover the default branch? */
function coversDefault(rs, branch) {
  const inc = rs.conditions?.ref_name?.include || [];
  const exc = rs.conditions?.ref_name?.exclude || [];
  return (rs.target || 'branch') === 'branch' && rs.enforcement === 'active' && exc.length === 0
    && ['~DEFAULT_BRANCH', '~ALL', `refs/heads/${branch}`].some((x) => inc.includes(x));
}

/**
 * Can two ref patterns match the same ref? Compares up to the first wildcard,
 * so it errs towards yes; a pattern without refs/ can match anything.
 */
function refsMeet(a, b, branch) {
  const [x, y] = [a, b].map((p) => {
    const ref = p === '~DEFAULT_BRANCH' ? `refs/heads/${branch}` : p;
    const start = ref.startsWith('refs/') ? ref.replace(/[*?[{\\].*/s, '') : '';
    return { start, exact: start === ref };
  });
  if (x.exact && y.exact) return x.start === y.start;
  return (!x.exact && y.start.startsWith(x.start)) || (!y.exact && x.start.startsWith(y.start));
}

/**
 * Does the update bind anything the live ruleset does not: a new kind of rule
 * or ref, or refs it excluded? For more checks see assertBindsNobody.
 */
function bindsMore(live, update, branch) {
  if (!live || live.enforcement !== 'active') return true;
  const refs = (rs) => (rs.conditions?.ref_name?.include || []).map((x) => (x === `refs/heads/${branch}` ? '~DEFAULT_BRANCH' : x));
  return (live.conditions?.ref_name?.exclude || []).some((x) => refs(update).some((y) => refsMeet(x, y, branch)))
    || update.rules.some((r) => !live.rules.some((x) => x.type === r.type))
    || refs(update).some((x) => !refs(live).includes(x));
}

/**
 * What a person can do where only kinds of rule without settings are missing
 * in `live` and other rulesets already bind every release actor by them on the
 * same refs: the `text`, and the rulesets as they would be then. Null where
 * adding them would stop the release.
 */
function ruleByHand(live, update, items, branch) {
  const missing = live ? update.rules.filter((r) => !live.rules.some((x) => x.type === r.type)) : [];
  if (!missing.length || missing.some((r) => r.parameters) || bindsMore({ ...live, rules: update.rules }, update, branch)) return null;
  // ~ALL covers whatever the update names, less what the ruleset excludes.
  const scope = (rs) => ({ ref_name: { ...rs.conditions?.ref_name, include: (rs.conditions?.ref_name?.include || []).flatMap((x) => (x === '~ALL' ? update.conditions.ref_name.include : [x])) } });
  const binds = (rs, type) => rs.id !== live.id && !bindsMore({ ...rs, rules: update.rules, conditions: scope(rs) }, update, branch)
    && (rs.target || 'branch') === update.target && rulesRead(rs) && rs.rules.some((r) => r.type === type)
    && Array.isArray(rs.bypass_actors) && releaseActors(rs).every((a) => actorAllowed(update, a));
  const found = missing.map((r) => ({ type: r.type, by: items.find((rs) => binds(rs, r.type)) }));
  if (found.some((f) => !f.by)) return null;
  const names = found.map((f) => `ruleset ${f.by.id} already enforces ${f.type}`).join(', ');
  return {
    text: `; or, because ${names} there, add that by hand to ruleset ${live.id}`,
    items: items.map((rs) => (rs.id === live.id ? { ...rs, rules: [...rs.rules, ...missing] } : rs))
  };
}

/**
 * Throws when `desired`, about to be written over `live`, would bind an actor
 * who bypasses rules on one of its refs today (REQ-080). A ruleset counts for
 * all it includes, also where it excludes the default branch: nothing binds
 * its actors there yet. Where only checks are added, a ruleset counts that
 * requires one of them: its actors bypass that check today.
 */
function assertBindsNobody(where, live, desired, items, state, protection) {
  const more = bindsMore(live, desired, state.branch);
  const had = requiredContexts(live);
  const added = requiredContexts(desired).filter((c) => !had.includes(c));
  if (!more && !added.length) return;
  const refs = (rs) => rs.conditions?.ref_name?.include || [];
  const stop = (source, actors) => {
    const byHand = ruleByHand(live, desired, items, state.branch);
    return Object.assign(new Error(releasesStop(where, source, actors)),
      byHand && { advised: releasesStop(where, source, actors, byHand.text), items: byHand.items });
  };
  for (const rs of items) {
    if (rs.enforcement !== 'active' || (rs.target || 'branch') !== desired.target) continue;
    // A ruleset temper may not read has no refs to compare.
    if (rs._fetch_status === undefined && !refs(rs).some((x) => refs(desired).some((y) => refsMeet(x, y, state.branch)))) continue;
    const checks = [...requiredContexts(rs), ...state.effectiveChecks.filter((x) => x.id === rs.id).flatMap((x) => x.contexts)];
    if (!more && !checks.some((c) => added.includes(c))) continue;
    assertBypassRead(where, rs);
    const bound = releaseActors(rs).filter((a) => !actorAllowed(desired, a));
    if (bound.length) throw stop(`ruleset ${rs.id}`, bound);
  }
  if (!more) return;
  const classic = protection?.status === 200 ? protection.body : {};
  // An app that may push is bound already where classic protection asks for a pull request.
  const reviews = classic.required_pull_request_reviews;
  const apps = (reviews ? reviews.bypass_pull_request_allowances : classic.restrictions)?.apps || [];
  if (desired.target === 'branch' && apps.length) {
    throw stop('classic protection', apps.map((a) => ({ actor_type: 'Integration', actor_id: a.id })));
  }
}

/**
 * Why a sync does not write to this repo, or null (REQ-068). GitHub answers
 * about the same rules twice, as branch rules and as rulesets: where the two
 * disagree, the read is not complete.
 */
export function snapshotProblem(snap, std, protectionConfig = null) {
  const missing = [];
  const http = (part) => (part?.status ? `HTTP ${part.status}` : 'no answer');
  const where = `${snap.owner}/${snap.name}`;
  const incomplete = () => `the protection of ${where} could not be read completely: ${missing.join('; ')}`;

  if (snap.repo?.status !== 200 || !snap.repo.body?.name || !snap.repo.body.default_branch) {
    missing.push(`repository (${http(snap.repo)})`);
    return incomplete();
  }
  const { scope, state, tags } = evaluateRepo(snap, std);
  if (scope !== 'enforced') return null; // no rule is written there

  const prot = snap.protection;
  const unprotected = prot?.status === 404 && /branch not (protected|found)/i.test(prot.body?.message || '');
  if (!unprotected && !(prot?.status === 200 && prot.body?.enforce_admins)) {
    missing.push(`branch protection (${http(prot)})`);
  }

  const rules = snap.branchRules?.body;
  const branchRead = snap.branchRules?.status === 200 && Array.isArray(rules) && rules.length < PAGE && rulesRead({ rules });
  if (!branchRead) missing.push(`branch rules (${http(snap.branchRules)})`);

  const items = snap.rulesets?.items || [];
  const listRead = snap.rulesets?.status === 200 && snap.rulesets.complete !== false && items.length < PAGE;
  if (!listRead) missing.push(`rulesets (${http(snap.rulesets)})`);
  for (const rs of items) {
    // temper never writes an organization's ruleset; its rules are in the branch rules.
    if (isRepositoryOwned(rs) && (rs._fetch_status !== undefined || !rulesRead(rs))) missing.push(`ruleset ${rs.id}`);
  }
  if (missing.length) return incomplete();

  const known = new Set(items.map((rs) => rs.id));
  if (rules.some((r) => r.ruleset_id !== undefined && !known.has(r.ruleset_id))) {
    missing.push('rulesets (the branch rules name one that is not listed)');
  }
  for (const r of rules) {
    const rs = items.find((x) => x.id === r.ruleset_id);
    if (!rs || !isRepositoryOwned(rs)) continue;
    const checks = requiredContexts(rs);
    if (!rs.rules.some((x) => x.type === r.type) || requiredContexts({ rules: [r] }).some((c) => !checks.includes(c))) {
      missing.push(`ruleset ${rs.id} (the branch rules show more of ${r.type})`);
    }
  }
  const effective = new Set(state.allContexts);
  for (const rs of items) {
    if (coversDefault(rs, state.branch) && requiredContexts(rs).some((c) => !effective.has(c))) {
      missing.push(`branch rules (required checks of ruleset ${rs.id} are absent)`);
    }
  }
  const own = (name) => items.find((rs) => rs.name === name && isRepositoryOwned(rs));
  const managed = own(std.managed_ruleset_name);
  // temper never writes its ruleset without rules.
  if (managed?.rules?.length === 0) missing.push(`ruleset ${managed.id} (empty)`);
  if (missing.length) return incomplete();

  // Would an update take something away? Better found before the first write.
  const tagRuleset = std.tag_protection.enabled && !tags.meets ? own(std.tag_protection.name) : null;
  try {
    if (protectionConfig) {
      const desired = buildManagedRuleset(protectionConfig, state, std);
      const update = managed ? rulesetUpdate(where, managed, desired, intendedChanges(state, std)) : desired;
      assertBindsNobody(where, managed, update, items, state, prot);
    }
    if (std.tag_protection.enabled && !tags.meets) {
      const desired = buildTagRuleset(std, tags.include);
      // An update adds no bypass actor, so what counts is the update, not `desired`.
      const update = tagRuleset ? rulesetUpdate(where, tagRuleset, desired) : desired;
      assertBindsNobody(where, tagRuleset, update, items, state, prot);
    }
    for (const b of foreignBypass(state, std)) bypassRemoval(where, items.find((x) => x.id === b.id));
  } catch (err) {
    // A person gets advice only if the whole check passes once they followed it.
    const then = err.items && { ...snap, rulesets: { ...snap.rulesets, items: err.items } };
    return then && snapshotProblem(then, std, protectionConfig) === null ? err.advised : err.message;
  }
  return null;
}

/**
 * Close the auto-fixable drift for one repo. Never replaces classic protection
 * wholesale (that would wipe per-repo contexts); every legacy change uses the
 * narrow sub-resource endpoint.
 *
 * @returns {Promise<string[]>} human-readable list of actions taken
 */
export async function enforceStandards(octokit, owner, protectionConfig, snap, std) {
  const problem = snapshotProblem(snap, std, protectionConfig);
  if (problem) throw new Error(problem);
  const evaluation = evaluateRepo(snap, std);
  const st = evaluation.state;
  const repo = st.name;
  const branch = st.branch;
  const done = [];
  if (evaluation.scope !== 'enforced') return { evaluation, actions: done };

  if (st.hasLegacy) {
    if (std.no_bypass && st.enforceAdmins !== true && !std.accepted_deviations?.has('enforce_admins')) {
      await octokit.request('POST /repos/{owner}/{repo}/branches/{branch}/protection/enforce_admins', { owner, repo, branch });
      done.push('classic protection: enforce_admins on');
    }
    if (std.required_signatures && !st.legacySignatures) {
      await octokit.request('POST /repos/{owner}/{repo}/branches/{branch}/protection/required_signatures', { owner, repo, branch });
      done.push('classic protection: required_signatures on');
    }
    if (st.mergeQueue && st.legacyStrict && std.queue_strict === false) {
      await octokit.request('PATCH /repos/{owner}/{repo}/branches/{branch}/protection/required_status_checks', {
        owner, repo, branch, strict: false
      });
      done.push('classic protection: strict up-to-date off (merge-queue repo)');
    }
  }

  // Once more on the ruleset as it is now; it may have changed since the snapshot.
  const check = (live, update) => assertBindsNobody(`${owner}/${repo}`, live, update, snap.rulesets.items, st, snap.protection);
  const managed = buildManagedRuleset(protectionConfig, st, std);
  const r = await ensureRepositoryRuleset(octokit, owner, repo, managed, intendedChanges(st, std), check);
  if (r.action !== 'unchanged') done.push(`ruleset "${managed.name}": ${r.action}`);

  // After the ruleset, so auto-merge comes on only once required checks exist.
  if (std.merge.allow_auto_merge !== undefined) {
    const want = intendedAutoMerge(st, std);
    if (st.settings.allow_auto_merge !== want) {
      await octokit.request('PATCH /repos/{owner}/{repo}', { owner, repo, allow_auto_merge: want });
      done.push(`auto-merge ${want ? 'on' : 'off (no required checks)'}`);
    }
  }

  for (const b of foreignBypass(st, std)) {
    const full = await readRuleset(octokit, owner, repo, b.id);
    const gone = weakenedBy(snap.rulesets.items.find((x) => x.id === b.id), full);
    if (gone.length) throw new Error(`ruleset ${b.id} of ${owner}/${repo} shows less than a moment ago: ${gone.join(', ')}; not written`);
    await updateRuleset(octokit, owner, repo, full, bypassRemoval(`${owner}/${repo}`, full));
    done.push(`ruleset "${b.name}": bypass actors removed`);
  }

  if (std.tag_protection.enabled) {
    if (!evaluation.tags.meets) {
      const desired = buildTagRuleset(std, evaluation.tags.include);
      const t = await ensureRepositoryRuleset(octokit, owner, repo, desired);
      if (t.action !== 'unchanged') done.push(`ruleset "${desired.name}": ${t.action}`);
    }
  }

  // The stub is never written here: the temper App has no workflows
  // permission (the owner keeps it off), so the write would be refused and
  // abort the rest of the sync. A missing stub stays a reported finding
  // (fix 'owner'); the owner pushes a prepared branch.
  for (const wf of std.required_workflows) {
    if (st.workflowFiles.includes(wf.path)) continue;
    getLogger().info(`${wf.name} stub absent in ${owner}/${repo}: reported, not written (owner-pushed)`);
  }

  return { evaluation, actions: done };
}
