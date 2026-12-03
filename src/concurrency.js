/**
 * ci.concurrency (warte report check): does each workflow cancel superseded
 * PR runs, and are main and release runs safe from being cancelled?
 *
 * Requested by pulseengine.eu (2026-11-28) after superseded PR runs jammed the
 * hosted-runner queue. Report only: temper never writes the fix.
 *
 * Codes, one per repo, first match wins:
 *   release_cancellable  a tag, release or release-named dispatch workflow
 *                        whose cancel-in-progress may be true for that event
 *   main_cancellable     a workflow whose cancel-in-progress may be true for
 *                        a push to the default branch or a merge_group run
 *   pr_not_cancelled     a pull_request workflow without a ref-scoped group
 *                        that cancels on PR events, at the top level or on
 *                        every job
 *   error_parse          a workflow file that does not parse
 *   error_api / error_permission  the directory or a file could not be read
 *   ok / not_applicable  (no workflow files; a fork, except the workflows it
 *                        added that upstream does not have)
 *
 * "May be true": the expression is true for that event, or temper cannot
 * evaluate it (evalCancel handles event_name comparisons, &&, ||, !).
 */
import { loadYaml } from './yaml.js';
import { triggers } from './gate-skip.js';

const ID = 'ci.concurrency';

// A group that differs per PR/branch, so one PR's runs never cancel another's.
const REF_SCOPED = /github\.(ref|head_ref|ref_name)\b|pull_request\.number|event\.number|github\.event\.pull_request/;
const RELEASE_NAME = /release/i;

// `github.ref` itself (not github.ref_name or github.ref.x).
const GITHUB_REF = /github\.ref(?![\w.])/;

/**
 * What temper knows about github.ref for a run: an exact ref (push to the
 * default branch), or a kind: 'merge_group' (refs/heads/gh-readonly-queue/…,
 * one per queue entry), 'pr' (refs/pull/…), 'tag' (refs/tags/…), 'unknown'.
 */
function refEquals(ref, lit) {
  if (ref.exact !== undefined) return lit === ref.exact.toLowerCase();
  const prefix = { merge_group: 'refs/heads/gh-readonly-queue/', pr: 'refs/pull/', tag: 'refs/tags/' }[ref.kind];
  if (!prefix || lit.startsWith(prefix) || !lit.startsWith('refs/')) return undefined;
  return false; // another ref namespace (or a branch outside the queue's): never equal
}

/**
 * Evaluate a cancel-in-progress expression for one run. Handles true/false,
 * `github.event_name == / != '<event>'` and `github.ref == / != '<ref>'`
 * joined by &&, || and ! with parentheses (case-insensitive, as GitHub
 * compares strings). Returns null for anything else, or a ref temper cannot
 * know: it may cancel.
 * @param {string} src
 * @param {string} event
 * @param {{exact?: string, kind?: string}} [ref]
 */
export function evalCancel(src, event, ref = { kind: 'unknown' }) {
  const m = /^\s*\$\{\{([\s\S]*)\}\}\s*$/.exec(src);
  if (!m) return src.trim() === 'true' ? true : src.trim() === 'false' ? false : null;
  const toks = m[1].match(/\s*(\|\||&&|==|!=|!|\(|\)|'[^']*'|[A-Za-z_][A-Za-z0-9_.]*|\S)/g)?.map((t) => t.trim()) ?? [];
  let i = 0;
  const peek = () => toks[i];
  const fail = () => { throw new Error('unsupported'); };
  const operand = () => {
    const t = toks[i++];
    if (t === 'github.event_name') return { ctx: 'event' };
    if (t === 'github.ref') return { ctx: 'ref' };
    if (t && t.startsWith("'")) return { str: t.slice(1, -1).toLowerCase() };
    return fail();
  };
  const primary = () => {
    const t = peek();
    if (t === '(') { i++; const v = or(); if (toks[i++] !== ')') fail(); return v; }
    if (t === 'true' || t === 'false') { i++; return t === 'true'; }
    const a = operand();
    const op = toks[i++];
    if (op !== '==' && op !== '!=') fail();
    const b = operand();
    const ctx = a.ctx || b.ctx;
    const lit = a.ctx ? b.str : a.str;
    if (!ctx || (a.ctx && b.ctx) || lit === undefined) fail();
    const eq = ctx === 'event' ? lit === event.toLowerCase() : refEquals(ref, lit);
    if (eq === undefined) fail();
    return op === '==' ? eq : !eq;
  };
  const unary = () => (peek() === '!' ? (i++, !unary()) : primary());
  const and = () => { let v = unary(); while (peek() === '&&') { i++; const r = unary(); v = v && r; } return v; };
  const or = () => { let v = and(); while (peek() === '||') { i++; const r = and(); v = v || r; } return v; };
  try {
    const v = or();
    return i === toks.length ? v : null;
  } catch {
    return null;
  }
}

/**
 * Whether a concurrency block cancels an in-progress run of `event`:
 * true, false, or null (an expression temper cannot evaluate: may cancel).
 */
export function cancelsOn(conc, event, ref) {
  if (!conc || typeof conc !== 'object') return false; // none, or a group alone
  const c = conc['cancel-in-progress'];
  if (c === undefined || c === null || c === false) return false;
  if (c === true) return true;
  return typeof c === 'string' ? evalCancel(c, event, ref) : null;
}

function groupOf(conc) {
  if (typeof conc === 'string') return conc;
  return conc && typeof conc === 'object' ? String(conc.group ?? '') : '';
}

const asList = (v) => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);

/** push to the default branch: no filter, or a branches filter that names it or a wildcard. */
function pushesMain(push, defaultBranch) {
  if (push === undefined) return false;
  const p = push && typeof push === 'object' ? push : {};
  const branches = asList(p.branches);
  if (branches.length) return branches.some((b) => b === defaultBranch || b === '*' || b === '**');
  if (p['branches-ignore']) return !asList(p['branches-ignore']).includes(defaultBranch);
  return !p.tags && !p['tags-ignore']; // a tags-only filter does not run on branches
}

function pushesTags(push) {
  return !!(push && typeof push === 'object' && (asList(push.tags).length || push['tags-ignore']));
}

/** The concurrency blocks that apply to a workflow's runs: the top level, else each job's. */
function blocks(doc) {
  if (doc.concurrency !== undefined) return [doc.concurrency];
  const jobs = doc.jobs && typeof doc.jobs === 'object' ? Object.values(doc.jobs) : [];
  return jobs.map((j) => j?.concurrency);
}

/**
 * May a block cancel this run? A ref-based expression that is true where
 * every run has its own ref (a merge queue entry, a tag) cancels nothing when
 * the group includes github.ref: no two runs share the group (relay's form).
 */
function mayCancelRun(b, { event, ref }) {
  const v = cancelsOn(b, event, ref);
  if (v === false) return false;
  const c = b && typeof b === 'object' ? b['cancel-in-progress'] : undefined;
  const uniqueRef = ref.kind === 'merge_group' || ref.kind === 'tag';
  if (v === true && uniqueRef && typeof c === 'string' && GITHUB_REF.test(c) && GITHUB_REF.test(groupOf(b))) return false;
  return true;
}

const mayCancel = (bs, runs) => runs.some((r) => bs.some((b) => mayCancelRun(b, r)));

/**
 * The findings for one parsed workflow, as codes (possibly several).
 * @param {{path: string, doc: object}} wf
 */
export function workflowFindings({ path, doc }, defaultBranch = 'main') {
  const on = triggers(doc);
  const bs = blocks(doc);
  const out = [];
  const releaseRuns = [
    ...(pushesTags(on.push) ? [{ event: 'push', ref: { kind: 'tag' } }] : []),
    ...(on.release !== undefined ? [{ event: 'release', ref: { kind: 'tag' } }] : []),
    ...(on.workflow_dispatch !== undefined && (RELEASE_NAME.test(path) || RELEASE_NAME.test(String(doc.name ?? '')))
      ? [{ event: 'workflow_dispatch', ref: { kind: 'unknown' } }] : [])
  ];
  if (mayCancel(bs, releaseRuns)) out.push('release_cancellable');
  const mainRuns = [
    ...(pushesMain(on.push, defaultBranch) ? [{ event: 'push', ref: { exact: `refs/heads/${defaultBranch}` } }] : []),
    ...(on.merge_group !== undefined ? [{ event: 'merge_group', ref: { kind: 'merge_group' } }] : [])
  ];
  if (mayCancel(bs, mainRuns)) out.push('main_cancellable');
  const prEvents = ['pull_request', 'pull_request_target'].filter((e) => on[e] !== undefined);
  if (prEvents.length) {
    // An expression temper cannot evaluate counts as cancelling here.
    const cancels = (b) => prEvents.every((e) => cancelsOn(b, e, { kind: 'pr' }) !== false) && REF_SCOPED.test(groupOf(b));
    if (!bs.length || !bs.every(cancels)) out.push('pr_not_cancelled');
  }
  return out;
}

const RANK = ['release_cancellable', 'main_cancellable', 'pr_not_cancelled', 'error_parse'];

function errorCode(status) {
  return status === 401 || status === 403 || status === 404 ? 'error_permission' : 'error_api';
}

function check(code) {
  const undecided = code === 'error_api' || code === 'error_permission';
  return { id: ID, ok: undecided ? null : code === 'ok' || code === 'not_applicable', severity: 'medium', code };
}

/**
 * The ci.concurrency check for one snapshot, or null when the snapshot has
 * no workflow texts (an older sweep cache). Paths and the parse denominator
 * are for temper's log; the report carries the code alone.
 * @returns {{check: object, findings: Array<{path: string, code: string}>, parsed: number, total: number, unread: string[]}|null}
 */
export function ciConcurrency(snap) {
  if (!Array.isArray(snap.workflowTexts)) return null;
  const dir = snap.workflows?.status;
  let texts = snap.workflowTexts;
  let unreadList = Array.isArray(snap.workflowUnread) ? snap.workflowUnread : [];
  // A fork mirrors upstream (temper#138): only the workflows it added are
  // ours to check. When upstream's list cannot be read, nothing is.
  if (snap.repo?.body?.fork === true) {
    const up = snap.upstreamWorkflows;
    if (!up || (up.status !== 200 && up.status !== 404)) {
      return { check: check('not_applicable'), findings: [], parsed: 0, total: 0, unread: [] };
    }
    // Workflows that cannot run are not checked: Actions off for the fork,
    // or disabled. Unread (null) keeps the name match alone.
    const acts = snap.forkActions;
    if (acts?.enabled === false) {
      return { check: check('not_applicable'), findings: [], parsed: 0, total: 0, unread: [] };
    }
    const disabled = new Set(acts?.disabled || []);
    const upstream = new Set(up.names);
    const own = (p) => !upstream.has(p.split('/').pop()) && !disabled.has(p);
    texts = texts.filter((f) => own(f.path));
    unreadList = unreadList.filter((u) => own(u.path));
  }
  const total = texts.length + unreadList.length;
  const empty = { findings: [], parsed: 0, total, unread: unreadList.map((u) => u.path) };
  if (dir === 404) return { check: check('not_applicable'), ...empty };
  if (dir !== 200) return { check: check(errorCode(dir)), ...empty };
  if (total === 0) return { check: check('not_applicable'), ...empty };
  const defaultBranch = snap.repo?.body?.default_branch || 'main';
  const findings = [];
  let parsed = 0;
  for (const f of texts) {
    let doc;
    try {
      doc = loadYaml(f.text);
    } catch {
      doc = null;
    }
    if (!doc || typeof doc !== 'object' || !doc.jobs || typeof doc.jobs !== 'object') {
      findings.push({ path: f.path, code: 'error_parse' });
      continue;
    }
    parsed++;
    for (const code of workflowFindings({ path: f.path, doc }, defaultBranch)) findings.push({ path: f.path, code });
  }
  let code = RANK.find((r) => findings.some((x) => x.code === r));
  if (!code && unreadList.length) code = errorCode(unreadList[0].status);
  return { check: check(code || 'ok'), findings, parsed, total, unread: empty.unread };
}
