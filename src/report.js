/**
 * temper-report.v1: the compliance report warte shows.
 *
 * temper writes report.json; the warte probe on the same host forwards it.
 * The contract is warte's parser (warte src/temper/report.rs): every object
 * is closed, every string is an enum, an identifier, an RFC 3339 time or
 * hex, and anything over the caps rejects the whole report. This module
 * mirrors those rules so temper never writes a file warte would refuse.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { deriveState } from './standards.js';
import { parseRequiredContexts } from './required-contexts.js';
import { loadYaml } from './yaml.js';

export const SCHEMA = 'temper-report.v1';
export const MAX_BYTES = 1 << 20;
export const MAX_REPOS = 500;
export const MAX_CHECKS = 40;

export const CHECK_IDS = [
  'protection.present', 'protection.enforce_admins', 'protection.required_reviews',
  'protection.required_checks', 'protection.signed_commits', 'protection.linear_history',
  'ruleset.tag_v', 'merge.settings', 'merge.auto_merge', 'merge.relaxation_open',
  'dependabot.config', 'dependabot.config_valid', 'labels.synced', 'templates.present',
  'codeowners.present', 'secret_scanning', 'standards.drift',
  // warte >= 1.6.53; emitted only with readme_blocks.enabled (docs/readme-blocks.md).
  'readme.shared_blocks',
  // warte >= 1.6.56; emitted only with report.required_contexts_mirror.
  'protection.required_contexts_mirror',
  // warte >= 1.6.60; emitted only with report.ci_concurrency (src/concurrency.js).
  'ci.concurrency',
  // warte >= 1.6.68; emitted only with report.hostname_scan_check. Without it
  // the hostname_scan finding folds into standards.drift.
  'workflow.hostname_scan',
  // warte >= 1.6.70; each emitted only with its report.<flag> (src/org-model.js).
  // A repo check; the org.* ids go only in org_checks (warte refuses them
  // under repos[].checks).
  'protection.bypass_actors',
  'org.secrets_visibility', 'org.runner_groups', 'org.actions_pr_approval'
];
export const ORG_CHECK_IDS = ['org.secrets_visibility', 'org.runner_groups', 'org.actions_pr_approval'];
export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
export const CODES = [
  'ok', 'missing', 'weaker_than_standard', 'stricter_than_standard', 'divergent_declared',
  'divergent_undeclared', 'not_applicable', 'error_api', 'error_permission', 'unknown',
  // warte >= 1.6.56 (global codes; temper emits them only for
  // protection.required_contexts_mirror).
  'drift_file_only', 'drift_protection_only', 'drift_both',
  // warte >= 1.6.60 (global codes; temper emits them only for ci.concurrency).
  'pr_not_cancelled', 'main_cancellable', 'release_cancellable', 'error_parse'
];
const UNDECIDED = new Set(['unknown', 'error_api', 'error_permission']);

// standards.js finding rule → report check id and severity. Several rules can
// fold into one id (merge.settings); the check is ok only if all of them are.
const RULE_MAP = {
  required_checks: ['protection.required_checks', 'critical'],
  check_source: ['protection.required_checks', 'critical'],
  no_bypass: ['protection.enforce_admins', 'high'],
  enforce_admins: ['protection.enforce_admins', 'high'],
  required_reviews: ['protection.required_reviews', 'high'],
  required_signatures: ['protection.signed_commits', 'high'],
  pull_request: ['protection.required_reviews', 'high'],
  tag_protection: ['ruleset.tag_v', 'high'],
  merge_methods: ['merge.settings', 'medium'],
  update_branch: ['merge.settings', 'medium'],
  auto_merge: ['merge.auto_merge', 'medium']
};

const ABSENT = /^(none|false|absent|unknown|stub absent.*)$/;

export function check(id, severity, code) {
  return { id, ok: UNDECIDED.has(code) ? null : code === 'ok' || code === 'not_applicable' || code === 'stricter_than_standard' || code === 'divergent_declared', severity, code };
}

function errorCode(status) {
  return status === 401 || status === 403 || status === 404 ? 'error_permission' : 'error_api';
}

/**
 * warte accepts identifiers of [A-Za-z0-9._-]{1,100}; GitHub branch names may
 * also contain '/' and more. Map every other character to '_' so one repo's
 * branch name cannot get the whole report refused. Repo names already fit.
 */
export function reportIdent(s) {
  const out = String(s ?? '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100);
  return out || '_';
}

/**
 * Map one evaluateRepo() result (and its snapshot) to a report repo entry.
 * Returns null for repos outside the report (archived).
 */
export function repoEntry(snap, evaluation, checkedAt, { hostnameScan = false } = {}) {
  const status = snap.repo?.status;
  if (status !== 200) {
    return {
      name: reportIdent(snap.name),
      checked_at: checkedAt,
      default_branch: 'main',
      checks: [check('protection.present', 'critical', errorCode(status))]
    };
  }
  if (evaluation.scope === 'archived') return null;
  const st = evaluation.state || deriveState(snap);
  const base = { name: reportIdent(snap.name), checked_at: checkedAt, default_branch: reportIdent(st.branch) };

  if (evaluation.scope === 'fork' || evaluation.scope === 'unenforceable') {
    return { ...base, checks: [check('protection.present', 'critical', 'not_applicable')] };
  }

  const declared = evaluation.scope === 'held';
  const present = st.hasLegacy || st.branchRulesets.length > 0;
  const byId = new Map();
  byId.set('protection.present', check('protection.present', 'critical',
    present ? 'ok' : (declared ? 'divergent_declared' : 'missing')));

  const folded = new Map();
  for (const f of evaluation.findings) {
    const mapped = (hostnameScan && f.rule === 'hostname_scan' ? ['workflow.hostname_scan', 'high'] : RULE_MAP[f.rule]) ||
      (f.rule === 'merge_queue' ? null : ['standards.drift', 'medium']);
    if (!mapped) continue;
    const [id, severity] = mapped;
    const prev = folded.get(id) || { severity, drift: false, absent: false, accepted: false, stricter: false };
    prev.drift = prev.drift || f.drift;
    prev.accepted = prev.accepted || f.accepted === true;
    prev.stricter = prev.stricter || f.stricter === true;
    prev.absent = prev.absent || (f.drift && ABSENT.test(String(f.actual)));
    folded.set(id, prev);
  }
  for (const [id, v] of folded) {
    // Drift wins over an accepted deviation folded into the same check; an
    // accepted deviation (owner decision) is ok at low severity.
    let code = 'ok';
    let severity = v.severity;
    if (v.drift) code = declared ? 'divergent_declared' : (v.absent ? 'missing' : 'weaker_than_standard');
    else if (v.accepted) { code = 'divergent_declared'; severity = 'low'; }
    else if (v.stricter) code = 'stricter_than_standard';
    byId.set(id, check(id, severity, code));
  }
  // workflow.hostname_scan, as agreed with warte (v1.6.68): a held repo is
  // not_applicable, and an unread workflows directory is never "missing".
  if (byId.has('workflow.hostname_scan')) {
    const ws = snap.workflows?.status;
    // A stub whose text could not be compared with the template is unknown.
    const unread = evaluation.findings.some((f) => f.rule === 'hostname_scan' && f.unread === true);
    const code = ws !== undefined && ws !== 200 && ws !== 404 ? errorCode(ws)
      : declared ? 'not_applicable' : unread ? 'error_api' : byId.get('workflow.hostname_scan').code;
    byId.set('workflow.hostname_scan', check('workflow.hostname_scan', 'high', code));
  }
  return { ...base, checks: [...byId.values()].sort((a, b) => CHECK_IDS.indexOf(a.id) - CHECK_IDS.indexOf(b.id)) };
}

export function summarize(repos) {
  const s = { repos: repos.length, compliant: 0, noncompliant: 0, unknown: 0 };
  for (const r of repos) {
    if (r.checks.some((c) => c.ok === false)) s.noncompliant += 1;
    else if (r.checks.some((c) => c.ok === null)) s.unknown += 1;
    else s.compliant += 1;
  }
  return s;
}

/** Assemble the report object. All inputs are already-computed facts. */
export function buildReport({ org, now, build, source, repos, orgChecks = [], reviews, tasks }) {
  return {
    schema: SCHEMA,
    generated_at: iso(now),
    temper: build,
    org,
    source,
    summary: summarize(repos),
    repos,
    org_checks: orgChecks,
    reviews,
    tasks
  };
}

export function iso(ms) {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

// ── Validation: the same rules as warte's parser ─────────────────────────────

const ident = (s) => typeof s === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(s);
const hex = (s, n) => typeof s === 'string' && s.length === n && /^[0-9a-fA-F]+$/.test(s);
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const time = (s) => typeof s === 'string' && RFC3339.test(s) && !Number.isNaN(Date.parse(s));
const uint = (n) => Number.isSafeInteger(n) && n >= 0;
function semver(s) {
  if (typeof s !== 'string' || s.length > 64 || !/^[A-Za-z0-9.+-]+$/.test(s)) return false;
  const core = s.split(/[-+]/)[0].split('.');
  return core.length === 3 && core.every((p) => /^\d+$/.test(p));
}
function closed(obj, keys) {
  return obj !== null && typeof obj === 'object' && !Array.isArray(obj) &&
    Object.keys(obj).length === keys.length && keys.every((k) => k in obj);
}
function validCheck(c) {
  return closed(c, ['id', 'ok', 'severity', 'code']) && CHECK_IDS.includes(c.id) &&
    SEVERITIES.includes(c.severity) && CODES.includes(c.code) &&
    (c.ok === null ? UNDECIDED.has(c.code) : typeof c.ok === 'boolean' && !UNDECIDED.has(c.code));
}

/** @returns {string|null} the first violation, or null when warte would accept it. */
export function validateReport(r) {
  const bad = (what) => `invalid ${what}`;
  if (!closed(r, ['schema', 'generated_at', 'temper', 'org', 'source', 'summary', 'repos', 'org_checks', 'reviews', 'tasks'])) return bad('top level');
  if (r.schema !== SCHEMA) return bad('schema');
  if (!time(r.generated_at)) return bad('generated_at');
  if (!closed(r.temper, ['version', 'commit', 'config_sha256'])) return bad('temper');
  if (!semver(r.temper.version)) return bad('temper.version');
  if (!hex(r.temper.commit, 40)) return bad('temper.commit');
  if (!hex(r.temper.config_sha256, 64)) return bad('temper.config_sha256');
  if (!ident(r.org)) return bad('org');
  const s = r.source;
  if (!closed(s, ['trigger', 'last_sweep_at', 'api']) || !['webhook', 'sweep'].includes(s.trigger)) return bad('source');
  if (s.last_sweep_at !== null && !time(s.last_sweep_at)) return bad('source.last_sweep_at');
  const a = s.api;
  if (!closed(a, ['calls_last_hour', 'remaining', 'limit', 'reset_at']) ||
      ![a.calls_last_hour, a.remaining, a.limit].every(uint) || !time(a.reset_at)) return bad('source.api');
  if (!closed(r.summary, ['repos', 'compliant', 'noncompliant', 'unknown']) || !Object.values(r.summary).every(uint)) return bad('summary');
  if (!Array.isArray(r.repos) || r.repos.length > MAX_REPOS) return bad('repos');
  if (!Array.isArray(r.org_checks) || r.org_checks.length > MAX_CHECKS || !r.org_checks.every(validCheck)) return bad('org_checks');
  for (const [i, repo] of r.repos.entries()) {
    if (!closed(repo, ['name', 'checked_at', 'default_branch', 'checks']) || !ident(repo.name) ||
        !ident(repo.default_branch) || !time(repo.checked_at) || !Array.isArray(repo.checks) ||
        repo.checks.length > MAX_CHECKS || !repo.checks.every(validCheck) ||
        repo.checks.some((c) => ORG_CHECK_IDS.includes(c.id))) return `invalid repos[${i}]`;
  }
  if (!closed(r.reviews, ['window_days', 'posted', 'suppressed_no_findings', 'findings', 'dropped_unquoted', 'rivet_oracle_runs', 'errors']) ||
      !Object.values(r.reviews).every(uint)) return bad('reviews');
  if (!closed(r.tasks, ['pending', 'in_progress', 'failed', 'oldest_pending_age_s', 'stale_in_progress']) ||
      !Object.values(r.tasks).every(uint)) return bad('tasks');
  return null;
}

/**
 * Validate, then write atomically (tmp + fsync + rename). An invalid or
 * oversized report never replaces the previous file.
 * @returns {{written: boolean, bytes?: number, error?: string}}
 */
export function writeReport(file, report) {
  const err = validateReport(report);
  if (err) return { written: false, error: err };
  const body = Buffer.from(JSON.stringify(report));
  if (body.length > MAX_BYTES) return { written: false, error: `larger than ${MAX_BYTES} bytes` };
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, 'w', 0o640);
  try {
    fs.writeSync(fd, body);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(tmp, 0o640);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return { written: true, bytes: body.length };
}

/**
 * protection.required_contexts_mirror: the repo's .github/required-contexts.txt
 * against every context live protection requires on the default branch
 * (classic contexts and branch-ruleset required_status_checks together).
 * Returns null when the snapshot predates the file read. The context names
 * are for temper's log only; the report check carries the code alone.
 * @returns {{check: object, fileOnly: string[], protectionOnly: string[]}|null}
 */
export function requiredContextsMirror(snap) {
  const file = snap.requiredContextsFile;
  if (!file) return null;
  const id = 'protection.required_contexts_mirror';
  const out = (code) => ({ check: check(id, 'medium', code), fileOnly: [], protectionOnly: [] });
  if (file.status === 404) return out('not_applicable');
  if (file.status !== 200) return out(errorCode(file.status));
  // Classic protection may be absent (404); branch rules must be readable.
  const prot = snap.protection?.status;
  if (prot !== 200 && prot !== 404) return out(errorCode(prot));
  if (snap.branchRules?.status !== 200) return out(errorCode(snap.branchRules?.status));
  let listed;
  try {
    listed = parseRequiredContexts(file.text);
  } catch {
    listed = []; // a file that lists nothing still mirrors (or fails to mirror) protection
  }
  const fileSet = new Set(listed);
  const live = new Set(deriveState(snap).allContexts);
  const fileOnly = [...fileSet].filter((c) => !live.has(c)).sort();
  const protectionOnly = [...live].filter((c) => !fileSet.has(c)).sort();
  const code = fileOnly.length && protectionOnly.length ? 'drift_both'
    : fileOnly.length ? 'drift_file_only'
      : protectionOnly.length ? 'drift_protection_only' : 'ok';
  return { check: check(id, 'medium', code), fileOnly, protectionOnly };
}

/**
 * labels.synced: every label named in .github/dependabot.yml exists in the
 * repo (Dependabot fails to apply a label that does not exist). Returns null
 * when the snapshot predates the read. Missing names are for temper's log
 * and for the label reconcile, never for the report.
 * @returns {{check: object, missing: string[]}|null}
 */
// Bounds for labelsSynced: far above any real dependabot.yml (GitHub allows
// 200 update entries per file).
const MAX_DEPENDABOT_UPDATES = 200;
const MAX_DEPENDABOT_LABELS = 50;

export function labelsSynced(snap) {
  const file = snap.dependabotFile;
  if (!file) return null;
  const id = 'labels.synced';
  const out = (code, missing = []) => ({ check: check(id, 'low', code), missing });
  if (file.status === 404) return out('not_applicable');
  if (file.status !== 200) return out(errorCode(file.status));
  let doc;
  try {
    doc = loadYaml(file.text);
  } catch {
    return out('unknown');
  }
  // The file is repo-controlled: YAML aliases can repeat one list many times,
  // so walk a bounded number of entries and labels into a Set.
  const set = new Set();
  const updates = Array.isArray(doc?.updates) ? doc.updates.slice(0, MAX_DEPENDABOT_UPDATES) : [];
  for (const u of updates) {
    for (const l of Array.isArray(u?.labels) ? u.labels.slice(0, MAX_DEPENDABOT_LABELS) : []) {
      if (typeof l === 'string') set.add(l);
    }
  }
  const named = [...set];
  if (!named.length) return out('ok');
  const labels = snap.repoLabels;
  if (!labels || labels.status !== 200) return out(errorCode(labels?.status));
  // GitHub label names are case-insensitive.
  const have = new Set(labels.names.map((n) => n.toLowerCase()));
  const missing = named.filter((n) => !have.has(n.toLowerCase())).sort();
  return out(missing.length ? 'missing' : 'ok', missing);
}
