/**
 * The report sweep: every `report.sweep_interval_hours`, evaluate every repo
 * a sync would touch against the standards (read-only), and write
 * temper-report.v1 for warte. `last_sweep_at` moves only when a sweep
 * completed, and it survives restarts, because warte flags the report stale
 * after twice the interval.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { getConfig, getTargetIssueLabels } from './config.js';
import { ensureLabelsExist } from './labels.js';
import { getLogger } from './logger.js';
import { fetchSnapshot, evaluateRepo, getStandards, deriveState } from './standards.js';
import { selectSyncTargets } from './organization.js';
import { buildReport, repoEntry, writeReport, iso, MAX_REPOS, CHECK_IDS, requiredContextsMirror, labelsSynced, check } from './report.js';
import { loadOrgModel, fetchOrgSnapshot, secretsVisibility, runnerGroups, actionsPrApproval, bypassActors } from './org-model.js';
import { ciConcurrency } from './concurrency.js';
import { autoApply } from './auto-apply.js';
import { trackOctokit, apiSnapshot, reviewTotals } from './report-stats.js';
import {
  readmeBlocksSettings, loadModule, evaluateReadme, readmeCheck, writeSyncPr, TEMPLATES_DIR
} from './readme-blocks.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const HOUR = 60 * 60 * 1000;
export const DEFAULT_REPORT_PATH = '/var/lib/temper/report.json';

export function reportSettings(config = getConfig()) {
  const r = config?.report || {};
  return {
    enabled: r.enabled === true,
    path: process.env.TEMPER_REPORT_PATH || r.path || DEFAULT_REPORT_PATH,
    intervalMs: (Number(r.sweep_interval_hours) > 0 ? Number(r.sweep_interval_hours) : 12) * HOUR,
    windowDays: Number(r.review_window_days) > 0 ? Math.floor(Number(r.review_window_days)) : 7,
    requiredContextsMirror: r.required_contexts_mirror === true,
    ciConcurrency: r.ci_concurrency === true,
    hostnameScan: r.hostname_scan_check === true,
    labelsSynced: r.labels_synced === true,
    reconcileLabels: r.reconcile_labels === true,
    // warte >= 1.6.70, one flag per id (owner, 2026-12-03: the four drift checks).
    bypassActors: r.protection_bypass_actors === true,
    orgSecrets: r.org_secrets_visibility === true,
    orgRunnerGroups: r.org_runner_groups === true,
    orgActionsPrApproval: r.org_actions_pr_approval === true,
    orgModelPath: typeof r.org_model_path === 'string' ? r.org_model_path : null
  };
}

/** version, commit and config hash of the running temper. */
export function buildInfo(root = ROOT) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  let commit = process.env.TEMPER_COMMIT || '';
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    try {
      commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', env: {} }).trim();
    } catch {
      commit = '';
    }
  }
  const h = crypto.createHash('sha256');
  for (const f of ['config.yml', 'config.local.yml']) {
    const p = path.join(root, f);
    if (fs.existsSync(p)) h.update(fs.readFileSync(p));
  }
  return { version: pkg.version, commit, config_sha256: h.digest('hex') };
}

/**
 * One sweep. Throws if the repo list cannot be read; per-repo read failures
 * become error_* checks instead.
 */
export async function sweepOrg(octokit, org, std, now = Date.now, readme = null, { mirror = false, concurrency = false, hostnameScan = false, labels = false, labelFixes = null, bypass = false, model = null } = {}) {
  const all = await octokit.paginate('GET /orgs/{org}/repos', { org, type: 'all', per_page: 100 });
  const targets = selectSyncTargets(all).sort((a, b) => a.name.localeCompare(b.name));
  const repos = [];
  for (const r of targets) {
    const snap = await fetchSnapshot(octokit, org, r.name);
    // hostnameScan: workflow.hostname_scan (warte >= 1.6.68) instead of
    // folding the stub finding into standards.drift.
    const evaluation = evaluateRepo(snap, std);
    const entry = repoEntry(snap, evaluation, iso(now()), { hostnameScan });
    if (!entry) continue;
    // bypass: protection.bypass_actors (warte >= 1.6.70), against the floor
    // and the org model. Forks and unenforceable repos carry none.
    if (bypass && snap.repo?.status === 200 && evaluation.scope !== 'fork' && evaluation.scope !== 'unenforceable') {
      const applying = new Set(deriveState(snap).branchRulesets.map((rs) => rs.id));
      const b = bypassActors(snap, model, applying);
      entry.checks.push(check('protection.bypass_actors', 'critical', b.code));
      logDrift('protection.bypass_actors', b, r.name);
    }
    // mirror: protection.required_contexts_mirror (warte >= 1.6.56). The
    // context names go to the log only, never into the report.
    const m = mirror && snap.repo?.status === 200 ? requiredContextsMirror(snap) : null;
    if (m) {
      entry.checks.push(m.check);
      if (m.fileOnly.length || m.protectionOnly.length) {
        getLogger().warn({ repo: r.name, code: m.check.code, file_only: m.fileOnly, protection_only: m.protectionOnly },
          'required-contexts: file and protection differ');
      }
    }
    // labels: labels.synced. labelFixes (an array) collects the missing
    // dependabot.yml labels for reconcileDependabotLabels after the sweep.
    const l = (labels || labelFixes) && snap.repo?.status === 200 ? labelsSynced(snap) : null;
    if (l) {
      if (labels) entry.checks.push(l.check);
      if (l.missing.length) {
        getLogger().warn({ repo: r.name, missing: l.missing }, 'labels: dependabot.yml names labels the repo lacks');
        if (labelFixes) labelFixes.push({ repo: r.name, missing: l.missing });
      }
    }
    // concurrency: ci.concurrency (warte >= 1.6.60). Paths and the parse
    // denominator go to the log only.
    const c = concurrency && snap.repo?.status === 200 ? ciConcurrency(snap) : null;
    if (c) {
      entry.checks.push(c.check);
      if (c.check.code !== 'ok' && c.check.code !== 'not_applicable') {
        getLogger().warn({
          repo: r.name, code: c.check.code, findings: c.findings, unread: c.unread,
          parsed: `${c.parsed} of ${c.total} workflows parsed`
        }, 'ci-concurrency: not ok');
      }
    }
    // readme = {mod, templatesDir, syncs}: add readme.shared_blocks and collect
    // the READMEs to sync. Writing happens after the sweep (syncReadmes).
    if (readme && snap.repo?.status === 200) {
      const branch = snap.repo.body?.default_branch || 'main';
      const ev = await evaluateReadme(octokit, readme.mod, org, r.name, branch, readme.templatesDir, readme.check);
      if (ev.code !== 'ok' && ev.code !== 'not_applicable') {
        getLogger().info({ repo: r.name, code: ev.code, reason: ev.reason }, 'readme-blocks: not ok');
      }
      entry.checks.push(readmeCheck(ev.code));
      if (ev.readme !== undefined) readme.syncs.push({ repo: r.name, branch, readme: ev.readme });
    }
    entry.checks.sort((a, b) => CHECK_IDS.indexOf(a.id) - CHECK_IDS.indexOf(b.id));
    repos.push(entry);
  }
  return repos;
}

/** Log each drift finding with the case that fired (owner: name the case). Names stay in the log. */
function logDrift(id, res, repo = undefined) {
  for (const f of res.findings) getLogger().warn({ check: id, repo, case: f.kind, what: f.what }, 'org-model: drift');
}

/**
 * The org.* checks that are switched on, for org_checks. Each reads only its
 * own part of the org snapshot, so one unreadable part errors one check.
 */
export async function orgChecks(octokit, org, settings, model) {
  const want = [
    [settings.orgSecrets, 'org.secrets_visibility', 'critical', secretsVisibility],
    [settings.orgRunnerGroups, 'org.runner_groups', 'critical', runnerGroups],
    [settings.orgActionsPrApproval, 'org.actions_pr_approval', 'high', actionsPrApproval]
  ].filter(([on]) => on);
  if (!want.length) return [];
  const snap = await fetchOrgSnapshot(octokit, org);
  return want.map(([, id, severity, fn]) => {
    const res = fn(snap, model);
    logDrift(id, res);
    return check(id, severity, res.code);
  });
}

/**
 * Open or update the sync PR for each collected README whose repo is listed
 * in readme_blocks.repos. Repos not listed get the report check only.
 * Per-repo failures are logged; they never fail the sweep.
 */
/**
 * Create the missing dependabot.yml labels that temper itself manages
 * (config issue_labels and dependabot labels, the set the org sync creates).
 * Any other missing label is left to the repo: reported, never invented.
 * Per-repo failures are logged and do not stop the others.
 */
export async function reconcileDependabotLabels(octokit, org, fixes, managed = getTargetIssueLabels().map((t) => t.name)) {
  const own = new Set(managed);
  const results = [];
  for (const f of fixes) {
    const create = f.missing.filter((n) => own.has(n));
    if (!create.length) continue;
    try {
      await ensureLabelsExist(octokit, org, f.repo, create);
      getLogger().info({ repo: f.repo, created: create }, 'labels: created missing dependabot labels');
      results.push({ repo: f.repo, created: create });
    } catch (err) {
      getLogger().error({ repo: f.repo, err: err.message }, 'labels: could not create dependabot labels');
      results.push({ repo: f.repo, created: [], failed: true });
    }
  }
  return results;
}

export async function syncReadmes(octokit, org, syncs, allowed) {
  const allow = new Set(allowed);
  const results = [];
  for (const s of syncs) {
    if (!allow.has(s.repo)) continue;
    try {
      const res = await writeSyncPr(octokit, org, s.repo, s.branch, s.readme);
      getLogger().info({ repo: s.repo, ...res }, 'readme-blocks: sync PR');
      results.push({ repo: s.repo, ...res });
    } catch (err) {
      getLogger().error({ repo: s.repo, err: err.message }, 'readme-blocks: sync PR failed');
      results.push({ repo: s.repo, action: 'failed' });
    }
  }
  return results;
}

/** The readme-blocks context for one sweep, or null when off or the module is refused. */
export function readmeContext(config, load = loadModule) {
  const settings = readmeBlocksSettings(config);
  if (!settings.enabled) return null;
  try {
    return { mod: load(settings), templatesDir: TEMPLATES_DIR, syncs: [], repos: settings.repos };
  } catch (err) {
    getLogger().error({ err: err.message }, 'readme-blocks: module refused; readme.shared_blocks not reported');
    return null;
  }
}

async function rateNow(octokit, now) {
  const snap = apiSnapshot(now);
  let rate = snap.rate;
  try {
    const res = await octokit.request('GET /rate_limit');
    const core = res.data?.resources?.core;
    if (core) rate = { remaining: core.remaining, limit: core.limit, reset_at_ms: core.reset * 1000 };
  } catch {
    // keep the last headers we saw
  }
  rate = rate || { remaining: 0, limit: 0, reset_at_ms: now };
  return {
    calls_last_hour: apiSnapshot(now).calls_last_hour,
    remaining: rate.remaining,
    limit: rate.limit,
    reset_at: iso(rate.reset_at_ms)
  };
}

/**
 * @param {object} deps
 * @param {Function} deps.octokitFactory - installation-scoped Octokit per run
 * @param {string} deps.org
 * @param {object} [deps.taskStore] - getReportStats()
 * @param {object} [deps.stateStore] - KV {get,set} for last_sweep_at
 */
export function createReportSweep({ octokitFactory, org, taskStore, stateStore, config = getConfig(), clock = Date.now, build = buildInfo }) {
  const settings = reportSettings(config);
  let lastSweepAt = Number(stateStore?.get('last_sweep_at')) || null;
  let running = false;
  let timer = null;

  async function run() {
    if (running) return { written: false, error: 'already running' };
    running = true;
    try {
      const octokit = trackOctokit(await octokitFactory());
      const readme = readmeContext(config);
      const labelFixes = settings.reconcileLabels ? [] : null;
      const wantModel = settings.bypassActors || settings.orgSecrets || settings.orgRunnerGroups || settings.orgActionsPrApproval;
      const { model, error: modelError } = wantModel ? loadOrgModel(settings.orgModelPath) : { model: null, error: null };
      if (modelError) getLogger().error({ error: modelError }, 'org-model: no model; the drift checks apply the floor only');
      const repos = await sweepOrg(octokit, org, getStandards(config), clock, readme,
        { mirror: settings.requiredContextsMirror, concurrency: settings.ciConcurrency, hostnameScan: settings.hostnameScan,
          labels: settings.labelsSynced, labelFixes, bypass: settings.bypassActors, model });
      if (repos.length > MAX_REPOS) {
        getLogger().error({ repos: repos.length, max: MAX_REPOS }, 'report: too many repos; previous report kept');
        return { written: false, error: 'too many repos' };
      }
      lastSweepAt = clock();
      stateStore?.set('last_sweep_at', String(lastSweepAt));
      const now = clock();
      const report = buildReport({
        org,
        now,
        build: build(),
        source: { trigger: 'sweep', last_sweep_at: iso(lastSweepAt), api: await rateNow(octokit, now) },
        repos,
        orgChecks: await orgChecks(octokit, org, settings, model),
        reviews: reviewTotals(settings.windowDays, now),
        tasks: taskStore?.getReportStats(now) ||
          { pending: 0, in_progress: 0, failed: 0, oldest_pending_age_s: 0, stale_in_progress: 0 }
      });
      const res = writeReport(settings.path, report);
      if (readme) await syncReadmes(octokit, org, readme.syncs, readme.repos);
      if (labelFixes?.length) await reconcileDependabotLabels(octokit, org, labelFixes);
      if (res.written) getLogger().info({ path: settings.path, bytes: res.bytes, repos: repos.length }, 'report: written');
      else getLogger().error({ error: res.error }, 'report: not written; previous report kept');
      // Auto fixes on the owner-approved list only, and only after a report
      // was written (src/auto-apply.js).
      if (res.written) {
        const applied = await autoApply(octokit, org, repos.map((r) => r.name), config);
        if (applied.length) res.applied = applied;
      }
      return res;
    } catch (err) {
      getLogger().error({ err: err.message }, 'report: sweep failed; previous report kept');
      return { written: false, error: err.message };
    } finally {
      running = false;
    }
  }

  function due(now = clock()) {
    return !lastSweepAt || now - lastSweepAt >= settings.intervalMs;
  }

  function start({ checkEveryMs = 15 * 60 * 1000, firstAfterMs = 2 * 60 * 1000 } = {}) {
    const tick = () => { if (due()) run(); };
    setTimeout(tick, firstAfterMs).unref?.();
    timer = setInterval(tick, checkEveryMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { run, due, start, stop, settings, get lastSweepAt() { return lastSweepAt; } };
}
