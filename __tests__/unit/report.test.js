import fs from 'fs';
import os from 'os';
import path from 'path';
import * as yaml from 'js-yaml';
import { getStandards, evaluateRepo, renderWorkflowTemplate } from '../../src/standards.js';
import { validateConfig } from '../../src/schema.js';
import {
  validateReport, writeReport, repoEntry, reportIdent, buildReport, summarize, iso, MAX_REPOS, MAX_CHECKS, MAX_BYTES,
  requiredContextsMirror, labelsSynced
} from '../../src/report.js';
import {
  countReview, reviewTotals, recordApiResponse, apiSnapshot, trackOctokit, setReviewStatsStore, _resetReportStats
} from '../../src/report-stats.js';
import { createReportSweep, reportSettings, buildInfo, sweepOrg } from '../../src/report-sweep.js';
import { initTaskStore } from '../../src/task-store.js';
import { initKVStore } from '../../src/persistent-kv.js';

const REPO_CONFIG = yaml.load(fs.readFileSync(path.join(__dirname, '..', '..', 'config.yml'), 'utf8'));
const std = () => getStandards(REPO_CONFIG);
const ADMIN = { actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' };
const ok = (body) => ({ status: 200, body });
const err = (status, message) => ({ status, body: { message } });

/** warte src/temper/report.rs tests::sample(), verbatim: the contract fixture. */
function warteSample() {
  return {
    schema: 'temper-report.v1',
    generated_at: '2026-11-04T06:00:00Z',
    temper: { version: '2.4.0', commit: 'a'.repeat(40), config_sha256: 'b'.repeat(64) },
    org: 'pulseengine',
    source: { trigger: 'webhook', last_sweep_at: '2026-11-04T01:00:00Z',
      api: { calls_last_hour: 12, remaining: 4980, limit: 5000, reset_at: '2026-11-04T07:00:00Z' } },
    summary: { repos: 2, compliant: 1, noncompliant: 1, unknown: 0 },
    repos: [
      { name: 'warte', checked_at: '2026-11-04T05:59:00Z', default_branch: 'main',
        checks: [{ id: 'protection.present', ok: true, severity: 'critical', code: 'ok' }] },
      { name: 'spar', checked_at: '2026-11-04T05:00:00Z', default_branch: 'main',
        checks: [
          { id: 'protection.signed_commits', ok: false, severity: 'high', code: 'missing' },
          { id: 'dependabot.config', ok: null, severity: 'medium', code: 'error_permission' }
        ] }
    ],
    org_checks: [{ id: 'standards.drift', ok: false, severity: 'medium', code: 'divergent_undeclared' }],
    reviews: { window_days: 7, posted: 3, suppressed_no_findings: 5, findings: 4,
      dropped_unquoted: 1, rivet_oracle_runs: 2, errors: 0 },
    tasks: { pending: 0, in_progress: 0, failed: 1, oldest_pending_age_s: 0, stale_in_progress: 0 }
  };
}

// The workflows a compliant repo has: one producing `build`, and the
// hostname-scan stub producing the required `hostname-scan` check.
const WORKFLOW_TEXTS = {
  '.github/workflows/ci.yml': 'on: [pull_request]\njobs:\n  build: { runs-on: x, steps: [{ run: make }] }\n',
  // the template rendered at config.yml's pin, as the owner pushes it
  '.github/workflows/hostname-scan.yml': renderWorkflowTemplate(
    fs.readFileSync(path.join(__dirname, '..', '..', 'templates', 'workflows', 'hostname-scan.yml'), 'utf8'),
    { pin: REPO_CONFIG.standards.required_workflows[0].pin, defaultBranch: 'main' })
};

function compliantSnapshot(name = 'good') {
  const managed = {
    id: 100, name: 'temper-default-branch-protection', target: 'branch', enforcement: 'active',
    source_type: 'Repository', conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
    rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }, { type: 'required_signatures' },
      { type: 'pull_request', parameters: {} },
      { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: false,
        required_status_checks: [{ context: 'build' }, { context: 'hostname-scan', integration_id: 15368 }] } }],
    bypass_actors: []
  };
  // The tag standard (owner, 2026-11-26), as tag-v-protection carries it.
  const tags = [
    { id: 901, name: 'tag-v-protection', target: 'tag', enforcement: 'active', source_type: 'Repository',
      conditions: { ref_name: { include: ['refs/tags/v*'], exclude: [] } },
      rules: [{ type: 'deletion' }, { type: 'update' }], bypass_actors: [ADMIN] }
  ];
  return {
    name,
    owner: 'pulseengine',
    repo: ok({ name, default_branch: 'main', private: false, fork: false, archived: false,
      allow_merge_commit: true, allow_squash_merge: true, allow_rebase_merge: false,
      allow_auto_merge: true, allow_update_branch: false, delete_branch_on_merge: true }),
    protection: ok({
      required_status_checks: { strict: false, contexts: ['build'], checks: [{ context: 'build' }] },
      enforce_admins: { enabled: true },
      required_signatures: { enabled: true },
      required_pull_request_reviews: { required_approving_review_count: 1 },
      required_linear_history: { enabled: false }
    }),
    branchRules: ok(managed.rules.map((r) => ({ ...r, ruleset_id: 100, ruleset_source_type: 'Repository' }))),
    rulesets: { status: 200, items: [managed, ...tags] },
    workflows: ok([{ name: 'ci.yml', path: '.github/workflows/ci.yml' },
      { name: 'hostname-scan.yml', path: '.github/workflows/hostname-scan.yml' }]),
    workflowTexts: Object.entries(WORKFLOW_TEXTS).map(([p, text]) => ({ path: p, text }))
  };
}

const T = '2026-11-08T10:00:00Z';
const BUILD = () => ({ version: '1.0.0', commit: 'c'.repeat(40), config_sha256: 'd'.repeat(64) });
const entry = (snap, s = std()) => repoEntry(snap, evaluateRepo(snap, s), T);
/** The standards with no accepted deviation. */
const strictStd = () => ({ ...std(), accepted_deviations: new Set() });
/** Real drift (not an accepted deviation): signed commits off. */
function unsigned(snap) {
  snap.protection.body.required_signatures.enabled = false;
  snap.branchRules.body = snap.branchRules.body.filter((r) => r.type !== 'required_signatures');
  return snap;
}
const byId = (e) => Object.fromEntries(e.checks.map((c) => [c.id, c]));

// rivet: verifies VER-013
describe('validateReport mirrors warte\'s parser', () => {
  it('accepts warte\'s own sample report', () => {
    expect(validateReport(warteSample())).toBeNull();
  });

  // The same cases as warte's anything_but_enums_identifiers_times_and_hex_is_refused.
  const cases = [
    ['unknown field', (v) => { v.note = 'hello'; }],
    ['unknown nested field', (v) => { v.repos[0].title = 'x'; }],
    ['schema', (v) => { v.schema = 'temper-report.v2'; }],
    ['free text name', (v) => { v.repos[0].name = '<script>alert(1)</script>'; }],
    ['branch with space', (v) => { v.repos[0].default_branch = 'my branch'; }],
    ['unknown check id', (v) => { v.repos[0].checks[0].id = 'protection.whatever'; }],
    ['unknown code', (v) => { v.repos[0].checks[0].code = 'fine'; }],
    ['unknown severity', (v) => { v.org_checks[0].severity = 'urgent'; }],
    ['ok with an error code', (v) => { v.repos[1].checks[1].ok = true; }],
    ['null ok with a decided code', (v) => { v.repos[0].checks[0].ok = null; }],
    ['bad time', (v) => { v.generated_at = 'yesterday'; }],
    ['short commit', (v) => { v.temper.commit = 'abc'; }],
    ['version text', (v) => { v.temper.version = 'latest and greatest'; }],
    ['negative count', (v) => { v.tasks.failed = -1; }],
    ['trigger', (v) => { v.source.trigger = 'manual'; }],
    ['too many repos', (v) => { v.repos = Array(MAX_REPOS + 1).fill(v.repos[0]); }],
    ['too many checks', (v) => { v.repos[0].checks = Array(MAX_CHECKS + 1).fill(v.repos[0].checks[0]); }],
    ['missing field', (v) => { delete v.tasks.stale_in_progress; }]
  ];
  it.each(cases)('refuses: %s, without quoting the input', (_what, edit) => {
    const v = warteSample();
    edit(v);
    const e = validateReport(v);
    expect(e).toMatch(/^invalid /);
    expect(e).not.toMatch(/script|hello/);
  });

  it('a null last_sweep_at (never swept) is fine', () => {
    const v = warteSample();
    v.source.last_sweep_at = null;
    expect(validateReport(v)).toBeNull();
  });
});

// rivet: verifies VER-041
describe('repoEntry maps standards findings to report checks', () => {
  it('positive control: a compliant repo reports only ok checks', () => {
    const e = entry(compliantSnapshot());
    expect(e.name).toBe('good');
    expect(e.default_branch).toBe('main');
    expect(e.checks.every((c) => c.ok === true && c.code === 'ok')).toBe(true);
    expect(Object.keys(byId(e))).toEqual(expect.arrayContaining([
      'protection.present', 'protection.enforce_admins', 'protection.required_checks',
      'protection.signed_commits', 'protection.required_reviews', 'ruleset.tag_v', 'merge.settings', 'merge.auto_merge']));
  });

  it('negative controls: each broken standard fails its own check', () => {
    let snap = compliantSnapshot();
    snap.protection.body.required_signatures.enabled = false;
    snap.branchRules.body = snap.branchRules.body.filter((r) => r.type !== 'required_signatures');
    expect(byId(entry(snap))['protection.signed_commits']).toMatchObject({ ok: false, code: 'missing', severity: 'high' });

    snap = compliantSnapshot();
    snap.protection.body.enforce_admins.enabled = false;
    expect(byId(entry(snap, strictStd()))['protection.enforce_admins']).toMatchObject({ ok: false, code: 'weaker_than_standard' });

    snap = compliantSnapshot();
    snap.repo.body.allow_rebase_merge = true;
    expect(byId(entry(snap))['merge.settings']).toMatchObject({ ok: false });

    snap = compliantSnapshot();
    snap.rulesets.items = snap.rulesets.items.filter((r) => r.target !== 'tag');
    expect(byId(entry(snap))['ruleset.tag_v']).toMatchObject({ ok: false, code: 'missing' });

    snap = compliantSnapshot();
    snap.rulesets.items.find((r) => r.id === 901).rules = [{ type: 'deletion' }];
    expect(byId(entry(snap))['ruleset.tag_v']).toMatchObject({ ok: false, code: 'weaker_than_standard', severity: 'high' });
  });

  it('accepted deviations report divergent_declared, ok, severity low (owner 2026-11-26)', () => {
    const snap = compliantSnapshot();
    snap.protection.body.enforce_admins.enabled = false;
    snap.protection.body.required_pull_request_reviews.required_approving_review_count = 0;
    const e = byId(entry(snap));
    expect(e['protection.enforce_admins']).toEqual({ id: 'protection.enforce_admins', ok: true, severity: 'low', code: 'divergent_declared' });
    expect(e['protection.required_reviews']).toEqual({ id: 'protection.required_reviews', ok: true, severity: 'low', code: 'divergent_declared' });
    expect(summarize([entry(snap)])).toEqual({ repos: 1, compliant: 1, noncompliant: 0, unknown: 0 });
  });

  it('drift in the same check outranks an accepted deviation', () => {
    const snap = compliantSnapshot();
    snap.protection.body.enforce_admins.enabled = false;
    snap.rulesets.items[0].bypass_actors = [ADMIN];
    expect(byId(entry(snap))['protection.enforce_admins']).toMatchObject({ ok: false, code: 'weaker_than_standard', severity: 'high' });
  });

  it("varve's tag rule (deletion, update, required_signatures) reports stricter_than_standard", () => {
    const snap = compliantSnapshot('varve');
    snap.rulesets.items.find((r) => r.id === 901).rules.push({ type: 'required_signatures' });
    expect(byId(entry(snap))['ruleset.tag_v']).toEqual({ id: 'ruleset.tag_v', ok: true, severity: 'high', code: 'stricter_than_standard' });
  });

  it('a fail-open skipped required check is drift and fails standards.drift', () => {
    const snap = compliantSnapshot();
    const ci = [
      'on: [pull_request]',
      'jobs:',
      '  changes: { runs-on: x, steps: [{ run: detect }] }',
      '  build: { needs: changes, if: "needs.changes.outputs.rust == \'true\'", runs-on: x, steps: [{ run: make }] }'
    ].join('\n');
    snap.workflowTexts = [{ path: '.github/workflows/ci.yml', text: ci },
      { path: '.github/workflows/hostname-scan.yml', text: WORKFLOW_TEXTS['.github/workflows/hostname-scan.yml'] }];
    const ev = evaluateRepo(snap, std());
    expect(ev.findings.find((f) => f.rule === 'gate_skip')).toMatchObject({ drift: true, fix: 'owner' });
    expect(byId(entry(snap))['standards.drift']).toMatchObject({ ok: false });
    snap.probeContract = true;
    expect(evaluateRepo(snap, std()).findings.find((f) => f.rule === 'gate_skip').drift).toBe(false);
  });

  it('an unreadable repo is undecided, not compliant', () => {
    const snap = compliantSnapshot('gone');
    snap.repo = err(403, 'Resource not accessible');
    const e = entry(snap);
    expect(e.checks).toEqual([{ id: 'protection.present', ok: null, severity: 'critical', code: 'error_permission' }]);
    expect(summarize([e])).toEqual({ repos: 1, compliant: 0, noncompliant: 0, unknown: 1 });
  });

  it('a branch name warte would refuse is mapped, not allowed to sink the report', () => {
    const snap = compliantSnapshot('slashy');
    snap.repo.body.default_branch = 'release/1.x';
    const e = entry(snap);
    expect(e.default_branch).toBe('release_1.x');
    const r = warteSample();
    r.repos.push(e);
    expect(validateReport(r)).toBeNull();
    expect(reportIdent('')).toBe('_');
    expect(reportIdent('a'.repeat(150))).toHaveLength(100);
  });

  it('archived repos are left out; forks are not_applicable', () => {
    const a = compliantSnapshot('old');
    a.repo.body.archived = true;
    expect(entry(a)).toBeNull();
    const f = compliantSnapshot('fork');
    f.repo.body.fork = true;
    expect(entry(f).checks).toEqual([{ id: 'protection.present', ok: true, severity: 'critical', code: 'not_applicable' }]);
  });

  it('a report built from entries is one warte accepts', () => {
    const bad = unsigned(compliantSnapshot('bad'));
    const repos = [entry(compliantSnapshot()), entry(bad)];
    const r = buildReport({
      org: 'pulseengine', now: Date.parse(T),
      build: { version: '1.0.0', commit: 'c'.repeat(40), config_sha256: 'd'.repeat(64) },
      source: { trigger: 'sweep', last_sweep_at: T, api: { calls_last_hour: 1, remaining: 2, limit: 3, reset_at: T } },
      repos,
      reviews: reviewTotals(7, Date.parse(T)),
      tasks: { pending: 0, in_progress: 0, failed: 0, oldest_pending_age_s: 0, stale_in_progress: 0 }
    });
    expect(validateReport(r)).toBeNull();
    expect(r.summary).toEqual({ repos: 2, compliant: 1, noncompliant: 1, unknown: 0 });
    expect(r.generated_at).toBe(T);
  });
});

// rivet: verifies VER-013
describe('writeReport', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('writes 0640 atomically, leaving no temp file', () => {
    const file = path.join(dir, 'report.json');
    expect(writeReport(file, warteSample())).toMatchObject({ written: true });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(warteSample());
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    expect(fs.readdirSync(dir)).toEqual(['report.json']);
  });

  it('an invalid or oversized report keeps the previous file', () => {
    const file = path.join(dir, 'report.json');
    writeReport(file, warteSample());
    const before = fs.readFileSync(file, 'utf8');
    const v = warteSample();
    v.org = 'not an ident';
    expect(writeReport(file, v)).toEqual({ written: false, error: 'invalid org' });
    const big = warteSample();
    const one = big.repos[0];
    big.repos = Array.from({ length: MAX_REPOS }, (_, i) => ({ ...one, name: `r${i}`,
      checks: Array.from({ length: MAX_CHECKS }, () => one.checks[0]) }));
    expect(writeReport(file, big)).toEqual({ written: false, error: `larger than ${MAX_BYTES} bytes` });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(fs.readdirSync(dir)).toEqual(['report.json']);
  });
});

describe('report-stats', () => {
  afterEach(() => _resetReportStats());

  it('counts reviews per UTC day over the window', () => {
    const now = Date.parse(T);
    countReview('posted', 1, now);
    countReview('findings', 3, now);
    countReview('posted', 1, now - 3 * 86400000);
    countReview('posted', 1, now - 8 * 86400000); // outside a 7-day window
    countReview('bogus', 5, now);
    expect(reviewTotals(7, now)).toEqual({ window_days: 7, posted: 2, suppressed_no_findings: 0,
      findings: 3, dropped_unquoted: 0, rivet_oracle_runs: 0, errors: 0 });
  });

  it('review counters survive a restart through the KV store', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kv-'));
    const db = path.join(dir, 'kv.db');
    let kv = initKVStore(db, 'review_stats');
    setReviewStatsStore(kv);
    countReview('errors', 2);
    kv.close();
    _resetReportStats();
    kv = initKVStore(db, 'review_stats');
    setReviewStatsStore(kv);
    expect(reviewTotals().errors).toBe(2);
    kv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('counts API calls in the last hour and keeps the latest rate headers', () => {
    const now = Date.parse(T);
    recordApiResponse({ 'x-ratelimit-remaining': '4000', 'x-ratelimit-limit': '5000', 'x-ratelimit-reset': '1800000000' }, now - 2 * 3600000);
    recordApiResponse({}, now - 60000);
    recordApiResponse({ 'x-ratelimit-remaining': '3990', 'x-ratelimit-limit': '5000', 'x-ratelimit-reset': '1800000000' }, now);
    expect(apiSnapshot(now)).toEqual({ calls_last_hour: 2, rate: { remaining: 3990, limit: 5000, reset_at_ms: 1800000000000 } });
  });

  it('trackOctokit hooks a client once', () => {
    const hooks = [];
    const kit = { hook: { after: (n, f) => hooks.push(f), error: (n, f) => hooks.push(f) } };
    trackOctokit(kit);
    trackOctokit(kit);
    expect(hooks).toHaveLength(2);
    hooks[0]({ headers: {} });
    expect(apiSnapshot().calls_last_hour).toBe(1);
  });
});

describe('task-store getReportStats', () => {
  it('reports pending age and stale in_progress tasks', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tasks-'));
    const store = initTaskStore(path.join(dir, 'tasks.db'));
    store.enqueue('a', 'a:1', {});
    store.enqueue('b', 'b:1', {});
    store.enqueue('c', 'c:1', {}, { delayMs: 3600000 }); // not yet due
    store.claimNextTask();
    const later = Date.now() + 2 * 3600000;
    const s = store.getReportStats(later);
    expect(s.pending).toBe(2);
    expect(s.in_progress).toBe(1);
    expect(s.stale_in_progress).toBe(1);
    expect(s.oldest_pending_age_s).toBeGreaterThanOrEqual(3600);
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// rivet: verifies VER-013
describe('report sweep', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); _resetReportStats(); });

  function fakeOctokit(snaps, { listFails = false } = {}) {
    const route = (r, p = {}) => {
      const s = snaps[p.repo];
      const pick = {
        'GET /repos/{owner}/{repo}': s?.repo,
        'GET /repos/{owner}/{repo}/branches/{branch}/protection': s?.protection,
        'GET /repos/{owner}/{repo}/rules/branches/{branch}': s?.branchRules,
        'GET /repos/{owner}/{repo}/rulesets': s && ok(s.rulesets.items.map(({ id, name }) => ({ id, name }))),
        'GET /repos/{owner}/{repo}/contents/{path}': s?.workflows
      }[r];
      if (r === 'GET /repos/{owner}/{repo}/rulesets/{ruleset_id}') {
        return ok(s.rulesets.items.find((x) => x.id === p.ruleset_id));
      }
      if (r === 'GET /repos/{owner}/{repo}/contents/{path}' && WORKFLOW_TEXTS[p.path]) {
        return ok({ content: Buffer.from(WORKFLOW_TEXTS[p.path]).toString('base64') });
      }
      if (r === 'GET /rate_limit') return ok({ resources: { core: { remaining: 4900, limit: 5000, reset: 1800000000 } } });
      return pick || err(404, 'Not Found');
    };
    return {
      paginate: async () => {
        if (listFails) throw new Error('boom');
        return Object.values(snaps).map((s) => ({ name: s.name, full_name: `pulseengine/${s.name}`, archived: false }));
      },
      request: async (r, p) => {
        const res = route(r, p);
        if (res.status !== 200) throw Object.assign(new Error(res.body.message), { status: res.status });
        return { status: 200, data: res.body };
      }
    };
  }

  const config = (file) => ({ ...REPO_CONFIG, report: { enabled: true, path: file, sweep_interval_hours: 12 } });

  it('a completed sweep writes a report warte accepts and persists last_sweep_at', async () => {
    const file = path.join(dir, 'report.json');
    const kv = initKVStore(path.join(dir, 'kv.db'), 'report_state');
    const clock = () => Date.parse(T);
    const bad = unsigned(compliantSnapshot('bad'));
    const sweep = createReportSweep({
      octokitFactory: async () => fakeOctokit({ good: compliantSnapshot('good'), bad }),
      org: 'pulseengine', stateStore: kv, config: config(file), clock, build: BUILD
    });
    expect(sweep.due()).toBe(true);
    const res = await sweep.run();
    expect(res.written).toBe(true);
    const r = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(validateReport(r)).toBeNull();
    expect(r.source).toMatchObject({ trigger: 'sweep', last_sweep_at: T });
    expect(r.source.api).toMatchObject({ remaining: 4900, limit: 5000 });
    expect(r.repos.map((x) => x.name)).toEqual(['bad', 'good']);
    expect(r.summary).toEqual({ repos: 2, compliant: 1, noncompliant: 1, unknown: 0 });
    expect(sweep.due()).toBe(false);
    expect(Number(kv.get('last_sweep_at'))).toBe(Date.parse(T));
    // a restart reads it back
    const again = createReportSweep({ octokitFactory: async () => ({}), org: 'pulseengine', stateStore: kv, config: config(file), clock, build: BUILD });
    expect(again.lastSweepAt).toBe(Date.parse(T));
    kv.close();
  });

  it('with a readme context, every swept repo gets readme.shared_blocks and drift is collected', async () => {
    const base = fakeOctokit({ good: compliantSnapshot('good'), bad: unsigned(compliantSnapshot('bad')) });
    const files = { '.github/pulseengine.yaml': 'format: 1\n', 'README.md': 'old\n' };
    const octokit = {
      ...base,
      request: async (r, p) => {
        if (r === 'GET /repos/{owner}/{repo}/contents/{path}' && files[p.path] !== undefined) {
          if (p.repo === 'good' && p.path === '.github/pulseengine.yaml') throw Object.assign(new Error('nf'), { status: 404 });
          return { status: 200, data: { content: Buffer.from(files[p.path]).toString('base64'), sha: 's1' } };
        }
        return base.request(r, p);
      }
    };
    const readme = { mod: 'MOD', templatesDir: '/t', syncs: [], check: () => ({ interface: 1, code: 'divergent_undeclared', reason: '', readme: 'new\n' }) };
    const repos = await sweepOrg(octokit, 'pulseengine', std(), () => Date.parse(T), readme);
    const rb = Object.fromEntries(repos.map((x) => [x.name, x.checks.find((c) => c.id === 'readme.shared_blocks')]));
    expect(rb.good).toEqual({ id: 'readme.shared_blocks', ok: true, severity: 'low', code: 'not_applicable' });
    expect(rb.bad).toEqual({ id: 'readme.shared_blocks', ok: false, severity: 'low', code: 'divergent_undeclared' });
    expect(readme.syncs).toEqual([{ repo: 'bad', branch: 'main', readme: 'new\n' }]);
    expect(repos.every((x) => x.checks.at(-1).id === 'readme.shared_blocks')).toBe(true);
  });

  it('mirror on adds protection.required_contexts_mirror per repo; off adds none', async () => {
    const base = fakeOctokit({ good: compliantSnapshot('good'), bad: compliantSnapshot('bad') });
    const octokit = {
      ...base,
      request: async (r, p) => {
        if (r === 'GET /repos/{owner}/{repo}/contents/{path}' && p.path === '.github/required-contexts.txt') {
          if (p.repo === 'good') throw Object.assign(new Error('nf'), { status: 404 });
          return { status: 200, data: { content: Buffer.from('build\nhostname-scan\nextra\n').toString('base64') } };
        }
        return base.request(r, p);
      }
    };
    const on = await sweepOrg(octokit, 'pulseengine', std(), () => Date.parse(T), null, { mirror: true });
    const mc = Object.fromEntries(on.map((x) => [x.name, x.checks.find((c) => c.id === 'protection.required_contexts_mirror')?.code]));
    expect(mc).toEqual({ bad: 'drift_file_only', good: 'not_applicable' });
    const off = await sweepOrg(octokit, 'pulseengine', std(), () => Date.parse(T));
    expect(off.flatMap((x) => x.checks).some((c) => c.id === 'protection.required_contexts_mirror')).toBe(false);
    expect(reportSettings({ report: { required_contexts_mirror: true } }).requiredContextsMirror).toBe(true);
    expect(reportSettings({}).requiredContextsMirror).toBe(false);
  });

  it('labels on adds labels.synced per repo and collects fixes; off adds none', async () => {
    const base = fakeOctokit({ good: compliantSnapshot('good'), bad: compliantSnapshot('bad') });
    const DEP = 'version: 2\nupdates:\n  - package-ecosystem: npm\n    directory: /\n    labels: [dependencies]\n';
    const octokit = {
      ...base,
      paginate: async (r, p) => (r === 'GET /repos/{owner}/{repo}/labels'
        ? (p.repo === 'good' ? [{ name: 'dependencies' }] : [{ name: 'bug' }])
        : base.paginate(r, p)),
      request: async (r, p) => {
        if (r === 'GET /repos/{owner}/{repo}/contents/{path}' && p.path === '.github/dependabot.yml') {
          return { status: 200, data: { content: Buffer.from(DEP).toString('base64') } };
        }
        return base.request(r, p);
      }
    };
    const fixes = [];
    const on = await sweepOrg(octokit, 'pulseengine', std(), () => Date.parse(T), null, { labels: true, labelFixes: fixes });
    const lc = Object.fromEntries(on.map((x) => [x.name, x.checks.find((c) => c.id === 'labels.synced')?.code]));
    expect(lc).toEqual({ bad: 'missing', good: 'ok' });
    expect(fixes).toEqual([{ repo: 'bad', missing: ['dependencies'] }]);
    const fixesOnly = [];
    const off = await sweepOrg(octokit, 'pulseengine', std(), () => Date.parse(T), null, { labelFixes: fixesOnly });
    expect(off.flatMap((x) => x.checks).some((c) => c.id === 'labels.synced')).toBe(false);
    expect(fixesOnly).toEqual([{ repo: 'bad', missing: ['dependencies'] }]);
    expect(reportSettings({ report: { labels_synced: true, reconcile_labels: true } })).toMatchObject({ labelsSynced: true, reconcileLabels: true });
    expect(reportSettings({})).toMatchObject({ labelsSynced: false, reconcileLabels: false });
    // the schema names the offending key
    for (const k of ['labels_synced', 'reconcile_labels']) {
      expect(validateConfig({ ...REPO_CONFIG, report: { [k]: 'yes' } }).errors).toContain(`report.${k} must be a boolean`);
    }
  });

  it('concurrency on adds ci.concurrency per repo; off adds none', async () => {
    const base = fakeOctokit({ good: compliantSnapshot('good'), bad: compliantSnapshot('bad') });
    const files = {
      good: 'on: push\njobs:\n  a:\n    runs-on: x\n    steps: [{run: "true"}]\n',
      bad: 'on: pull_request\njobs:\n  a:\n    runs-on: x\n    steps: [{run: "true"}]\n'
    };
    const octokit = {
      ...base,
      request: async (r, p) => {
        if (r === 'GET /repos/{owner}/{repo}/contents/{path}' && p.path === '.github/workflows') {
          return { status: 200, data: [{ name: 'ci.yml', path: '.github/workflows/ci.yml' }] };
        }
        if (r === 'GET /repos/{owner}/{repo}/contents/{path}' && p.path === '.github/workflows/ci.yml') {
          return { status: 200, data: { content: Buffer.from(files[p.repo]).toString('base64') } };
        }
        return base.request(r, p);
      }
    };
    const on = await sweepOrg(octokit, 'pulseengine', std(), () => Date.parse(T), null, { concurrency: true });
    const cc = Object.fromEntries(on.map((x) => [x.name, x.checks.find((c) => c.id === 'ci.concurrency')?.code]));
    expect(cc).toEqual({ bad: 'pr_not_cancelled', good: 'ok' });
    const off = await sweepOrg(octokit, 'pulseengine', std(), () => Date.parse(T));
    expect(off.flatMap((x) => x.checks).some((c) => c.id === 'ci.concurrency')).toBe(false);
    expect(reportSettings({ report: { ci_concurrency: true } }).ciConcurrency).toBe(true);
    expect(reportSettings({}).ciConcurrency).toBe(false);
  });

  it('run() passes report.hostname_scan_check and report.ci_concurrency through to the sweep', async () => {
    const file = path.join(dir, 'flags.json');
    const kv = initKVStore(path.join(dir, 'kv-flags.db'), 'report_state');
    const cfg = { ...REPO_CONFIG, report: { enabled: true, path: file, sweep_interval_hours: 12, hostname_scan_check: true, ci_concurrency: true } };
    const sweep = createReportSweep({
      octokitFactory: async () => fakeOctokit({ good: compliantSnapshot('good') }),
      org: 'pulseengine', stateStore: kv, config: cfg, clock: () => Date.parse(T), build: BUILD
    });
    expect((await sweep.run()).written).toBe(true);
    const ids = JSON.parse(fs.readFileSync(file, 'utf8')).repos[0].checks.map((c) => c.id);
    expect(ids).toEqual(expect.arrayContaining(['workflow.hostname_scan', 'ci.concurrency']));
  });

  it('run() with auto_apply writes fixes only on listed repos, after the report is written', async () => {
    const writes = [];
    const runWith = async (autoApplyCfg, tag, build = BUILD) => {
      const file = path.join(dir, `aa-${tag}.json`);
      const base = fakeOctokit({ good: compliantSnapshot('good'), bad: unsigned(compliantSnapshot('bad')), other: unsigned(compliantSnapshot('other')) });
      const octokit = {
        ...base,
        paginate: async (r, p) => (r === 'GET /repos/{owner}/{repo}/rulesets'
          ? (await base.request(r, p)).data : base.paginate(r, p)),
        request: async (r, p) => {
          if (!r.startsWith('GET ')) {
            writes.push(`${tag} ${p.repo} ${r.split(' ')[0]}` + (fs.existsSync(file) ? '' : ' BEFORE-REPORT'));
            return { status: 200, data: {} };
          }
          return base.request(r, p);
        }
      };
      const cfg = { ...REPO_CONFIG, report: { enabled: true, path: file, sweep_interval_hours: 12, auto_apply: autoApplyCfg } };
      return createReportSweep({ octokitFactory: async () => octokit, org: 'pulseengine', config: cfg, clock: () => Date.parse(T), build }).run();
    };
    const on = await runWith({ enabled: true, repos: ['bad', 'good'] }, 'on');
    expect(on.written).toBe(true);
    expect(on.applied.map((a) => a.repo)).toEqual(['bad', 'good']);
    expect(on.applied[0].actions).toContain('classic protection: required_signatures on');
    // 'other' has the same drift but is not listed: never written
    expect(writes.some((w) => w.startsWith('on bad '))).toBe(true);
    expect(writes.every((w) => /^on (bad|good) /.test(w))).toBe(true);
    expect(writes.some((w) => w.endsWith('BEFORE-REPORT'))).toBe(false);
    // negative control: the same drift, the list off, no write
    const off = await runWith({ enabled: false, repos: ['bad', 'good'] }, 'off');
    expect(off.written).toBe(true);
    expect(off.applied).toBeUndefined();
    expect(writes.some((w) => w.startsWith('off '))).toBe(false);
    // a sweep that wrote no report applies nothing
    const unwritten = await runWith({ enabled: true, repos: ['bad'] }, 'unwritten', () => ({ ...BUILD(), commit: '' }));
    expect(unwritten).toEqual({ written: false, error: 'invalid temper.commit' });
    expect(writes.some((w) => w.startsWith('unwritten '))).toBe(false);
  });

  it('hostnameScan on emits workflow.hostname_scan per repo; off emits none', async () => {
    const octokit = fakeOctokit({ good: compliantSnapshot('good') });
    const on = await sweepOrg(octokit, 'pulseengine', std(), () => Date.parse(T), null, { hostnameScan: true });
    expect(on.map((x) => x.checks.find((c) => c.id === 'workflow.hostname_scan')?.code)).toEqual(['ok']);
    const off = await sweepOrg(octokit, 'pulseengine', std(), () => Date.parse(T));
    expect(off.flatMap((x) => x.checks).some((c) => c.id === 'workflow.hostname_scan')).toBe(false);
  });

  it('a build without a commit is refused, keeping the previous file', async () => {
    const file = path.join(dir, 'report.json');
    const sweep = createReportSweep({
      octokitFactory: async () => fakeOctokit({ good: compliantSnapshot('good') }),
      org: 'pulseengine', config: config(file), clock: () => Date.parse(T), build: () => ({ ...BUILD(), commit: '' })
    });
    expect(await sweep.run()).toEqual({ written: false, error: 'invalid temper.commit' });
    expect(fs.existsSync(file)).toBe(false);
  });

  it('buildInfo reads version and hashes config.yml plus config.local.yml', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'build-'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '3.2.1' }));
    fs.writeFileSync(path.join(root, 'config.yml'), 'a: 1\n');
    const b1 = buildInfo(root);
    expect(b1.version).toBe('3.2.1');
    expect(b1.config_sha256).toMatch(/^[0-9a-f]{64}$/);
    fs.writeFileSync(path.join(root, 'config.local.yml'), 'b: 2\n');
    expect(buildInfo(root).config_sha256).not.toBe(b1.config_sha256);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('a sweep that cannot list repos keeps the previous file and last_sweep_at', async () => {
    const file = path.join(dir, 'report.json');
    fs.writeFileSync(file, 'previous');
    const sweep = createReportSweep({
      octokitFactory: async () => fakeOctokit({}, { listFails: true }),
      org: 'pulseengine', config: config(file), clock: () => Date.parse(T), build: BUILD
    });
    expect(await sweep.run()).toEqual({ written: false, error: 'boom' });
    expect(fs.readFileSync(file, 'utf8')).toBe('previous');
    expect(sweep.lastSweepAt).toBeNull();
  });

  it('settings: config.yml enables it; the env var overrides the path', () => {
    expect(validateConfig(REPO_CONFIG).valid).toBe(true);
    expect(reportSettings(REPO_CONFIG)).toMatchObject({ enabled: true, path: '/var/lib/temper/report.json', intervalMs: 12 * 3600000 });
    process.env.TEMPER_REPORT_PATH = '/tmp/x.json';
    expect(reportSettings(REPO_CONFIG).path).toBe('/tmp/x.json');
    delete process.env.TEMPER_REPORT_PATH;
    expect(validateConfig({ ...REPO_CONFIG, report: { path: 'relative' } }).valid).toBe(false);
  });

  it('iso() drops milliseconds', () => {
    expect(iso(Date.parse('2026-11-08T10:00:00.789Z'))).toBe('2026-11-08T10:00:00Z');
  });
});

describe('protection.required_contexts_mirror', () => {
  // compliantSnapshot requires 'build' through classic protection; add 'lint'
  // through a branch ruleset so the live set is the union of both.
  const snap = (file) => {
    const s = compliantSnapshot('r');
    s.branchRules.body.push({ type: 'required_status_checks', ruleset_id: 100, parameters: { required_status_checks: [{ context: 'lint' }] } });
    s.requiredContextsFile = file;
    return s;
  };
  const txt = (t) => ({ status: 200, text: t });
  const code = (s) => requiredContextsMirror(s).check.code;

  it('a snapshot without the file read yields no check', () => {
    expect(requiredContextsMirror(compliantSnapshot('r'))).toBeNull();
  });
  it('file matching classic plus ruleset contexts is ok, comments and order ignored', () => {
    const m = requiredContextsMirror(snap(txt('# mirror\nlint\nhostname-scan\nbuild\n')));
    expect(m).toEqual({ check: { id: 'protection.required_contexts_mirror', ok: true, severity: 'medium', code: 'ok' }, fileOnly: [], protectionOnly: [] });
  });
  it('each drift direction, and both, name the contexts for the log', () => {
    expect(requiredContextsMirror(snap(txt('build\nlint\nhostname-scan\ngate-probe\n')))).toMatchObject({ check: { ok: false, code: 'drift_file_only' }, fileOnly: ['gate-probe'], protectionOnly: [] });
    expect(requiredContextsMirror(snap(txt('build\nhostname-scan\n')))).toMatchObject({ check: { ok: false, code: 'drift_protection_only' }, fileOnly: [], protectionOnly: ['lint'] });
    expect(requiredContextsMirror(snap(txt('build\nhostname-scan\nx\n')))).toMatchObject({ check: { code: 'drift_both' }, fileOnly: ['x'], protectionOnly: ['lint'] });
  });
  it('a file listing nothing is protection-only drift, not an error', () => {
    expect(code(snap(txt('# nothing\n')))).toBe('drift_protection_only');
  });
  it('no file is not_applicable; unreadable inputs are undecided', () => {
    expect(code(snap({ status: 404, text: null }))).toBe('not_applicable');
    expect(requiredContextsMirror(snap({ status: 403, text: null })).check).toMatchObject({ ok: null, code: 'error_permission' });
    expect(code(snap({ status: 500, text: null }))).toBe('error_api');
    const noRules = snap(txt('build\nlint\n')); noRules.branchRules = { status: 502, body: {} };
    expect(code(noRules)).toBe('error_api');
    const noProt = snap(txt('build\nlint\n')); noProt.protection = { status: 403, body: {} };
    expect(code(noProt)).toBe('error_permission');
  });
  it('no classic protection (404) compares against rulesets alone', () => {
    // 'build' is required by both the classic rule and the ruleset in the fixture.
    const s = snap(txt('lint\nhostname-scan\nbuild\n')); s.protection = { status: 404, body: {} };
    s.branchRules.body = s.branchRules.body.map((r) => (r.type === 'required_status_checks' && r.parameters.required_status_checks.some((c) => c.context === 'build')
      ? { ...r, parameters: { required_status_checks: [{ context: 'hostname-scan' }] } } : r));
    expect(requiredContextsMirror(s)).toMatchObject({ check: { code: 'drift_file_only' }, fileOnly: ['build'] });
  });
  it('every code validates in a report', () => {
    const r = warteSample();
    r.repos[0].checks = ['ok', 'not_applicable', 'drift_file_only', 'drift_protection_only', 'drift_both', 'error_api']
      .map((c) => ({ id: 'protection.required_contexts_mirror', ok: c === 'ok' || c === 'not_applicable' ? true : c === 'error_api' ? null : false, severity: 'medium', code: c }));
    expect(validateReport(r)).toBeNull();
  });
  it('every ci.concurrency code validates in a report', () => {
    const r = warteSample();
    const undecided = new Set(['error_api', 'error_permission']);
    r.repos[0].checks = ['ok', 'not_applicable', 'pr_not_cancelled', 'main_cancellable', 'release_cancellable', 'error_parse', 'error_api', 'error_permission']
      .map((c) => ({ id: 'ci.concurrency', ok: c === 'ok' || c === 'not_applicable' ? true : undecided.has(c) ? null : false, severity: 'medium', code: c }));
    expect(validateReport(r)).toBeNull();
  });
  it('every labels.synced code labelsSynced emits validates in a report', () => {
    const DEP = 'version: 2\nupdates:\n  - package-ecosystem: npm\n    directory: /\n    labels: [dependencies]\n';
    const cases = [
      [{ status: 200, text: DEP }, { status: 200, names: ['dependencies'] }],
      [{ status: 200, text: DEP }, { status: 200, names: [] }],
      [{ status: 404, text: null }, null],
      [{ status: 200, text: '[' }, null],
      [{ status: 500, text: null }, null],
      [{ status: 403, text: null }, null]
    ];
    const r = warteSample();
    r.repos[0].checks = cases.map(([f, l]) => labelsSynced({ dependabotFile: f, repoLabels: l }).check);
    expect(r.repos[0].checks.map((c) => c.code)).toEqual(['ok', 'missing', 'not_applicable', 'unknown', 'error_api', 'error_permission']);
    expect(validateReport(r)).toBeNull();
  });
});

describe('workflow.hostname_scan (warte >= 1.6.68, behind report.hostname_scan_check)', () => {
  const on = (snap, s = std()) => repoEntry(snap, evaluateRepo(snap, s), T, { hostnameScan: true });
  const hs = (e) => e.checks.find((c) => c.id === 'workflow.hostname_scan');
  const noStub = (name) => {
    const s = compliantSnapshot(name);
    s.workflows = ok([{ name: 'ci.yml', path: '.github/workflows/ci.yml' }]);
    s.workflowTexts = s.workflowTexts.filter((t) => t.path !== '.github/workflows/hostname-scan.yml');
    return s;
  };

  it('stub present and required: ok, and standards.drift carries nothing for it', () => {
    const e = on(compliantSnapshot('good'));
    expect(hs(e)).toEqual({ id: 'workflow.hostname_scan', ok: true, severity: 'high', code: 'ok' });
  });

  it('stub absent: missing on its own id, and standards.drift no longer reports it', () => {
    // Not required either: a required context with no workflow producing it
    // is a separate (gate-skip) finding in standards.drift.
    const s = noStub('bare');
    s.branchRules.body = s.branchRules.body.map((r) => (r.type === 'required_status_checks'
      ? { ...r, parameters: { ...r.parameters, required_status_checks: [{ context: 'build' }] } } : r));
    const e = on(s);
    expect(hs(e)).toEqual({ id: 'workflow.hostname_scan', ok: false, severity: 'high', code: 'missing' });
    expect(byId(e)['standards.drift'] ?? { ok: true, code: 'ok' }).toMatchObject({ ok: true, code: 'ok' });
  });

  it('stub at the path but not the template: weaker_than_standard; text unread: error_api, never ok', () => {
    const other = compliantSnapshot('other');
    other.workflowTexts = other.workflowTexts.map((t) => (t.path.endsWith('hostname-scan.yml')
      ? { ...t, text: 'on: [pull_request]\njobs:\n  hostname-scan: { runs-on: x, steps: [{ run: "true" }] }\n' } : t));
    expect(hs(on(other))).toEqual({ id: 'workflow.hostname_scan', ok: false, severity: 'high', code: 'weaker_than_standard' });
    const unread = compliantSnapshot('unread');
    unread.workflowTexts = unread.workflowTexts.filter((t) => !t.path.endsWith('hostname-scan.yml'));
    expect(hs(on(unread))).toEqual({ id: 'workflow.hostname_scan', ok: null, severity: 'high', code: 'error_api' });
  });

  it('negative control, flag off: the same repo folds it into standards.drift and emits no new id', () => {
    const e = entry(noStub('bare'));
    expect(hs(e)).toBeUndefined();
    expect(byId(e)['standards.drift']).toMatchObject({ ok: false, code: 'missing' });
  });

  it('stub present but its context not required: weaker_than_standard', () => {
    const s = compliantSnapshot('loose');
    const strip = (rules) => rules.map((r) => (r.type === 'required_status_checks'
      ? { ...r, parameters: { ...r.parameters, required_status_checks: [{ context: 'build' }] } } : r));
    s.rulesets.items[0].rules = strip(s.rulesets.items[0].rules);
    s.branchRules.body = strip(s.branchRules.body);
    expect(hs(on(s))).toMatchObject({ ok: false, code: 'weaker_than_standard' });
  });

  it('held repo: not_applicable; unread workflows directory: error_*, never missing', () => {
    const held = noStub('pulseengine-layers');
    expect(hs(on(held, std()))).toMatchObject({ ok: true, code: 'not_applicable' });
    const unread = noStub('r');
    unread.workflows = { status: 502, body: {} };
    expect(hs(on(unread))).toEqual({ id: 'workflow.hostname_scan', ok: null, severity: 'high', code: 'error_api' });
    unread.workflows = { status: 403, body: {} };
    expect(hs(on(unread))).toMatchObject({ ok: null, code: 'error_permission' });
  });

  it('every code validates in a report, with nothing but {id, ok, severity, code}', () => {
    const r = warteSample();
    r.repos[0].checks = [hs(on(compliantSnapshot('a'))), hs(on(noStub('b'))),
      ...['not_applicable', 'weaker_than_standard', 'error_api', 'error_permission'].map((c) => ({
        id: 'workflow.hostname_scan', ok: c === 'not_applicable' ? true : c.startsWith('error_') ? null : false, severity: 'high', code: c }))];
    expect(validateReport(r)).toBeNull();
    for (const c of r.repos[0].checks) expect(Object.keys(c).sort()).toEqual(['code', 'id', 'ok', 'severity']);
  });

  it('reportSettings reads the flag; config.yml ships it off; the schema wants a boolean', () => {
    expect(reportSettings({ report: { hostname_scan_check: true } }).hostnameScan).toBe(true);
    expect(reportSettings({}).hostnameScan).toBe(false);
    const cfg = yaml.load(fs.readFileSync(path.join(__dirname, '..', '..', 'config.yml'), 'utf8'));
    expect(cfg.report.hostname_scan_check).toBe(false);
    expect(validateConfig({ report: { hostname_scan_check: 'yes' } }).errors.join(' ')).toContain('report.hostname_scan_check');
  });
});
