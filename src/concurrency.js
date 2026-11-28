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
import yaml from 'js-yaml';
import { triggers } from './gate-skip.js';

const ID = 'ci.concurrency';

// A group that differs per PR/branch, so one PR's runs never cancel another's.
const REF_SCOPED = /github\.(ref|head_ref|ref_name)\b|pull_request\.number|event\.number|github\.event\.pull_request/;
const RELEASE_NAME = /release/i;

/**
 * Evaluate a cancel-in-progress expression for one triggering event. Handles
 * true/false and `github.event_name == / != '<event>'` joined by &&, || and !
 * with parentheses (case-insensitive, as GitHub compares strings). Returns
 * null for anything else: temper cannot tell, so it may cancel.
 */
export function evalCancel(src, event) {
  const m = /^\s*\$\{\{([\s\S]*)\}\}\s*$/.exec(src);
  if (!m) return src.trim() === 'true' ? true : src.trim() === 'false' ? false : null;
  const toks = m[1].match(/\s*(\|\||&&|==|!=|!|\(|\)|'[^']*'|[A-Za-z_][A-Za-z0-9_.]*|\S)/g)?.map((t) => t.trim()) ?? [];
  let i = 0;
  const peek = () => toks[i];
  const fail = () => { throw new Error('unsupported'); };
  const operand = () => {
    const t = toks[i++];
    if (t === 'github.event_name') return { ev: true };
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
    if (!!a.ev === !!b.ev) fail();
    const eq = (a.ev ? b.str : a.str) === event.toLowerCase();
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
export function cancelsOn(conc, event) {
  if (!conc || typeof conc !== 'object') return false; // none, or a group alone
  const c = conc['cancel-in-progress'];
  if (c === undefined || c === null || c === false) return false;
  if (c === true) return true;
  return typeof c === 'string' ? evalCancel(c, event) : null;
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

/** May any block cancel a run of any of these events? (true or unknown) */
const mayCancel = (bs, events) => events.some((e) => bs.some((b) => cancelsOn(b, e) !== false));

/**
 * The findings for one parsed workflow, as codes (possibly several).
 * @param {{path: string, doc: object}} wf
 */
export function workflowFindings({ path, doc }, defaultBranch = 'main') {
  const on = triggers(doc);
  const bs = blocks(doc);
  const out = [];
  const releaseEvents = [
    ...(pushesTags(on.push) ? ['push'] : []),
    ...(on.release !== undefined ? ['release'] : []),
    ...(on.workflow_dispatch !== undefined && (RELEASE_NAME.test(path) || RELEASE_NAME.test(String(doc.name ?? ''))) ? ['workflow_dispatch'] : [])
  ];
  if (mayCancel(bs, releaseEvents)) out.push('release_cancellable');
  const mainEvents = [
    ...(pushesMain(on.push, defaultBranch) ? ['push'] : []),
    ...(on.merge_group !== undefined ? ['merge_group'] : [])
  ];
  if (mayCancel(bs, mainEvents)) out.push('main_cancellable');
  const prEvents = ['pull_request', 'pull_request_target'].filter((e) => on[e] !== undefined);
  if (prEvents.length) {
    // An expression temper cannot evaluate counts as cancelling here.
    const cancels = (b) => prEvents.every((e) => cancelsOn(b, e) !== false) && REF_SCOPED.test(groupOf(b));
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
    const upstream = new Set(up.names);
    const own = (p) => !upstream.has(p.split('/').pop());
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
      doc = yaml.load(f.text);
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
