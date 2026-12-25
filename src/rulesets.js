/**
 * Repository Rulesets — modern replacement for the legacy branch-protection API.
 *
 * Why this module exists:
 *   GitHub fires `repository.created` before the default branch has any commits,
 *   so the legacy `PUT /repos/{owner}/{repo}/branches/{branch}/protection`
 *   endpoint returns 404 for empty repos. Rulesets target ref *patterns*
 *   (`~DEFAULT_BRANCH`) and apply regardless of whether the branch already
 *   exists — which kills the new-repo race entirely.
 *
 * The module is intentionally idempotent: it lists rulesets by name, then
 * creates / updates / leaves alone as needed. Safe to call on every webhook.
 */

import { getLogger } from './logger.js';

export const TEMPER_RULESET_NAME = 'temper-default-branch-protection';

/**
 * Translate a legacy branch_protection.default config block into a Repository
 * Ruleset payload. Keeps the existing config.yml shape working for users.
 *
 * @param {object} bpConfig - branch_protection.default value from config.yml
 * @param {string} [name=TEMPER_RULESET_NAME]
 * @returns {object} a ruleset payload suitable for POST/PUT /repos/.../rulesets
 */
export function translateBranchProtectionToRuleset(bpConfig = {}, name = TEMPER_RULESET_NAME) {
  const rules = [];

  if (!bpConfig.allow_deletions) rules.push({ type: 'deletion' });
  if (!bpConfig.allow_force_pushes) rules.push({ type: 'non_fast_forward' });

  if (bpConfig.require_signed_commits || bpConfig.required_signatures) {
    rules.push({ type: 'required_signatures' });
  }

  if (bpConfig.required_linear_history) {
    rules.push({ type: 'required_linear_history' });
  }

  const r = bpConfig.required_pull_request_reviews;
  if (r && r !== null) {
    rules.push({
      type: 'pull_request',
      parameters: {
        required_approving_review_count: r.required_approving_review_count ?? 0,
        dismiss_stale_reviews_on_push: r.dismiss_stale_reviews ?? false,
        require_code_owner_review: r.require_code_owner_reviews ?? false,
        require_last_push_approval: r.require_last_push_approval ?? false,
        required_review_thread_resolution: bpConfig.required_conversation_resolution ?? false
      }
    });
  }

  const checks = bpConfig.required_status_checks;
  // The Rulesets API rejects `required_status_checks` rules with empty
  // `required_status_checks` arrays ("Expected at least 1 elements, got 0").
  // Legacy branch-protection accepts `contexts: []`; rulesets do not.
  // When the user has no specific named checks, omit the rule entirely —
  // emitting a half-valid rule causes the entire ruleset POST to 422 and
  // we silently fall back to legacy. Better to ship the ruleset without
  // this rule than to ship no ruleset at all.
  const hasContexts = checks && Array.isArray(checks.contexts) && checks.contexts.length > 0;
  if (checks && checks !== null && hasContexts) {
    rules.push({
      type: 'required_status_checks',
      parameters: {
        strict_required_status_checks_policy: checks.strict ?? false,
        required_status_checks: checks.contexts.map((c) =>
          typeof c === 'string' ? { context: c } : c
        )
      }
    });
  }

  return {
    name,
    target: 'branch',
    enforcement: 'active',
    conditions: {
      ref_name: {
        include: ['~DEFAULT_BRANCH'],
        exclude: []
      }
    },
    rules,
    bypass_actors: []
  };
}

function normalizeRules(rules) {
  return [...(rules || [])]
    .map((r) => ({
      type: r.type,
      parameters: r.parameters ? canonicalize(r.parameters) : undefined
    }))
    .sort((a, b) => a.type.localeCompare(b.type));
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) sorted[key] = canonicalize(value[key]);
    return sorted;
  }
  return value;
}

export function rulesetsMatch(actual, desired) {
  if (!actual) return false;
  if (actual.enforcement !== desired.enforcement) return false;
  if ((actual.target || 'branch') !== (desired.target || 'branch')) return false;
  // A ruleset whose rules match but which lets admins bypass them is drift:
  // "never merge around red" depends on the bypass list as much as the rules.
  if (JSON.stringify(canonicalize(actual.bypass_actors || [])) !== JSON.stringify(canonicalize(desired.bypass_actors || []))) {
    return false;
  }
  if (JSON.stringify(canonicalize(actual.conditions)) !== JSON.stringify(canonicalize(desired.conditions))) {
    return false;
  }
  // GitHub fills in parameters temper never sets (allowed_merge_methods,
  // required_reviewers, ...). Compare only the parameters temper specifies,
  // or every sync re-PUTs an unchanged ruleset.
  const wanted = new Map((desired.rules || []).map((r) => [r.type, r.parameters]));
  const projected = (actual.rules || []).map((r) => {
    const want = wanted.get(r.type);
    if (!want || !r.parameters) return r;
    const parameters = {};
    for (const k of Object.keys(want)) parameters[k] = r.parameters[k];
    return { type: r.type, parameters };
  });
  if (JSON.stringify(normalizeRules(projected)) !== JSON.stringify(normalizeRules(desired.rules))) {
    return false;
  }
  return true;
}

/** The status-check contexts a ruleset requires. */
export function requiredContexts(rs) {
  return (Array.isArray(rs?.rules) ? rs.rules : [])
    .filter((r) => r.type === 'required_status_checks')
    .flatMap((r) => (r.parameters?.required_status_checks || []).map((c) => c.context));
}

/**
 * What a ruleset holds that `desired` lacks: its target, refs, rule types, required
 * checks and their app, strict, review settings. temper never writes any of
 * it away (REQ-068); a person takes it out on GitHub.
 *
 * @param {object} [opts] - what temper changes on purpose
 * @param {string[]} [opts.rebind] - checks it names itself, bound to its own app
 * @param {boolean} [opts.strictOff] - a merge queue brings the branch up to date
 * @param {string} [opts.defaultBranch] - its name, which ~DEFAULT_BRANCH covers
 */
export function weakenedBy(current, desired, { rebind = [], strictOff = false, defaultBranch = null } = {}) {
  const lost = [];
  const target = (rs) => rs.target || 'branch';
  if (target(current) !== target(desired)) lost.push(`target ${target(current)}`);
  const refs = (rs) => rs.conditions?.ref_name?.include || [];
  const kept = [...refs(desired), ...(refs(desired).includes('~DEFAULT_BRANCH') ? [`refs/heads/${defaultBranch}`] : [])];
  lost.push(...refs(current).filter((x) => !kept.includes(x)).map((x) => `ref ${x}`));

  const rule = (rs, type) => (rs.rules || []).find((x) => x.type === type);
  const wantChecks = rule(desired, 'required_status_checks')?.parameters?.required_status_checks || [];
  for (const live of current.rules) {
    const p = live.parameters || {};
    const want = rule(desired, live.type);
    if (live.type === 'required_status_checks') {
      for (const c of p.required_status_checks) {
        const same = wantChecks.filter((w) => w.context === c.context);
        if (!same.length) lost.push(`check ${c.context}`);
        else if (c.integration_id && !rebind.includes(c.context) && !same.some((w) => w.integration_id === c.integration_id)) {
          lost.push(`check ${c.context} (app ${c.integration_id})`);
        }
      }
      if (p.strict_required_status_checks_policy && !strictOff && !want?.parameters?.strict_required_status_checks_policy) lost.push('strict');
    } else if (!want) {
      lost.push(`rule ${live.type}`);
    } else if (live.type === 'pull_request') {
      for (const [k, v] of Object.entries(want.parameters || {})) if (Number(p[k] || 0) > Number(v)) lost.push(k);
    }
  }
  return lost;
}

/**
 * Bypass actors a release may depend on: an app or a deploy key in any
 * ruleset, and everyone in a tag ruleset.
 */
export function releaseActors(rs) {
  return (rs.bypass_actors || []).filter((a) => rs.target === 'tag' || ['Integration', 'DeployKey'].includes(a.actor_type));
}

/** Is a bypass actor one of those `desired` lists? A deploy key has no id. */
export function actorAllowed(desired, a) {
  return (desired.bypass_actors || []).some((d) => d.actor_type === a.actor_type && (d.actor_id ?? null) === (a.actor_id ?? null));
}

/** `source`: "ruleset 7", "classic protection". `byHand`: another way out, for a person. */
export function releasesStop(where, source, actors, byHand = '') {
  const names = actors.map((a) => [a.actor_type, a.actor_id].filter(Boolean).join(' ')).join(', ');
  return `this would stop releases: ${source} of ${where} lets ${names} bypass the rules, and after the sync the rules would bind them (take the actor out on GitHub once no release needs it${byHand})`;
}

/** Bypass actors left out of an answer are unknown, not absent. */
export function assertBypassRead(where, rs) {
  if (!Array.isArray(rs.bypass_actors)) throw new Error(`the bypass actors of ruleset ${rs.id} of ${where} could not be read`);
}

/**
 * The ruleset a sync writes over `current`. A PUT replaces a ruleset whole, so
 * what temper does not set stays as it is: further settings of a rule, further
 * rules of a tag ruleset. Bypass actors are only ever removed. Throws where
 * the result would still take something away.
 */
export function rulesetUpdate(where, current, desired, intended = {}) {
  const rules = (desired.rules || []).map((r) => {
    const live = current.rules.find((x) => x.type === r.type)?.parameters;
    return live && r.parameters ? { ...r, parameters: { ...live, ...r.parameters } } : r;
  });
  if (desired.target === 'tag') rules.push(...current.rules.filter((x) => !rules.some((r) => r.type === x.type)));
  const allowed = (a) => actorAllowed(desired, a);
  const update = { ...desired, rules, bypass_actors: (current.bypass_actors || []).filter(allowed) };
  if (desired.bypass_actors?.length || !rulesetsMatch(current, update)) assertBypassRead(where, current);
  const needed = releaseActors(current).filter((a) => !allowed(a));
  if (needed.length) throw new Error(releasesStop(where, `ruleset ${current.id}`, needed));
  const lost = weakenedBy(current, update, intended);
  if (lost.length) {
    throw new Error(`the sync would weaken ruleset ${current.id} of ${where}: ${lost.join(', ')} (temper removes none of this; take it out of the ruleset on GitHub first)`);
  }
  return update;
}

/** An organization's ruleset is listed with the repository's own; temper writes only the latter. */
export function isRepositoryOwned(rs) {
  return !rs.source_type || rs.source_type === 'Repository';
}

/** Were all rules of a ruleset read, with the parameters of its checks? */
export function rulesRead(rs) {
  return Array.isArray(rs?.rules)
    && rs.rules.every((r) => r.type !== 'required_status_checks' || Array.isArray(r.parameters?.required_status_checks));
}

/** One ruleset as it is now; throws unless its rules were read. */
export async function readRuleset(octokit, owner, repo, id) {
  const where = `ruleset ${id} of ${owner}/${repo}`;
  let data;
  try {
    ({ data } = await octokit.request('GET /repos/{owner}/{repo}/rulesets/{ruleset_id}', { owner, repo, ruleset_id: id }));
  } catch (err) {
    throw Object.assign(new Error(`${where} could not be read: ${err.message}`), { status: err.status });
  }
  if (!rulesRead(data)) throw new Error(`${where} could not be read completely`);
  return data;
}

/** Do two reads of a ruleset show the same rules, scope and bypass list? */
export function sameRuleset(a, b) {
  const view = (rs) => JSON.stringify(canonicalize({
    name: rs.name, target: rs.target, enforcement: rs.enforcement, conditions: rs.conditions,
    bypass_actors: rs.bypass_actors, rules: normalizeRules(rs.rules)
  }));
  return view(a) === view(b);
}

/** The only ruleset PUT. `current` was just read; a planned write records it. */
export async function updateRuleset(octokit, owner, repo, current, desired) {
  const res = await octokit.request('PUT /repos/{owner}/{repo}/rulesets/{ruleset_id}', {
    owner,
    repo,
    ruleset_id: current.id,
    ...desired
  });
  octokit.recordBase?.(current);
  return res;
}

/**
 * Idempotently ensure a repo ruleset matching `desired` exists.
 *
 * Compares with the ruleset as it is now, not with an earlier snapshot, and
 * throws rather than weaken it (REQ-068). `intended`: see weakenedBy.
 *
 * @returns {Promise<{action: 'created'|'updated'|'unchanged', id?: number}>}
 */
export async function ensureRepositoryRuleset(octokit, owner, repo, desired, intended = {}, check = () => {}) {
  getLogger().info(`Ensuring repo ruleset "${desired.name}" on ${owner}/${repo}`);

  const existing = await octokit.paginate('GET /repos/{owner}/{repo}/rulesets', {
    owner,
    repo,
    per_page: 100
  });

  const found = existing.find((r) => r.name === desired.name && isRepositoryOwned(r));

  if (!found) {
    check(null, desired);
    const created = await octokit.request('POST /repos/{owner}/{repo}/rulesets', {
      owner,
      repo,
      ...desired
    });
    getLogger().info(`✅ Created ruleset "${desired.name}" on ${owner}/${repo}`);
    return { action: 'created', id: created.data?.id };
  }

  // List endpoint omits rules; fetch full ruleset to compare.
  const current = await readRuleset(octokit, owner, repo, found.id);

  const update = rulesetUpdate(`${owner}/${repo}`, current, desired, intended);
  if (rulesetsMatch(current, update)) {
    return { action: 'unchanged', id: found.id };
  }

  check(current, update);
  await updateRuleset(octokit, owner, repo, current, update);
  getLogger().info(`✅ Updated ruleset "${desired.name}" on ${owner}/${repo}`);
  return { action: 'updated', id: found.id };
}

/**
 * Apply a ruleset derived from the legacy branch_protection config.
 * Falls back to legacy branch protection when rulesets are not enabled or fail
 * with a 404/422 (some plans / repos still don't expose the rulesets API).
 *
 * Returns the action taken so callers can log meaningfully.
 */
export async function applyRulesetFromBranchProtection(octokit, owner, repo, bpConfig, options = {}) {
  const { name = TEMPER_RULESET_NAME } = options;
  const desired = translateBranchProtectionToRuleset(bpConfig, name);
  return ensureRepositoryRuleset(octokit, owner, repo, desired);
}
