/**
 * actions.pinned (warte report check, warte >= 1.6.64): every `uses:` in a
 * repo's workflows and composite actions is pinned to a full commit SHA, and
 * its version comment is exact.
 *
 * Owner, 2026-12-01 (relayed by pulseengine.eu): Dependabot keeps SHA pins
 * only when a workflow already uses `owner/action@<sha> # vX.Y.Z`, and it
 * rewrites only an exact-version comment, so `# v2` or `# v31` goes stale
 * (gale#563 moved cachix/install-nix-action to v32.1.0 under `# v31`).
 *
 * Codes, one per repo, first match wins:
 *   missing               a `uses:` not pinned to a 40-hex SHA
 *   weaker_than_standard  SHA-pinned, but the comment looks like a version
 *                         without its patch (`# v2`, `# v31.1`): a nudge
 *   error_api / error_permission  a directory or listed file was not read
 *   ok / not_applicable   (no workflows and no composite actions; a fork,
 *                          which mirrors upstream)
 * A pin without a comment, or with a non-version comment (`# stable`, a
 * branch that tracks a moving ref on purpose), is not flagged.
 */
const ID = 'actions.pinned';
const USES = /^\s*-?\s*uses:\s*['"]?([^'"\s#]+)['"]?\s*(?:#\s*(\S+))?/;
const SHA = /^[0-9a-f]{40}$/;
const COARSE = /^v?\d+(\.\d+)?$/;

/**
 * Classify one `uses:` line: null (not a remote action), 'tag', 'coarse' or 'ok'.
 * @param {string} line
 */
export function classifyUses(line) {
  const m = USES.exec(line);
  if (!m) return null;
  const target = m[1];
  if (target.startsWith('./') || target.startsWith('docker://')) return null;
  const at = target.lastIndexOf('@');
  const ref = at < 0 ? '' : target.slice(at + 1);
  if (!SHA.test(ref)) return 'tag';
  return m[2] && COARSE.test(m[2]) ? 'coarse' : 'ok';
}

function errorCode(status) {
  return status === 401 || status === 403 || status === 404 ? 'error_permission' : 'error_api';
}

function check(code) {
  const undecided = code === 'error_api' || code === 'error_permission';
  return { id: ID, ok: undecided ? null : code === 'ok' || code === 'not_applicable', severity: 'medium', code };
}

/**
 * The actions.pinned check for one snapshot, or null when the snapshot
 * predates the composite-action read. Counts and samples are for temper's
 * log; the report carries the code alone.
 * @returns {{check: object, tag: number, coarse: number, pinned: number, samples: string[], unread: string[]}|null}
 */
export function actionsPinned(snap) {
  if (!Array.isArray(snap.workflowTexts) || !snap.actions) return null;
  const out = (code, extra = {}) => ({ check: check(code), tag: 0, coarse: 0, pinned: 0, samples: [], unread: [], ...extra });
  if (snap.repo?.body?.fork === true) return out('not_applicable');
  const wfDir = snap.workflows?.status;
  const acDir = snap.actions.status;
  if (wfDir !== 200 && wfDir !== 404) return out(errorCode(wfDir));
  if (acDir !== 200 && acDir !== 404) return out(errorCode(acDir));
  const files = [...snap.workflowTexts, ...snap.actions.texts];
  const unreadList = [...(snap.workflowUnread || []), ...snap.actions.unread];
  if (!files.length && !unreadList.length) return out('not_applicable');
  let tag = 0;
  let coarse = 0;
  let pinned = 0;
  const samples = new Set();
  for (const f of files) {
    for (const line of String(f.text).split('\n')) {
      const c = classifyUses(line);
      if (!c) continue;
      if (c === 'tag') tag++;
      else if (c === 'coarse') coarse++;
      else pinned++;
      if (c !== 'ok' && samples.size < 10) samples.add(`${f.path}: ${line.trim()}`);
    }
  }
  const code = tag ? 'missing' : coarse ? 'weaker_than_standard'
    : unreadList.length ? errorCode(unreadList[0].status) : 'ok';
  return { check: check(code), tag, coarse, pinned, samples: [...samples], unread: unreadList.map((u) => u.path) };
}
