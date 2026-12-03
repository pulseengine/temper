/**
 * Org control-plane drift (owner, 2026-12-03): smithy's private security model
 * is the record of the GitHub org, and temper reports where the live org
 * differs from it. A check is weaker_than_standard when
 *   (a) live and model differ, in either direction, or
 *   (b) the model itself is below the SC-SEC-022 floor
 * ("Mismatch and floor", owner). Without a readable model only (b) applies,
 * against the live state, so a missing file never turns a check green.
 *
 * The model is smithy-org-model.v1, a strict subset smithy generates from its
 * own model and deploys at report.org_model_path: names and settings only,
 * never values. Names go to temper's log; the report carries codes only.
 */

import fs from 'fs';
import { loadYaml } from './yaml.js';

export const MODEL_SCHEMA = 'smithy-org-model.v1';
const TOP = ['schema', 'secrets', 'runner_groups', 'actions', 'apps', 'rulesets'];
const KEYS = {
  secret: ['name', 'visibility', 'repos'],
  group: ['name', 'visibility', 'repos', 'restricted_to_workflows', 'workflows', 'allows_public_repositories'],
  actions: ['can_approve_pull_request_reviews', 'default_workflow_permissions'],
  app: ['slug', 'repository_selection', 'permissions'],
  ruleset: ['repo', 'name', 'target', 'enforcement', 'bypass_actors'],
  actor: ['actor_type', 'actor_id', 'bypass_mode']
};
const MAX_ITEMS = 1000;
// Who may bypass a default-branch rule (SC-SEC-019): the admin role only,
// never an App, a team or a deploy key.
const ADMIN_ACTORS = new Set(['RepositoryRole:5', 'OrganizationAdmin:1', 'OrganizationAdmin:-']);

function onlyKeys(obj, keys, where) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`${where}: not a mapping`);
  const extra = Object.keys(obj).filter((k) => !keys.includes(k));
  if (extra.length) throw new Error(`${where}: unknown key ${extra[0]}`);
}
function list(v, where) {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > MAX_ITEMS) throw new Error(`${where}: not a list`);
  return v;
}
function names(arr, where) {
  for (const n of arr) if (typeof n !== 'string' || !n) throw new Error(`${where}: not a name`);
  return arr;
}
function unique(arr, key, where) {
  const seen = new Set();
  for (const x of arr) {
    const k = key(x);
    if (seen.has(k)) throw new Error(`${where}: duplicate ${k}`);
    seen.add(k);
  }
}
const oneOf = (v, allowed, where) => {
  if (!allowed.includes(v)) throw new Error(`${where}: ${v} is not one of ${allowed.join('|')}`);
  return v;
};
const bool = (v, where) => {
  if (typeof v !== 'boolean') throw new Error(`${where}: not a boolean`);
  return v;
};

/**
 * Parse and check a smithy-org-model.v1 document. Throws on anything outside
 * the agreed subset, so a model smithy changed without telling temper is
 * refused instead of half read.
 */
export function parseOrgModel(text) {
  const doc = loadYaml(text);
  onlyKeys(doc, TOP, 'model');
  if (doc.schema !== MODEL_SCHEMA) throw new Error(`model: schema is not ${MODEL_SCHEMA}`);
  const secrets = list(doc.secrets, 'secrets').map((s, i) => {
    const w = `secrets[${i}]`;
    onlyKeys(s, KEYS.secret, w);
    const visibility = oneOf(s.visibility, ['selected', 'private', 'all'], `${w}.visibility`);
    return { name: names([s.name], `${w}.name`)[0], visibility, repos: names(list(s.repos, `${w}.repos`), `${w}.repos`) };
  });
  unique(secrets, (s) => s.name, 'secrets');
  const groups = list(doc.runner_groups, 'runner_groups').map((g, i) => {
    const w = `runner_groups[${i}]`;
    onlyKeys(g, KEYS.group, w);
    return {
      name: names([g.name], `${w}.name`)[0],
      visibility: oneOf(g.visibility, ['selected', 'all', 'private'], `${w}.visibility`),
      repos: names(list(g.repos, `${w}.repos`), `${w}.repos`),
      restricted_to_workflows: bool(g.restricted_to_workflows, `${w}.restricted_to_workflows`),
      workflows: names(list(g.workflows, `${w}.workflows`), `${w}.workflows`),
      allows_public_repositories: bool(g.allows_public_repositories, `${w}.allows_public_repositories`)
    };
  });
  unique(groups, (g) => g.name, 'runner_groups');
  let actions = null;
  if (doc.actions !== undefined) {
    onlyKeys(doc.actions, KEYS.actions, 'actions');
    actions = {
      can_approve_pull_request_reviews: bool(doc.actions.can_approve_pull_request_reviews, 'actions.can_approve_pull_request_reviews'),
      default_workflow_permissions: oneOf(doc.actions.default_workflow_permissions, ['read', 'write'], 'actions.default_workflow_permissions')
    };
  }
  const apps = list(doc.apps, 'apps').map((a, i) => {
    onlyKeys(a, KEYS.app, `apps[${i}]`);
    return a;
  });
  unique(apps, (a) => a.slug, 'apps');
  const rulesets = list(doc.rulesets, 'rulesets').map((r, i) => {
    const w = `rulesets[${i}]`;
    onlyKeys(r, KEYS.ruleset, w);
    const actors = list(r.bypass_actors, `${w}.bypass_actors`).map((a, j) => {
      onlyKeys(a, KEYS.actor, `${w}.bypass_actors[${j}]`);
      return a;
    });
    return {
      repo: r.repo === undefined ? null : names([r.repo], `${w}.repo`)[0],
      name: names([r.name], `${w}.name`)[0],
      target: oneOf(r.target, ['branch', 'tag', 'push'], `${w}.target`),
      enforcement: oneOf(r.enforcement, ['active', 'evaluate', 'disabled'], `${w}.enforcement`),
      actors: actors.map(actorKey).sort()
    };
  });
  unique(rulesets, (r) => `${r.repo ?? '(org)'}/${r.name}`, 'rulesets');
  return { secrets, groups, actions, apps, rulesets };
}

/**
 * Read the model at `file`. Returns {model, error}: model null when the path
 * is unset, the file is absent or it is refused; error says why (for the log).
 */
export function loadOrgModel(file, read = (f) => fs.readFileSync(f, 'utf8')) {
  if (!file) return { model: null, error: 'report.org_model_path is unset' };
  let text;
  try {
    text = read(file);
  } catch (err) {
    return { model: null, error: `unreadable: ${err.code || err.message}` };
  }
  try {
    return { model: parseOrgModel(text), error: null };
  } catch (err) {
    return { model: null, error: `refused: ${err.message}` };
  }
}

export function actorKey(a) {
  return `${a.actor_type}:${a.actor_id ?? '-'}:${a.bypass_mode ?? 'always'}`;
}
const sameSet = (a, b) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

function errorCode(status) {
  return status === 401 || status === 403 || status === 404 ? 'error_permission' : 'error_api';
}

// ── Org reads ───────────────────────────────────────────────────────────────

async function get(octokit, route, params) {
  try {
    const res = await octokit.request(route, params);
    return { status: res.status || 200, body: res.data };
  } catch (err) {
    return { status: err.status || 0, body: null };
  }
}

/** Every page of an org list endpoint ({total_count, <key>: [...]}). */
async function getAll(octokit, route, params, key) {
  const items = [];
  for (let page = 1; page <= 20; page += 1) {
    const r = await get(octokit, route, { ...params, per_page: 100, page });
    if (r.status !== 200 || !Array.isArray(r.body?.[key])) return { status: r.status || 0, items: null };
    items.push(...r.body[key]);
    if (r.body[key].length < 100 || items.length >= (r.body.total_count ?? 0)) return { status: 200, items };
  }
  return { status: 200, items };
}

/**
 * Read the org's Actions secrets, runner groups and workflow permissions
 * (read-only). Each part carries its own status; a part the App cannot read
 * becomes error_* in its own check only.
 */
export async function fetchOrgSnapshot(octokit, org) {
  const secrets = await getAll(octokit, 'GET /orgs/{org}/actions/secrets', { org }, 'secrets');
  if (secrets.items) {
    for (const s of secrets.items) {
      if (s.visibility !== 'selected') continue;
      const r = await getAll(octokit, 'GET /orgs/{org}/actions/secrets/{secret_name}/repositories', { org, secret_name: s.name }, 'repositories');
      s.repos = r.items ? r.items.map((x) => x.name) : null;
      s.repos_status = r.status;
    }
  }
  const groups = await getAll(octokit, 'GET /orgs/{org}/actions/runner-groups', { org }, 'runner_groups');
  if (groups.items) {
    for (const g of groups.items) {
      if (g.visibility !== 'selected') continue;
      const r = await getAll(octokit, 'GET /orgs/{org}/actions/runner-groups/{runner_group_id}/repositories',
        { org, runner_group_id: g.id }, 'repositories');
      g.repos = r.items ? r.items.map((x) => x.name) : null;
      g.repos_status = r.status;
    }
  }
  const actions = await get(octokit, 'GET /orgs/{org}/actions/permissions/workflow', { org });
  return { secrets, groups, actions: { status: actions.status, body: actions.body } };
}

// ── Evaluation ──────────────────────────────────────────────────────────────

/** Fold findings into a code. Each finding is {kind: 'mismatch'|'floor', what}. */
function verdict(findings) {
  return findings.length ? 'weaker_than_standard' : 'ok';
}

/**
 * org.secrets_visibility.
 * @returns {{code: string, findings: {kind: string, what: string}[]}}
 */
export function secretsVisibility(orgSnap, model) {
  const s = orgSnap.secrets;
  if (!s.items) return { code: errorCode(s.status), findings: [] };
  if (s.items.some((x) => x.visibility === 'selected' && x.repos === null)) {
    return { code: errorCode(s.items.find((x) => x.repos === null).repos_status), findings: [] };
  }
  const f = [];
  for (const x of s.items) if (x.visibility !== 'selected') f.push({ kind: 'floor', what: `secret ${x.name} visibility ${x.visibility}` });
  if (model) {
    for (const d of model.secrets) if (d.visibility !== 'selected') f.push({ kind: 'floor', what: `model secret ${d.name} visibility ${d.visibility}` });
    const live = new Map(s.items.map((x) => [x.name, x]));
    for (const d of model.secrets) {
      const l = live.get(d.name);
      if (!l) { f.push({ kind: 'mismatch', what: `secret ${d.name} declared, not live` }); continue; }
      if (l.visibility !== d.visibility) f.push({ kind: 'mismatch', what: `secret ${d.name} visibility ${l.visibility}, declared ${d.visibility}` });
      else if (d.visibility === 'selected' && !sameSet(l.repos, d.repos)) f.push({ kind: 'mismatch', what: `secret ${d.name} repos differ` });
    }
    const declared = new Set(model.secrets.map((d) => d.name));
    for (const x of s.items) if (!declared.has(x.name)) f.push({ kind: 'mismatch', what: `secret ${x.name} live, not declared` });
  }
  if (!s.items.length && !(model?.secrets.length)) return { code: 'not_applicable', findings: [] };
  return { code: verdict(f), findings: f };
}

/** org.runner_groups. */
export function runnerGroups(orgSnap, model) {
  const g = orgSnap.groups;
  if (!g.items) return { code: errorCode(g.status), findings: [] };
  if (g.items.some((x) => x.visibility === 'selected' && x.repos === null)) {
    return { code: errorCode(g.items.find((x) => x.repos === null).repos_status), findings: [] };
  }
  const f = [];
  const floor = (x, who) => {
    if (x.visibility !== 'selected') f.push({ kind: 'floor', what: `${who} ${x.name} visibility ${x.visibility}` });
    if (x.allows_public_repositories) f.push({ kind: 'floor', what: `${who} ${x.name} allows public repositories` });
    if (!x.restricted_to_workflows) f.push({ kind: 'floor', what: `${who} ${x.name} not restricted to workflows` });
  };
  for (const x of g.items) floor(x, 'group');
  if (model) {
    for (const d of model.groups) floor(d, 'model group');
    const live = new Map(g.items.map((x) => [x.name, x]));
    for (const d of model.groups) {
      const l = live.get(d.name);
      if (!l) { f.push({ kind: 'mismatch', what: `group ${d.name} declared, not live` }); continue; }
      const diff = [];
      if (l.visibility !== d.visibility) diff.push('visibility');
      else if (d.visibility === 'selected' && !sameSet(l.repos, d.repos)) diff.push('repos');
      if (Boolean(l.allows_public_repositories) !== d.allows_public_repositories) diff.push('allows_public_repositories');
      if (Boolean(l.restricted_to_workflows) !== d.restricted_to_workflows) diff.push('restricted_to_workflows');
      if (d.restricted_to_workflows && !sameSet(l.selected_workflows || [], d.workflows)) diff.push('workflows');
      if (diff.length) f.push({ kind: 'mismatch', what: `group ${d.name} differs: ${diff.join(',')}` });
    }
    const declared = new Set(model.groups.map((d) => d.name));
    for (const x of g.items) if (!declared.has(x.name)) f.push({ kind: 'mismatch', what: `group ${x.name} live, not declared` });
  }
  if (!g.items.length && !(model?.groups.length)) return { code: 'not_applicable', findings: [] };
  return { code: verdict(f), findings: f };
}

/** org.actions_pr_approval. */
export function actionsPrApproval(orgSnap, model) {
  const a = orgSnap.actions;
  if (a.status !== 200 || typeof a.body?.can_approve_pull_request_reviews !== 'boolean') {
    return { code: errorCode(a.status === 200 ? 0 : a.status), findings: [] };
  }
  const f = [];
  if (a.body.can_approve_pull_request_reviews) f.push({ kind: 'floor', what: 'Actions can create and approve pull requests' });
  if (model?.actions) {
    if (model.actions.can_approve_pull_request_reviews) f.push({ kind: 'floor', what: 'model lets Actions approve pull requests' });
    if (a.body.can_approve_pull_request_reviews !== model.actions.can_approve_pull_request_reviews) {
      f.push({ kind: 'mismatch', what: 'can_approve_pull_request_reviews differs' });
    }
    if (a.body.default_workflow_permissions !== model.actions.default_workflow_permissions) {
      f.push({ kind: 'mismatch', what: `default_workflow_permissions ${a.body.default_workflow_permissions}, declared ${model.actions.default_workflow_permissions}` });
    }
  }
  return { code: verdict(f), findings: f };
}

/**
 * protection.bypass_actors for one repo snapshot. Floor: no actor other than
 * the admin role can bypass a rule applying to the default branch. Mismatch:
 * the repo's rulesets (name, target, enforcement, bypass actors) against the
 * model's entries for this repo; org-level rulesets against entries without
 * a repo.
 */
export function bypassActors(snap, model, applyingIds) {
  const list = snap.rulesets;
  if (!list || list.status !== 200) return { code: errorCode(list?.status), findings: [] };
  // Which rulesets apply to the default branch comes from the branch-rules
  // read: unread or possibly truncated (one page of 100) is never "none apply".
  const br = snap.branchRules;
  if (br && br.status !== 200) return { code: errorCode(br.status), findings: [] };
  if (br && Array.isArray(br.body) && br.body.length >= 100) return { code: 'error_api', findings: [] };
  const items = list.items || [];
  const unread = items.find((r) => r._fetch_status !== undefined || !Array.isArray(r.bypass_actors));
  if (unread) return { code: errorCode(unread._fetch_status ?? 403), findings: [] };
  const f = [];
  for (const r of items) {
    if (!applyingIds.has(r.id)) continue;
    for (const a of r.bypass_actors) {
      if (!ADMIN_ACTORS.has(`${a.actor_type}:${a.actor_id ?? '-'}`)) {
        f.push({ kind: 'floor', what: `ruleset ${r.name} lets ${a.actor_type}:${a.actor_id ?? '-'} bypass the default branch` });
      }
    }
  }
  if (model) {
    const scope = (r) => (r.source_type === 'Organization' ? null : snap.name);
    const declared = model.rulesets.filter((d) => d.repo === snap.name || d.repo === null);
    const key = (repo, name) => `${repo ?? '(org)'}/${name}`;
    const live = new Map(items.map((r) => [key(scope(r), r.name), r]));
    for (const d of declared) {
      const l = live.get(key(d.repo, d.name));
      if (!l) {
        if (d.repo !== null) f.push({ kind: 'mismatch', what: `ruleset ${d.name} declared, not live` });
        continue;
      }
      const diff = [];
      if (l.target !== d.target) diff.push('target');
      if (l.enforcement !== d.enforcement) diff.push('enforcement');
      if (!sameSet(l.bypass_actors.map(actorKey), d.actors)) diff.push('bypass_actors');
      if (diff.length) f.push({ kind: 'mismatch', what: `ruleset ${d.name} differs: ${diff.join(',')}` });
    }
    const declaredKeys = new Set(declared.map((d) => key(d.repo, d.name)));
    for (const [k, r] of live) if (!declaredKeys.has(k)) f.push({ kind: 'mismatch', what: `ruleset ${r.name} live, not declared` });
  }
  return { code: verdict(f), findings: f };
}
