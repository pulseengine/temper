/**
 * REQ-068: temper writes a repo's rules only from a complete read of them, and
 * never removes a required check. A fake GitHub answers the real
 * snapshot, configure, enforce, plan and scoped-sync code.
 */
import { fetchSnapshot, enforceStandards, getStandards, snapshotProblem } from '../../src/standards.js';
import { _setConfigForTesting, getConfig, getBranchProtectionConfig, mergePullRequestRules } from '../../src/config.js';
import { configureRepository, reconcileStandards } from '../../src/repository.js';
import { synchronizeAllRepositories } from '../../src/organization.js';
import { ensureRepositoryRuleset, applyRulesetFromBranchProtection } from '../../src/rulesets.js';
import { applyBranchProtection } from '../../src/branch-protection.js';
import { planOrg, renderPlan } from '../../src/plan.js';
import { scopedSync } from '../../src/scoped-sync.js';
import { autoApply } from '../../src/auto-apply.js';

const CHECKS = ['build', 'test', 'proofs'];
const MANAGED = 'temper-default-branch-protection';
const httpError = (status, message = `HTTP ${status}`) => Object.assign(new Error(message), { status });

const checksRule = (contexts) => ({
  type: 'required_status_checks',
  parameters: {
    strict_required_status_checks_policy: true,
    required_status_checks: contexts.map((context) => ({ context, integration_id: 15368 }))
  }
});
const ruleset = (contexts = CHECKS, extra = {}) => ({
  id: 7, name: MANAGED, target: 'branch', enforcement: 'active', source_type: 'Repository', bypass_actors: [],
  conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
  rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }, ...(contexts.length ? [checksRule(contexts)] : [])],
  ...extra
});
const rulesOf = (rs) => rs.rules.map((r) => ({ ...r, ruleset_id: rs.id }));

const REPO = 'GET /repos/{owner}/{repo}';
const PROTECTION = 'GET /repos/{owner}/{repo}/branches/{branch}/protection';
const RULES = 'GET /repos/{owner}/{repo}/rules/branches/{branch}';
const LIST = 'GET /repos/{owner}/{repo}/rulesets';
const DETAIL = 'GET /repos/{owner}/{repo}/rulesets/{ruleset_id}';

/** `answers[route]` replaces that route's answer: an Error is thrown, a value is the body. */
function github(answers = {}, { repos = ['demo'], repo = {} } = {}) {
  const writes = [];
  const body = (route, p) => {
    if (route in answers) {
      const a = answers[route];
      const v = typeof a === 'function' ? a(p) : a;
      if (v instanceof Error) throw v;
      if (v !== undefined) return v;
    }
    switch (route) {
      case REPO: return { name: p.repo, owner: { login: p.owner }, full_name: `${p.owner}/${p.repo}`, default_branch: 'main',
        private: false, fork: false, archived: false, allow_auto_merge: true, ...repo };
      case PROTECTION: throw httpError(404, 'Branch not protected');
      case RULES: return rulesOf(ruleset());
      case LIST: return [ruleset()];
      case DETAIL: return ruleset();
      case 'GET /repos/{owner}/{repo}/labels':
      case 'GET /repos/{owner}/{repo}/pulls': return [];
      default: throw httpError(404, 'Not Found');
    }
  };
  const octokit = {
    async request(route, p = {}) {
      if (!route.startsWith('GET ')) {
        writes.push({ route, p });
        return { status: 200, data: { id: 7, number: 1 } };
      }
      // planOrg pages through request(), the org sync through paginate().
      if (route === 'GET /orgs/{org}/repos') return { status: 200, data: p.page > 1 ? [] : await octokit.paginate(route) };
      return { status: 200, data: body(route, p) };
    },
    async paginate(route, p = {}) {
      if (route === 'GET /orgs/{org}/repos') return repos.map((name) => ({ name, full_name: `pulseengine/${name}`, owner: { login: 'pulseengine' }, default_branch: 'main' }));
      if (route === LIST) return body(LIST, p);
      return [];
    }
  };
  return { octokit, writes };
}

const std = (over = {}) => ({ ...getStandards(getConfig()), ...over });
const bp = () => mergePullRequestRules(getBranchProtectionConfig({ name: 'demo' }) || {});
const repoInfo = (name = 'demo') => ({ name, owner: { login: 'pulseengine' }, default_branch: 'main' });
const managedWrite = (writes) => writes.find((w) => w.route.includes('/rulesets') && w.p.name === MANAGED);
const contextsOf = (w) => (w.p.rules.find((r) => r.type === 'required_status_checks')?.parameters.required_status_checks || []).map((c) => c.context);

const big = (n, item) => Array.from({ length: n }, (_, i) => item(i));

// [what GitHub answers, the answers]
const INCOMPLETE = [
  ['repository 502', { [REPO]: httpError(502) }],
  ['repository without a name', { [REPO]: {} }],
  ['protection 502', { [PROTECTION]: httpError(502) }],
  ['protection 403', { [PROTECTION]: httpError(403, 'Resource not accessible by integration') }],
  ['protection 429', { [PROTECTION]: httpError(429) }],
  ['protection 404 that does not say the branch is unprotected', { [PROTECTION]: httpError(404, 'Not Found') }],
  ['protection with an empty body', { [PROTECTION]: '' }],
  ['branch rules 502', { [RULES]: httpError(502) }],
  ['branch rules 403', { [RULES]: httpError(403) }],
  ['branch rules 404', { [RULES]: httpError(404, 'Not Found') }],
  ['branch rules that are not a list', { [RULES]: {} }],
  ['branch rules with no status (connection lost)', { [RULES]: new Error('socket hang up') }],
  ['a full page of branch rules', { [RULES]: [...rulesOf(ruleset()), ...big(97, () => ({ type: 'deletion', ruleset_id: 7 }))] }],
  ['empty branch rules although the ruleset has checks', { [RULES]: [] }],
  ['branch rules without the checks the ruleset has', { [RULES]: rulesOf(ruleset([])) }],
  ['branch rules with only some of the checks the ruleset has', { [RULES]: rulesOf(ruleset(['build'])) }],
  ['a checks rule without its parameters', { [RULES]: [...rulesOf(ruleset()), { type: 'required_status_checks', ruleset_id: 7 }] }],
  ['ruleset list 502', { [LIST]: httpError(502) }],
  ['ruleset list 403', { [LIST]: httpError(403) }],
  ['a repository without a default branch', { [REPO]: { name: 'demo' } }],
  ['protection that is an empty object', { [PROTECTION]: {} }],
  ['protection that is a list', { [PROTECTION]: [] }],
  ['branch rules without the checks another active ruleset has', { [LIST]: [ruleset(), { ...ruleset(['old']), id: 9, name: 'older' }],
    [DETAIL]: (p) => (p.ruleset_id === 9 ? { ...ruleset(['old']), id: 9, name: 'older' } : ruleset()) }],
  ['a ruleset checks rule without its parameters', { [DETAIL]: ruleset(CHECKS, { rules: [{ type: 'deletion' }, { type: 'required_status_checks' }] }) }],
  ['a ruleset list that is not a list', { [LIST]: {} }],
  ['a ruleset list that is not a list, and no branch rules', { [LIST]: {}, [RULES]: [] }],
  ['ruleset list 502, and no branch rules', { [LIST]: httpError(502), [RULES]: [] }],
  ['an empty ruleset list although branch rules name a ruleset', { [LIST]: [] }],
  ['a full page of rulesets', { [LIST]: big(100, (i) => ({ ...ruleset(), id: i + 7, name: i ? `r${i}` : MANAGED })) }],
  ['ruleset detail 502', { [DETAIL]: httpError(502) }],
  ['ruleset detail 403', { [DETAIL]: httpError(403) }],
  ['ruleset detail without rules', { [DETAIL]: ruleset(CHECKS, { rules: undefined }) }],
  ['a ruleset detail without a check the branch rules show', { [DETAIL]: ruleset(['build', 'test']) }],
  ['a ruleset detail without a rule the branch rules show', { [DETAIL]: ruleset(CHECKS, { rules: [checksRule(CHECKS)] }) }],
  ['another ruleset with an empty detail', { [LIST]: [ruleset(), { ...ruleset(['old']), id: 9, name: 'older' }], [RULES]: [...rulesOf(ruleset()), { ...checksRule(['old']), ruleset_id: 9 }],
    [DETAIL]: (p) => (p.ruleset_id === 9 ? { ...ruleset([]), id: 9, name: 'older', rules: [] } : ruleset()) }],
  ['a public repository answered as if it needed the paid plan', { [LIST]: httpError(403, 'Upgrade to GitHub Pro or make this repository public to enable this feature.') }],
  ['ruleset detail and branch rules both empty', { [DETAIL]: ruleset([], { rules: [] }), [RULES]: [] }]
];

describe('REQ-068: an incomplete read of the protection writes nothing', () => {
  it('control: a complete read keeps every required check', async () => {
    const { octokit, writes } = github();
    const res = await configureRepository(octokit, repoInfo());
    expect(res.success).toBe(true);
    expect(contextsOf(managedWrite(writes))).toEqual(CHECKS);
  });

  it.each(INCOMPLETE)('configureRepository: %s', async (_name, answers) => {
    const { octokit, writes } = github(answers);
    const res = await configureRepository(octokit, repoInfo());
    expect(writes).toEqual([]);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/^Nothing changed: .*could not be read completely/);
  });

  it.each(INCOMPLETE)('enforceStandards: %s', async (_name, answers) => {
    const { octokit, writes } = github(answers);
    const snap = await fetchSnapshot(octokit, 'pulseengine', 'demo');
    await expect(enforceStandards(octokit, 'pulseengine', bp(), snap, std())).rejects.toThrow(/could not be read completely/);
    expect(writes).toEqual([]);
  });

  it('reconcileStandards refuses, so its task is retried', async () => {
    const { octokit, writes } = github({ [RULES]: httpError(403) });
    await expect(reconcileStandards(octokit, repoInfo())).rejects.toThrow(/could not be read completely/);
    expect(writes).toEqual([]);
  });

  it('auto-apply reports the repo as failed and goes on', async () => {
    const { octokit, writes } = github({ [RULES]: (p) => (p.repo === 'demo' ? httpError(502) : undefined) });
    const config = { ...getConfig(), report: { auto_apply: { enabled: true, repos: ['demo', 'other'] } } };
    const res = await autoApply(octokit, 'pulseengine', ['demo', 'other'], config);
    expect(res.map((r) => [r.repo, r.action])).toEqual([['demo', 'failed'], ['other', 'applied']]);
    expect(res[0].error).toMatch(/could not be read completely/);
    expect(writes.every((w) => w.p.repo === 'other')).toBe(true);
  });

  it('a new repository with no branch and no rules is still configured', async () => {
    const { octokit, writes } = github({ [PROTECTION]: httpError(404, 'Branch not found'), [RULES]: [], [LIST]: [] });
    const res = await configureRepository(octokit, repoInfo(), undefined, { skipBranchScopedWork: true });
    expect(res).toMatchObject({ success: true, partial: true });
    expect(managedWrite(writes).route).toBe('POST /repos/{owner}/{repo}/rulesets');
  });

  it('a fork and a private repo without the paid plan keep their old handling', async () => {
    const fork = github({ [RULES]: httpError(502) }, { repo: { fork: true } });
    expect((await configureRepository(fork.octokit, repoInfo())).success).toBe(true);
    expect(managedWrite(fork.writes)).toBeUndefined();
    const paid = httpError(403, 'Upgrade to GitHub Pro or make this repository public to enable this feature.');
    const free = github({ [PROTECTION]: paid, [RULES]: paid, [LIST]: paid }, { repo: { private: true } });
    expect((await configureRepository(free.octokit, repoInfo())).success).toBe(true);
    expect(managedWrite(free.writes)).toBeUndefined();
  });

  it('snapshotProblem names what was missing', async () => {
    const { octokit } = github({ [RULES]: httpError(502) });
    expect(snapshotProblem(await fetchSnapshot(octokit, 'pulseengine', 'demo'), std())).toMatch(/branch rules \(HTTP 502\)/);
    expect(snapshotProblem(await fetchSnapshot(github().octokit, 'pulseengine', 'demo'), std())).toBeNull();
  });
});

describe('REQ-068: temper never weakens a ruleset', () => {
  const withRepo = (cfg) => std({ repos: { demo: cfg } });
  const enforce = async (cfg, answers = {}) => {
    const { octokit, writes } = github(answers);
    const snap = await fetchSnapshot(octokit, 'pulseengine', 'demo');
    const run = enforceStandards(octokit, 'pulseengine', bp(), snap, withRepo(cfg));
    return { run, writes };
  };

  it('a required_checks list that leaves one out is refused and names it', async () => {
    const { run, writes } = await enforce({ required_checks: ['build', 'test'] });
    await expect(run).rejects.toThrow(/would weaken.*check proofs.*on GitHub/);
    expect(writes).toEqual([]);
  });

  it('configureRepository refuses it before its first write', async () => {
    const saved = getConfig();
    _setConfigForTesting({ ...saved, standards: { ...saved.standards, repos: { demo: { required_checks: ['build', 'test'] } } } });
    try {
      const { octokit, writes } = github();
      const res = await configureRepository(octokit, repoInfo());
      expect(res.error).toMatch(/would weaken.*check proofs/);
      expect(writes).toEqual([]);
    } finally {
      _setConfigForTesting(saved);
    }
  });

  it('a check retired on GitHub stays retired; added back, it stays required', async () => {
    const after = (contexts) => ({ [DETAIL]: () => ruleset(contexts), [RULES]: rulesOf(ruleset(contexts)), [LIST]: [ruleset(contexts)] });
    for (const now of [['build', 'test'], CHECKS]) {
      const { run, writes } = await enforce({}, after(now));
      await run;
      expect(contextsOf(managedWrite(writes))).toEqual(now);
    }
  });

  it('a rename: the new name alone is refused, both together are written', async () => {
    const early = await enforce({ required_checks: ['build', 'test', 'proofs-v2'] });
    await expect(early.run).rejects.toThrow(/would weaken.*check proofs/);
    expect(early.writes).toEqual([]);
    const both = await enforce({ required_checks: [...CHECKS, 'proofs-v2'] });
    await both.run;
    expect(contextsOf(managedWrite(both.writes))).toEqual([...CHECKS, 'proofs-v2']);
  });

  it('a check added after the snapshot is not overwritten', async () => {
    let reads = 0;
    const { run, writes } = await enforce({}, { [DETAIL]: () => ruleset(reads++ === 0 ? CHECKS : [...CHECKS, 'added-later']) });
    await expect(run).rejects.toThrow(/would weaken.*check added-later/);
    expect(managedWrite(writes)).toBeUndefined();
  });

  it('ensureRepositoryRuleset refuses a detail without rules, and lets a tag ruleset through', async () => {
    const a = github({ [DETAIL]: ruleset(CHECKS, { rules: undefined }) });
    await expect(ensureRepositoryRuleset(a.octokit, 'o', 'r', ruleset())).rejects.toThrow(/could not be read completely/);
    expect(a.writes).toEqual([]);
    const tag = { ...ruleset([]), name: 'tags', target: 'tag' };
    const b = github({ [LIST]: [{ id: 7, name: 'tags' }], [DETAIL]: { ...tag, enforcement: 'disabled' } });
    expect((await ensureRepositoryRuleset(b.octokit, 'o', 'r', tag)).action).toBe('updated');
  });

  // Rulesets temper does not manage: only their bypass actors are removed.
  const foreign = (contexts) => ({ ...ruleset(contexts), id: 9, name: 'older', bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }] });
  const withForeign = (live) => {
    let reads = 0;
    return {
      [LIST]: [ruleset(), foreign(['old'])],
      [RULES]: [...rulesOf(ruleset()), ...rulesOf(foreign(['old']))],
      [DETAIL]: (p) => (p.ruleset_id === 9 ? (reads++ === 0 ? foreign(['old']) : live) : ruleset())
    };
  };

  it('removing bypass actors writes back the ruleset as it is now', async () => {
    const { run, writes } = await enforce({}, withForeign(foreign(['old', 'added-later'])));
    await run;
    const put = writes.find((w) => w.p.ruleset_id === 9);
    expect(contextsOf(put)).toEqual(['old', 'added-later']);
    expect(put.p.bypass_actors).toEqual([]);
  });

  it('removing bypass actors stops when the ruleset cannot be read again', async () => {
    const { run, writes } = await enforce({}, withForeign({ ...foreign([]), rules: undefined }));
    await expect(run).rejects.toThrow(/could not be read completely/);
    expect(writes.some((w) => w.p.ruleset_id === 9)).toBe(false);
  });

  // Plan against one state (two plans of three reads each: plan, configure, update), apply against another.
  const planThenApply = async (planned, live, opts = {}) => {
    let reads = 0;
    const { octokit, writes } = github({ ...planned, [DETAIL]: (p) => (++reads <= 6 ? planned[DETAIL](p) : live(p)) });
    const res = await scopedSync(octokit, 'pulseengine', { repos: ['demo'], only: 'branch_ruleset', plannerOpts: { minIntervalMs: 0 }, ...opts });
    return { res, writes };
  };
  const plannedState = { [DETAIL]: () => ruleset() };

  it('a scoped sync applies its plan when nothing changed', async () => {
    const { res, writes } = await planThenApply(plannedState, () => ruleset());
    expect(res.failed).toEqual([]);
    expect(contextsOf(managedWrite(writes))).toEqual(CHECKS);
  });

  it.each([
    ['a check added', () => ruleset([...CHECKS, 'added-later']), /changed since the plan/],
    ['another branch added', () => ruleset(CHECKS, { conditions: { ref_name: { include: ['~DEFAULT_BRANCH', 'refs/heads/release/*'], exclude: [] } } }), /changed since the plan/],
    ['a rule added', () => ruleset(CHECKS, { rules: [...ruleset().rules, { type: 'merge_queue' }] }), /changed since the plan/],
    ['cannot be read again', () => httpError(502), /ruleset 7 of pulseengine\/demo could not be read.*HTTP 502/],
    ['read without rules', () => ruleset(CHECKS, { rules: undefined }), /could not be read completely/]
  ])('a scoped sync stops when the ruleset is not the planned one: %s', async (_name, live, message) => {
    const { res, writes } = await planThenApply(plannedState, live);
    expect(res.failed).toEqual([expect.objectContaining({ repo: 'demo', error: expect.stringMatching(message) })]);
    expect(writes).toEqual([]);
  });

  it('a scoped sync does not switch auto-merge on without the ruleset that goes with it', async () => {
    const none = { [LIST]: [], [RULES]: [] };
    const saved = getConfig();
    _setConfigForTesting({ ...saved, standards: { ...saved.standards, repos: { demo: { required_checks: ['build'] } } } });
    try {
      const { octokit, writes } = github(none, { repo: { allow_auto_merge: false } });
      const res = await scopedSync(octokit, 'pulseengine', { repos: ['demo'], only: 'merge', plannerOpts: { minIntervalMs: 0 } });
      expect(writes.some((w) => w.p.allow_auto_merge === true)).toBe(false);
      expect(res.scoped[0].skipped.some((s) => s.write.body.allow_auto_merge === true)).toBe(true);
      const all = github(none, { repo: { allow_auto_merge: false } });
      await scopedSync(all.octokit, 'pulseengine', { repos: ['demo'], only: 'merge,branch_ruleset', plannerOpts: { minIntervalMs: 0 } });
      expect(all.writes.some((w) => w.p.allow_auto_merge === true)).toBe(true);
    } finally {
      _setConfigForTesting(saved);
    }
  });

  const twoApps = { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true,
    required_status_checks: [{ context: 'build', integration_id: 15368 }, { context: 'build', integration_id: 999 }] } };
  const pr = (over) => ({ type: 'pull_request', parameters: { required_approving_review_count: 0, dismiss_stale_reviews_on_push: false,
    require_code_owner_review: false, require_last_push_approval: false, required_review_thread_resolution: false, ...over } });
  const include = (...refs) => ({ conditions: { ref_name: { include: refs, exclude: [] } } });
  // [what the live ruleset has that the standard does not, the ruleset, the message]
  const STRICTER = [
    ['another branch', ruleset(CHECKS, include('~DEFAULT_BRANCH', 'refs/heads/release/*')), /refs\/heads\/release/],
    ['only another branch', ruleset(CHECKS, include('refs/heads/release/*')), /refs\/heads\/release/],
    ['a check from two apps', ruleset(CHECKS, { rules: [{ type: 'deletion' }, twoApps] }), /build \(app 999\)/],
    ['a merge queue', ruleset(CHECKS, { rules: [...ruleset().rules, { type: 'merge_queue' }] }), /rule merge_queue/],
    ['two approvals', ruleset(CHECKS, { rules: [...ruleset().rules, pr({ required_approving_review_count: 2 })] }), /required_approving_review_count/],
    ['code-owner review', ruleset(CHECKS, { rules: [...ruleset().rules, pr({ require_code_owner_review: true })] }), /require_code_owner_review/]
  ];
  const liveAs = (rs) => ({ [LIST]: [rs], [DETAIL]: rs, [RULES]: rs.conditions.ref_name.include.includes('~DEFAULT_BRANCH') ? rulesOf(rs) : [] });

  it.each(STRICTER)('nothing is written over a ruleset with %s', async (_name, rs, message) => {
    const { octokit, writes } = github(liveAs(rs));
    const res = await configureRepository(octokit, repoInfo());
    expect(res.error).toMatch(/^Nothing changed: the sync would weaken/);
    expect(res.error).toMatch(message);
    expect(writes).toEqual([]);
  });

  it.each([
    ...STRICTER.filter(([name]) => name !== 'only another branch'),
    ['strict switched on', ruleset(), /strict/]
  ])('a change between the snapshot and the update is seen: %s', async (_name, rs, message) => {
    const loose = ruleset();
    loose.rules = loose.rules.map((r) => (r.parameters ? { ...r, parameters: { ...r.parameters, strict_required_status_checks_policy: false } } : r));
    let reads = 0;
    const { run, writes } = await enforce({}, { [RULES]: rulesOf(loose), [LIST]: [loose], [DETAIL]: () => (reads++ === 0 ? loose : rs) });
    await expect(run).rejects.toThrow(message);
    expect(managedWrite(writes)).toBeUndefined();
  });

  it('rule settings temper does not know are written back as they are', async () => {
    const extra = { required_reviewers: [{ minimum_approvals: 1, file_patterns: ['.github/**'] }], allowed_merge_methods: ['squash'] };
    const { run, writes } = await enforce({}, liveAs(ruleset(CHECKS, { rules: [...ruleset().rules, pr(extra)] })));
    await run;
    expect(managedWrite(writes).p.rules.find((r) => r.type === 'pull_request').parameters).toMatchObject(extra);
  });

  it('removing bypass actors stops when the second read shows less than the first', async () => {
    const { run, writes } = await enforce({}, withForeign({ ...foreign([]), rules: [] }));
    await expect(run).rejects.toThrow(/older.*check old|check old.*older|ruleset 9.*check old/);
    expect(writes.some((w) => w.p.ruleset_id === 9)).toBe(false);
  });

  const ADMIN = { actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' };
  const tagSet = (types, over = {}) => ({ id: 20, name: 'tag-v-protection', target: 'tag', enforcement: 'active', source_type: 'Repository',
    conditions: { ref_name: { include: ['refs/tags/v*'], exclude: [] } }, rules: types.map((type) => ({ type })), bypass_actors: [ADMIN], ...over });
  const withTag = (tag) => ({ [LIST]: [ruleset(), tag], [DETAIL]: (p) => (p.ruleset_id === 20 ? tag : ruleset()) });
  const tagWrite = (writes) => writes.find((w) => w.p.ruleset_id === 20);
  const typesOf = (w) => w.p.rules.map((r) => r.type).sort();

  it.each([
    [['deletion', 'non_fast_forward'], ['deletion', 'non_fast_forward', 'update']],
    [['deletion', 'creation'], ['creation', 'deletion', 'update']]
  ])('an older tag ruleset %j is completed, not replaced', async (types, after) => {
    const { run, writes } = await enforce({}, withTag(tagSet(types)));
    await run;
    expect(typesOf(tagWrite(writes))).toEqual(after);
  });

  it('a tag ruleset gets no bypass actor it did not have', async () => {
    const { run, writes } = await enforce({}, withTag(tagSet(['deletion'], { bypass_actors: [] })));
    await run;
    expect(tagWrite(writes).p.bypass_actors).toEqual([]);
    const limited = { ...ADMIN, bypass_mode: 'pull_request' };
    const pull = await enforce({}, withTag(tagSet(['deletion'], { bypass_actors: [limited] })));
    await pull.run;
    expect(tagWrite(pull.writes).p.bypass_actors).toEqual([limited]);
    const unread = await enforce({}, withTag(tagSet(['deletion'], { bypass_actors: undefined })));
    await expect(unread.run).rejects.toThrow(/bypass actors.*could not be read/);
    expect(unread.writes).toEqual([]);
  });

  const BOT = { actor_id: 777, actor_type: 'Integration', bypass_mode: 'always' };
  const KEY = { actor_id: null, actor_type: 'DeployKey', bypass_mode: 'always' };
  const MAINTAIN = { actor_id: 2, actor_type: 'RepositoryRole', bypass_mode: 'always' };
  const withOther = (rs) => ({ [LIST]: [ruleset(), rs], [RULES]: [...rulesOf(ruleset()), ...rulesOf(rs)], [DETAIL]: (p) => (p.ruleset_id === rs.id ? rs : ruleset()) });
  const older = (actors) => ({ ...ruleset(['old']), id: 9, name: 'older', bypass_actors: actors });
  const withOlder = (actors) => ({ [LIST]: [ruleset(), older(actors)], [RULES]: [...rulesOf(ruleset()), ...rulesOf(older(actors))],
    [DETAIL]: (p) => (p.ruleset_id === 9 ? older(actors) : ruleset()) });

  it.each([
    ['an app on a tag ruleset that restricts creation', withTag(tagSet(['deletion', 'creation'], { bypass_actors: [ADMIN, BOT] })), /ruleset 20.*Integration 777/],
    ['an app on a tag ruleset without creation', withTag(tagSet(['deletion'], { bypass_actors: [ADMIN, BOT] })), /ruleset 20.*Integration 777/],
    ['a deploy key', withTag(tagSet(['deletion'], { bypass_actors: [KEY] })), /DeployKey/],
    ['a role on a tag ruleset without creation, which may move a tag', withTag(tagSet(['deletion'], { bypass_actors: [ADMIN, MAINTAIN] })), /RepositoryRole 2/],
    ['a role that may create the tags', withTag(tagSet(['creation'], { bypass_actors: [MAINTAIN] })), /RepositoryRole 2/],
    ['a deploy key on another branch ruleset', withOlder([KEY]), /ruleset 9.*DeployKey/],
    ['an app on another branch ruleset', withOlder([BOT]), /ruleset 9.*Integration 777/],
    ['an app on its own ruleset', { [DETAIL]: ruleset(CHECKS, { bypass_actors: [BOT] }) }, /ruleset 7.*Integration 777/]
  ])('REQ-080: a sync that would stop releases is refused, and the plan says so: %s', async (_name, answers, who) => {
    const { octokit, writes } = github(answers);
    const res = await configureRepository(octokit, repoInfo());
    expect(res.error).toMatch(/^Nothing changed: this would stop releases/);
    expect(res.error).toMatch(who);
    expect(writes).toEqual([]);
    const plan = await planOrg(octokit, 'pulseengine', { minIntervalMs: 0 });
    expect(renderPlan(plan.results)).toMatch(/## demo.*this would stop releases/);
    expect(plan.results[0].writes).toEqual([]);
  });

  it('REQ-080: no new tag ruleset where an app bypasses the present one', async () => {
    const own = { ...tagSet(['deletion'], { bypass_actors: [BOT] }), name: 'their-tags' };
    const { run, writes } = await enforce({}, withTag(own));
    await expect(run).rejects.toThrow(/this would stop releases.*ruleset 20.*Integration 777/);
    expect(writes).toEqual([]);
    const free = await enforce({}, withTag({ ...own, bypass_actors: [] }));
    await free.run;
    expect(free.writes.some((w) => w.route.startsWith('POST') && w.p.target === 'tag')).toBe(true);
  });

  const theirs = (over = {}) => ({ ...tagSet(['deletion'], { bypass_actors: [BOT] }), id: 21, name: 'their-tags', ...over });
  const twoTags = (own, other) => ({ [LIST]: [ruleset(), own, other],
    [DETAIL]: (p) => ({ 20: own, 21: other })[p.ruleset_id] || ruleset() });
  const orgRules = (over = {}) => ({ ...ruleset(['old']), id: 9, name: 'org-rules', source_type: 'Organization', bypass_actors: [BOT], ...over });
  const classic = (over) => ({ [PROTECTION]: { enforce_admins: { enabled: true }, ...over } });

  it.each([
    ['its tag ruleset is switched on', twoTags(tagSet(['deletion', 'update'], { enforcement: 'disabled' }), theirs()), /ruleset 21.*Integration 777/],
    ['its tag ruleset gets a rule', twoTags(tagSet(['deletion']), theirs()), /ruleset 21.*Integration 777/],
    ['the other tag ruleset covers one of the tags', twoTags(tagSet(['deletion']), theirs({ conditions: { ref_name: { include: ['refs/tags/v1'], exclude: [] } } })), /ruleset 21/],
    ['the other tag ruleset covers all tags', twoTags(tagSet(['deletion']), theirs({ conditions: { ref_name: { include: ['~ALL'], exclude: [] } } })), /ruleset 21/],
    ['an organization ruleset lets an app bypass', withOther(orgRules()), /ruleset 9.*Integration 777/],
    ['classic protection lets an app skip the pull request', classic({ required_pull_request_reviews: { bypass_pull_request_allowances: { apps: [{ id: 777, slug: 'bot' }] } } }), /classic protection.*Integration 777/],
    ['classic protection names an app that may push', classic({ restrictions: { apps: [{ id: 777, slug: 'bot' }] } }), /classic protection.*Integration 777/]
  ])('REQ-080: a sync that would newly bind an app is refused: %s', async (_name, answers, who) => {
    const { octokit, writes } = github(answers);
    const res = await configureRepository(octokit, repoInfo());
    expect(res.error).toMatch(/^Nothing changed: this would stop releases/);
    expect(res.error).toMatch(who);
    expect(writes).toEqual([]);
  });

  it.each([
    ['another tag ruleset', twoTags(tagSet(['deletion']), theirs({ bypass_actors: undefined })), /bypass actors of ruleset 21.*could not be read/],
    ['an organization ruleset', withOther(orgRules({ bypass_actors: undefined })), /bypass actors of ruleset 9.*could not be read/],
    ['an organization tag ruleset that may not be read', { [LIST]: [ruleset(), { id: 21, name: 'org-tags', target: 'tag', enforcement: 'active', source_type: 'Organization' }],
      [DETAIL]: (p) => { if (p.ruleset_id === 21) throw httpError(404); return ruleset(); } }, /bypass actors of ruleset 21.*could not be read/]
  ])('REQ-080: nothing is written where the bypass actors are unread: %s', async (_name, answers, why) => {
    const { run, writes } = await enforce({}, answers);
    await expect(run).rejects.toThrow(why);
    expect(writes).toEqual([]);
  });

  it.each([
    ['an app on a ruleset for other tags', theirs({ conditions: { ref_name: { include: ['refs/tags/nightly*'], exclude: [] } } })],
    ['the admin role the standard allows', theirs({ rules: [{ type: 'creation' }], bypass_actors: [ADMIN] })],
    ['an app on a ruleset that is switched off', theirs({ enforcement: 'disabled' })]
  ])('REQ-080: the tag ruleset is written: %s', async (_name, other) => {
    const { run, writes } = await enforce({}, { [LIST]: [ruleset(), other], [DETAIL]: (p) => (p.ruleset_id === 21 ? other : ruleset()) });
    await run;
    expect(writes.some((w) => w.route.startsWith('POST') && w.p.target === 'tag')).toBe(true);
  });

  it('REQ-080: an organization ruleset does not matter once the managed one needs no update', async () => {
    const first = await enforce({});
    await first.run;
    const { route: _r, p: { owner: _o, repo: _n, ruleset_id: id, ...written } } = managedWrite(first.writes); // eslint-disable-line no-unused-vars
    const live = { ...written, id, source_type: 'Repository' };
    const org = orgRules({ rules: [{ type: 'deletion' }] });
    const { run, writes } = await enforce({}, { [LIST]: [live, org], [RULES]: [...rulesOf(live), ...rulesOf(org)], [DETAIL]: (p) => (p.ruleset_id === 9 ? org : live) });
    await run;
    expect(managedWrite(writes)).toBeUndefined();
  });

  it('REQ-080: a bypass on tags does not keep the branch rules back, nor the other way round', async () => {
    const tags = tagSet(['deletion', 'update'], { conditions: { ref_name: { include: ['~ALL'], exclude: [] } } });
    const more = theirs({ conditions: tags.conditions });
    const branch = await enforce({}, twoTags(tags, more));
    await branch.run;
    expect(managedWrite(branch.writes)).toBeDefined();

    const { route: _r, p: { owner: _o, repo: _n, ruleset_id: id, ...written } } = managedWrite(branch.writes); // eslint-disable-line no-unused-vars
    const live = { ...written, id, source_type: 'Repository' };
    const tag = await enforce({}, { ...liveAs(live), ...classic({ required_signatures: { enabled: true }, restrictions: { apps: [{ id: 777 }] } }) });
    await tag.run;
    expect(tag.writes.map((w) => w.p.target)).toEqual(['tag']);
  });

  // The plan sees `before`, everything after it sees `after`.
  const changedAfterPlan = async (before, after, opts = {}) => {
    let planned = false;
    const now = (route) => (p) => { const a = (planned ? after : before)[route]; return typeof a === 'function' ? a(p) : a; };
    const { octokit, writes } = github({ [LIST]: now(LIST), [DETAIL]: now(DETAIL) }, { repos: ['demo', 'next'] });
    const planner = async (...a) => { const plan = await planOrg(...a); planned = true; return plan; };
    const res = await scopedSync(octokit, 'pulseengine', { repos: ['demo'], only: 'tag_rulesets', planner, plannerOpts: { minIntervalMs: 0 }, ...opts });
    return { res, writes };
  };
  const own = tagSet(['deletion']);
  const alone = { [LIST]: [ruleset(), own], [DETAIL]: (p) => (p.ruleset_id === 20 ? own : ruleset()) };
  const none = { [LIST]: [ruleset()], [DETAIL]: ruleset() };

  it.each([
    ['creates', none, { [LIST]: [ruleset(), theirs()], [DETAIL]: (p) => (p.ruleset_id === 21 ? theirs() : ruleset()) }],
    ['updates', alone, twoTags(own, theirs())]
  ])('REQ-080: a scoped sync plans again before it %s a ruleset', async (_verb, before, after) => {
    const { res, writes } = await changedAfterPlan(before, after);
    expect(res.failed[0].error).toMatch(/this would stop releases/);
    expect(writes).toEqual([]);
  });

  it('REQ-080: a scoped sync stops when the second plan writes something else', async () => {
    // Created meanwhile: the planned POST would make a second one.
    const { res, writes } = await changedAfterPlan(none, alone);
    expect(res.failed[0].error).toMatch(/the repository changed since the plan; plan again/);
    expect(writes).toEqual([]);
  });

  it('REQ-080: a scoped sync goes on when the second plan differs in nothing it writes', async () => {
    const touched = { ...ruleset(), updated_at: 'later' };
    const { res, writes } = await changedAfterPlan(none, { [LIST]: [touched], [DETAIL]: touched }, { only: 'branch_ruleset,tag_rulesets' });
    expect(res.failed).toEqual([]);
    expect(writes.map((w) => w.p.target).sort()).toEqual(['branch', 'tag']);
  });

  it('REQ-080: a second plan that fails is listed, and the next repository is still synced', async () => {
    let calls = 0;
    const planner = async (...a) => { if (++calls === 2) throw httpError(502); return planOrg(...a); };
    const { octokit, writes } = github({}, { repos: ['demo', 'next'] });
    const res = await scopedSync(octokit, 'pulseengine', { repos: ['demo', 'next'], only: 'tag_rulesets', planner, plannerOpts: { minIntervalMs: 0 } });
    expect(res.failed).toEqual([expect.objectContaining({ repo: 'demo', kind: 'plan', error: 'HTTP 502' })]);
    expect(writes.map((w) => w.p.repo)).toEqual(['next']);
  });

  it.each([
    ['an app on a branch whose name only starts like the default branch', withOther(orgRules({ rules: [{ type: 'deletion' }], conditions: { ref_name: { include: ['refs/heads/main-docs'], exclude: [] } } }))],
    ['an app that may push where classic protection already asks for a pull request', classic({ required_pull_request_reviews: { required_approving_review_count: 0 }, restrictions: { apps: [{ id: 777 }] } })]
  ])('REQ-080: the managed ruleset is written: %s', async (_name, answers) => {
    const more = 'refs/heads/main-docs' === answers[LIST]?.[1].conditions.ref_name.include[0] ? { [RULES]: rulesOf(ruleset()) } : {};
    const { run, writes } = await enforce({}, { ...answers, ...more });
    await run;
    expect(managedWrite(writes)).toBeDefined();
  });

  it.each([
    ['switched off', { enforcement: 'disabled' }],
    ['on no branch', { conditions: { ref_name: { include: [], exclude: [] } } }],
    ['excluding the default branch', { conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: ['refs/heads/main'] } } }]
  ])('REQ-080: a complete managed ruleset that is %s is not brought in force over an app', async (_name, over) => {
    const first = await enforce({});
    await first.run;
    const { route: _r, p: { owner: _o, repo: _n, ruleset_id: id, ...written } } = managedWrite(first.writes); // eslint-disable-line no-unused-vars
    const live = { ...written, id, source_type: 'Repository', ...over };
    const org = orgRules({ rules: [{ type: 'deletion' }] });
    const { run, writes } = await enforce({}, { [LIST]: [live, org], [RULES]: rulesOf(org), [DETAIL]: (p) => (p.ruleset_id === 9 ? org : live) });
    await expect(run).rejects.toThrow(/this would stop releases: ruleset 9.*Integration 777/);
    expect(writes).toEqual([]);
  });

  it.each(['~DEFAULT_BRANCH', 'refs/heads/main'])('REQ-080: a new check is written where the managed ruleset already binds the app on %s', async (ref) => {
    const first = await enforce({});
    await first.run;
    const { route: _r, p: { owner: _o, repo: _n, ruleset_id: id, ...written } } = managedWrite(first.writes); // eslint-disable-line no-unused-vars
    const live = { ...written, id, source_type: 'Repository', conditions: { ref_name: { include: [ref], exclude: [] } } };
    const org = orgRules({ rules: [{ type: 'deletion' }] });
    const { run, writes } = await enforce({ required_checks: [...CHECKS, 'new'] }, { [LIST]: [live, org], [RULES]: [...rulesOf(live), ...rulesOf(org)], [DETAIL]: (p) => (p.ruleset_id === 9 ? org : live) });
    await run;
    expect(contextsOf(managedWrite(writes))).toContain('new');
  });

  // The managed ruleset as a first sync writes it, live, with `over`.
  const synced = async (over = {}) => {
    const first = await enforce({});
    await first.run;
    const { route: _r, p: { owner: _o, repo: _n, ruleset_id: id, ...written } } = managedWrite(first.writes); // eslint-disable-line no-unused-vars
    return { ...written, id, source_type: 'Repository', ...over };
  };
  const besideOrg = (live, org) => ({ [LIST]: [live, org], [RULES]: [...rulesOf(live), ...rulesOf(org)], [DETAIL]: (p) => (p.ruleset_id === 9 ? org : live) });
  const excluding = (...exclude) => ({ conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude } } });

  it('REQ-080: leaving out a branch that is not the default one binds nobody new', async () => {
    const org = orgRules({ rules: [{ type: 'deletion' }] });
    const { run, writes } = await enforce({}, besideOrg(await synced(excluding('refs/heads/gh-pages', 'refs/heads/release/*')), org));
    await run;
    expect(managedWrite(writes).p.conditions.ref_name.exclude).toEqual([]);
  });

  it.each(['refs/heads/main', '~DEFAULT_BRANCH', '~ALL', 'refs/heads/*', 'refs/heads/m*', 'refs/heads/[lm]ain', 'refs/heads/{main,x}', 'main'])(
    'REQ-080: leaving out the default branch as %s does', async (ref) => {
      const org = orgRules({ rules: [{ type: 'deletion' }] });
      const live = await synced(excluding('refs/heads/gh-pages', ref));
      const { run, writes } = await enforce({}, { ...besideOrg(live, org), [RULES]: rulesOf(org) });
      await expect(run).rejects.toThrow(/this would stop releases: ruleset 9.*Integration 777/);
      expect(writes).toEqual([]);
    });

  // tag_include for the demo repo: v* and rel-v*, as relay has two.
  const TWO = ['refs/tags/v*', 'refs/tags/rel-v*'];
  const twoPatterns = async (answers) => {
    const { octokit, writes } = github(answers);
    const snap = await fetchSnapshot(octokit, 'pulseengine', 'demo');
    return { run: enforceStandards(octokit, 'pulseengine', bp(), snap, std({ repos: { demo: { tag_include: TWO } } })), writes };
  };
  const on = (...inc) => ({ conditions: { ref_name: { include: inc, exclude: [] } } });
  const meets = tagSet(['deletion', 'update']);

  it.each([
    ['no other ruleset has a bypass', theirs({ bypass_actors: [] })],
    ['an app bypasses rules on other tags', theirs(on('refs/tags/nightly*'))]
  ])('REQ-080: a second tag pattern is added where %s', async (_name, other) => {
    const { run, writes } = await twoPatterns(twoTags(meets, other));
    await run;
    expect(tagWrite(writes).p.conditions.ref_name.include).toEqual(TWO);
  });

  it('a branch ruleset with the name of the tag ruleset is not turned into one', async () => {
    const { run, writes } = await twoPatterns(twoTags({ ...tagSet(['deletion']), target: 'branch' }, theirs({ bypass_actors: [] })));
    await expect(run).rejects.toThrow(/would weaken ruleset 20.*target branch/);
    expect(writes).toEqual([]);
  });

  it.each([
    // Refused on purpose: nothing binds the app on the second pattern today.
    ['an app bypasses rules on the first one', meets, theirs(on('refs/tags/v*'))],
    ['an app bypasses rules on a pattern without refs/', meets, theirs(on('rel-v*'))],
    ['an app bypasses rules on the second pattern', meets, theirs(on('refs/tags/rel-v*'))],
    ['an app bypasses rules on all tags', meets, theirs(on('~ALL'))],
    ['a kind of rule comes with it', tagSet(['deletion']), theirs(on('refs/tags/v*'))],
    ['its ruleset leaves out some of the first tags', { ...meets, conditions: { ref_name: { include: ['refs/tags/v*'], exclude: ['refs/tags/v0*'] } } }, theirs(on('refs/tags/v*'))],
    ['the admin role bypasses rules on the second pattern, and its ruleset does not list that role', { ...meets, bypass_actors: [] }, theirs({ ...on('refs/tags/rel-v*'), bypass_actors: [ADMIN] })]
  ])('REQ-080: a second tag pattern is refused where %s', async (_name, own, other) => {
    const { run, writes } = await twoPatterns(twoTags(own, other));
    await expect(run).rejects.toThrow(/this would stop releases: ruleset 21/);
    expect(writes).toEqual([]);
  });

  // Refused on purpose, although no bypass is lost.
  it('REQ-080: refused: an app bypasses rules on every branch but the default one', async () => {
    // Nothing binds the app on the default branch today; the new rules would.
    const org = orgRules({ conditions: { ref_name: { include: ['~ALL'], exclude: ['~DEFAULT_BRANCH'] } } });
    const { run, writes } = await enforce({}, { ...besideOrg(ruleset(), org), [RULES]: rulesOf(ruleset()) });
    await expect(run).rejects.toThrow(/this would stop releases: ruleset 9.*Integration 777/);
    expect(writes).toEqual([]);
  });

  it.each(['~DEFAULT_BRANCH', '~ALL'])('REQ-080: refused: the missing rule stands in a third ruleset on %s; written once a person adds it', async (ref) => {
    const org = orgRules({ rules: [{ type: 'deletion' }] });
    const third = { ...ruleset([]), id: 11, name: 'signed', rules: [{ type: 'required_signatures' }], conditions: { ref_name: { include: [ref], exclude: [] } } };
    const complete = await synced();
    const lacking = { ...complete, rules: complete.rules.filter((r) => r.type !== 'required_signatures') };
    const all = (own) => ({ [LIST]: [own, org, third], [RULES]: [own, org, third].flatMap(rulesOf), [DETAIL]: (p) => ({ 9: org, 11: third })[p.ruleset_id] || own });
    const { run, writes } = await enforce({}, all(lacking));
    await expect(run).rejects.toThrow(/ruleset 9.*Integration 777.*because ruleset 11 already enforces required_signatures there, add that by hand to ruleset 7\)/);
    expect(writes).toEqual([]);
    const after = await enforce({ required_checks: [...CHECKS, 'new'] }, all(complete));
    await after.run;
    expect(contextsOf(managedWrite(after.writes))).toContain('new');
  });

  it.each([
    ['is switched off', { enforcement: 'evaluate' }],
    ['excludes the default branch', { conditions: { ref_name: { include: ['~ALL'], exclude: ['refs/heads/main'] } } }],
    ['is for other branches', { conditions: { ref_name: { include: ['refs/heads/release'], exclude: [] } } }],
    ['is for tags', { target: 'tag' }],
    ['lets an app bypass it too', { bypass_actors: [BOT] }],
    ['has unread bypass actors', { bypass_actors: undefined }],
    ['has other rules', { rules: [{ type: 'deletion' }] }],
    ['has one of two missing rules', {}, ['required_signatures', 'non_fast_forward']],
    ['covers the rule, but the managed ruleset excludes the default branch', {}, ['required_signatures'], excluding('~DEFAULT_BRANCH')]
  ])('REQ-080: no rule is suggested by hand where the third ruleset %s', async (_name, over, lacks = ['required_signatures'], own = {}) => {
    const org = orgRules({ rules: [{ type: 'deletion' }] });
    const third = { ...ruleset([]), id: 11, name: 'signed', rules: [{ type: 'required_signatures' }], ...over };
    const complete = await synced(own);
    const lacking = { ...complete, rules: complete.rules.filter((r) => !lacks.includes(r.type)) };
    const listed = [lacking, org, third];
    const { run, writes } = await enforce({}, { [LIST]: listed, [RULES]: [lacking, org].flatMap(rulesOf), [DETAIL]: (p) => listed.find((r) => r.id === p.ruleset_id) });
    const err = await run.then(() => null, (e) => e);
    expect(err.message).toMatch(/this would stop releases: ruleset (9|11)/);
    expect(err.message).not.toMatch(/by hand/);
    expect(writes).toEqual([]);
  });

  // `live` is what each read sees; it becomes `later` once the snapshot is taken.
  const changedAfterSnapshot = async (first, later, others) => {
    let now = first;
    const answers = {
      [LIST]: () => [now, ...others].filter(Boolean),
      [RULES]: () => [now, ...others].filter((r) => r && r.enforcement === 'active' && r.target === 'branch').flatMap(rulesOf),
      [DETAIL]: (p) => [now, ...others].find((r) => r?.id === p.ruleset_id)
    };
    const { octokit, writes } = github(answers);
    const snap = await fetchSnapshot(octokit, 'pulseengine', 'demo');
    now = later;
    return { run: enforceStandards(octokit, 'pulseengine', bp(), snap, std()), writes };
  };

  it.each([
    ['switched off', (c) => ({ ...c, enforcement: 'disabled' })],
    ['one rule short', (c) => ({ ...c, rules: c.rules.filter((r) => r.type !== 'required_signatures') })],
    ['gone', () => null]
  ])('REQ-080: refused: the managed ruleset is %s when it is about to be written', async (_name, change) => {
    const complete = await synced();
    const org = orgRules({ rules: [{ type: 'deletion' }] });
    const { run, writes } = await changedAfterSnapshot(complete, change(complete), [org]);
    await expect(run).rejects.toThrow(/this would stop releases: ruleset 9.*Integration 777/);
    expect(managedWrite(writes)).toBeUndefined();
    const free = await changedAfterSnapshot(complete, change(complete), [{ ...org, bypass_actors: [] }]);
    await free.run;
    expect(managedWrite(free.writes)).toBeDefined();
  });

  it('REQ-080: refused: a sync would copy a check that an app bypasses in another ruleset', async () => {
    const complete = await synced();
    const org = orgRules({ rules: [checksRule(['slow'])] });
    const { run, writes } = await enforce({}, besideOrg(complete, org));
    await expect(run).rejects.toThrow(/this would stop releases: ruleset 9.*Integration 777/);
    expect(writes).toEqual([]);
    const elsewhere = orgRules({ rules: [checksRule(['slow'])], ...on('refs/heads/release') });
    const other = await enforce({ required_checks: [...CHECKS, 'slow'] }, { ...besideOrg(complete, elsewhere), [RULES]: rulesOf(complete) });
    await other.run;
    expect(contextsOf(managedWrite(other.writes))).toContain('slow');
    const has = await enforce({ required_checks: [...CHECKS, 'slow', 'new'] }, besideOrg(await synced({ rules: complete.rules.map((r) => (r.type === 'required_status_checks' ? checksRule([...CHECKS, 'slow']) : r)) }), org));
    await has.run;
    expect(contextsOf(managedWrite(has.writes))).toEqual(expect.arrayContaining(['slow', 'new']));
  });

  // Advice that a person follows must lead to a sync that goes through.
  it.each([
    ['a check that the app bypasses would then be copied', 'required_signatures', orgRules({ rules: [checksRule(['slow'])] }), [{ type: 'required_signatures' }]],
    ['the ruleset with the app belongs to the repository', 'required_signatures', orgRules({ rules: [{ type: 'deletion' }], source_type: 'Repository' }), [{ type: 'required_signatures' }]],
    ['the missing rule has settings of its own: reviews', 'pull_request', orgRules({ rules: [{ type: 'deletion' }] }), [{ type: 'pull_request', parameters: { required_approving_review_count: 2 } }]],
    ['the missing rule has settings of its own: checks', 'required_status_checks', orgRules({ rules: [checksRule(['slow'])] }), [checksRule(['old'])]]
  ])('REQ-080: no rule is suggested by hand where %s', async (_name, lacks, org, rules) => {
    const third = { ...ruleset([]), id: 11, name: 'third', rules };
    const complete = await synced();
    const own = { ...complete, rules: complete.rules.filter((r) => r.type !== lacks) };
    const listed = [own, org, third];
    const { run, writes } = await enforce({}, { [LIST]: listed, [RULES]: listed.flatMap(rulesOf), [DETAIL]: (p) => listed.find((r) => r.id === p.ruleset_id) });
    const err = await run.then(() => null, (e) => e);
    expect(err.message).toMatch(/this would stop releases: ruleset 9/);
    expect(err.message).not.toMatch(/by hand/);
    expect(writes).toEqual([]);
  });

  it.each([
    ['nothing else stands in the way (control)', [], true],
    ['an app bypasses the tag rules a sync would complete', [tagSet(['deletion']), theirs()], false],
    ['the tag ruleset covers further tags', [tagSet(['deletion'], { conditions: { ref_name: { include: ['refs/tags/v*', 'refs/tags/x*'], exclude: [] } } })], false],
    ['the bypass actors of a further ruleset are unread', [{ ...ruleset([]), id: 12, name: 'mine', rules: [{ type: 'deletion' }], bypass_actors: undefined }], false]
  ])('REQ-080: a rule is suggested by hand only where the next sync goes through: %s', async (_name, more, suggested) => {
    const org = orgRules({ rules: [{ type: 'deletion' }] });
    const third = { ...ruleset([]), id: 11, name: 'third', rules: [{ type: 'required_signatures' }] };
    const complete = await synced();
    const own = { ...complete, rules: complete.rules.filter((r) => r.type !== 'required_signatures') };
    const listed = [own, org, third, ...more];
    const world = (all) => ({ [LIST]: all, [RULES]: all.filter((r) => r.target === 'branch').flatMap(rulesOf), [DETAIL]: (p) => all.find((r) => r.id === p.ruleset_id) });
    const { run, writes } = await enforce({}, world(listed));
    const err = await run.then(() => null, (e) => e);
    expect(err.message).toMatch(/this would stop releases: ruleset 9/);
    expect(/by hand/.test(err.message)).toBe(suggested);
    expect(writes).toEqual([]);
    const after = await enforce({}, world([complete, org, third, ...more]));
    expect(await after.run.then(() => true, () => false)).toBe(suggested);
  });

  it('REQ-080: no rule is suggested for the tags where a branch ruleset still stops the sync', async () => {
    const third = { ...theirs({ bypass_actors: [], rules: [{ type: 'update' }] }), id: 22, name: 'third' };
    const world = (own, branch) => ({ [LIST]: [branch, own, theirs(), third], [RULES]: rulesOf(branch),
      [DETAIL]: (p) => [own, theirs(), third].find((r) => r.id === p.ruleset_id) || branch });
    const text = async (branch) => (await enforce({}, world(tagSet(['deletion']), branch))).run.then(() => '', (e) => e.message);
    expect(await text(ruleset())).toMatch(/ruleset 21.*ruleset 22 already enforces update there, add that by hand to ruleset 20/);
    const complete = await synced();
    const beside = { ...older([BOT]), rules: [{ type: 'deletion' }] };
    const all = [complete, beside, tagSet(['deletion']), theirs(), third];
    const both = await enforce({}, { [LIST]: all, [RULES]: [complete, beside].flatMap(rulesOf), [DETAIL]: (p) => all.find((r) => r.id === p.ruleset_id) });
    const err = await both.run.then(() => null, (e) => e);
    expect(err.message).toMatch(/this would stop releases: ruleset 21/);
    expect(err.message).not.toMatch(/by hand/);
  });

  it('REQ-080: a check alone is written where classic protection names an app that may push', async () => {
    const { run, writes } = await enforce({ required_checks: [...CHECKS, 'new'] }, { ...liveAs(await synced()), ...classic({ required_signatures: { enabled: true }, restrictions: { apps: [{ id: 777 }] } }) });
    await run;
    expect(contextsOf(managedWrite(writes))).toContain('new');
  });

  it('REQ-080: unread bypass actors stop a sync that needs nothing but a new check, or nothing but their removal', async () => {
    const check = await enforce({ required_checks: [...CHECKS, 'new'] }, liveAs(await synced({ bypass_actors: undefined })));
    await expect(check.run).rejects.toThrow(/bypass actors of ruleset 7.*could not be read/);
    expect(check.writes).toEqual([]);
    const other = older(undefined);
    const removal = await enforce({}, besideOrg(await synced({ rules: (await synced()).rules.map((r) => (r.type === 'required_status_checks' ? checksRule([...CHECKS, 'old']) : r)) }), other));
    await expect(removal.run).rejects.toThrow(/bypass actors of ruleset 9.*could not be read/);
    expect(removal.writes).toEqual([]);
  });

  it('REQ-080: an app on another ruleset is found before the first write, also where the managed one is complete', async () => {
    const complete = await synced({ rules: (await synced()).rules.map((r) => (r.type === 'required_status_checks' ? checksRule([...CHECKS, 'old']) : r)) });
    const { octokit, writes } = github(besideOrg(complete, older([BOT])));
    const res = await configureRepository(octokit, repoInfo());
    expect(res.error).toMatch(/^Nothing changed: this would stop releases: ruleset 9.*Integration 777/);
    expect(writes).toEqual([]);
  });

  it('REQ-080: a deploy key the standard allows is recognised without an id', async () => {
    const tp = { ...std().tag_protection, bypass_actors: [{ actor_type: 'DeployKey', bypass_mode: 'always' }] };
    const { octokit, writes } = github(withTag(tagSet(['deletion'], { bypass_actors: [KEY] })));
    const snap = await fetchSnapshot(octokit, 'pulseengine', 'demo');
    await enforceStandards(octokit, 'pulseengine', bp(), snap, std({ tag_protection: tp }));
    expect(tagWrite(writes).p.bypass_actors).toEqual([KEY]);
  });

  it('REQ-080: a role is still removed where no release depends on it', async () => {
    // Creating branches is not creating tags.
    const creating = { ...older([MAINTAIN]), rules: [...older([]).rules, { type: 'creation' }] };
    const branches = await enforce({}, { ...withOlder([]), [RULES]: [...rulesOf(ruleset()), ...rulesOf(creating)],
      [DETAIL]: (p) => (p.ruleset_id === 9 ? creating : ruleset()) });
    await branches.run;
    expect(branches.writes.find((w) => w.p.ruleset_id === 9).p.bypass_actors).toEqual([]);
    const branch = await enforce({}, withOlder([ADMIN]));
    await branch.run;
    expect(branch.writes.find((w) => w.p.ruleset_id === 9).p.bypass_actors).toEqual([]);
  });

  it('REQ-080: an app added between the snapshot and the update is not removed', async () => {
    const { run, writes } = await enforce({}, withForeign(older([BOT])));
    await expect(run).rejects.toThrow(/this would stop releases/);
    expect(writes.some((w) => w.p.ruleset_id === 9)).toBe(false);
  });

  it('REQ-080: bypass actors that cannot be read are not removed; an unchanged ruleset needs none', async () => {
    const changed = await enforce({}, { [DETAIL]: ruleset(CHECKS, { bypass_actors: undefined }) });
    await expect(changed.run).rejects.toThrow(/bypass actors.*could not be read/);
    expect(changed.writes).toEqual([]);
    const other = await enforce({}, withOlder(undefined));
    await expect(other.run).rejects.toThrow(/bypass actors.*could not be read/);
    expect(other.writes).toEqual([]);
    const first = await enforce({});
    await first.run;
    const { route: _r, p: { owner: _o, repo: _n, ruleset_id: id, ...written } } = managedWrite(first.writes); // eslint-disable-line no-unused-vars
    const same = await enforce({}, liveAs({ ...written, id, source_type: 'Repository', bypass_actors: undefined }));
    await same.run;
    expect(managedWrite(same.writes)).toBeUndefined();
  });

  it('a tag ruleset for further tags is refused before the first write', async () => {
    const { octokit, writes } = github(withTag(tagSet(['deletion'], { conditions: { ref_name: { include: ['refs/tags/v*', 'refs/tags/x*'], exclude: [] } } })));
    expect((await configureRepository(octokit, repoInfo())).error).toMatch(/^Nothing changed: .*refs\/tags\/x/);
    expect(writes).toEqual([]);
  });

  it('a ruleset on the default branch by name follows the default branch', async () => {
    const { run, writes } = await enforce({}, { ...liveAs(ruleset(CHECKS, include('refs/heads/main'))), [RULES]: rulesOf(ruleset()) });
    await run;
    expect(managedWrite(writes).p.conditions.ref_name.include).toEqual(['~DEFAULT_BRANCH']);
  });

  it('a check keeps the app its ruleset binds it to, whatever classic protection says', async () => {
    const { run, writes } = await enforce({}, { [PROTECTION]: { enforce_admins: { enabled: true }, required_signatures: { enabled: true },
      required_status_checks: { strict: true, contexts: ['build'], checks: [{ context: 'build', app_id: 111 }] } } });
    await run;
    expect(managedWrite(writes).p.rules.find((r) => r.type === 'required_status_checks').parameters.required_status_checks)
      .toContainEqual({ context: 'build', integration_id: 15368 });
  });

  it('an organization ruleset of the same name is never the one written', async () => {
    const org = { ...ruleset(), id: 30, source_type: 'Organization' };
    const { run, writes } = await enforce({}, { [LIST]: [org], [DETAIL]: org, [RULES]: rulesOf(org) });
    await run;
    expect(managedWrite(writes).route).toBe('POST /repos/{owner}/{repo}/rulesets');
  });

  it('changes temper makes on purpose still go through', async () => {
    // binding the checks it names itself to its app
    const unbound = ruleset();
    unbound.rules = unbound.rules.map((r) => (r.parameters ? { ...r, parameters: { ...r.parameters, required_status_checks: CHECKS.map((context) => ({ context, integration_id: 999 })) } } : r));
    const bind = await enforce({ required_checks: CHECKS }, liveAs(unbound));
    await bind.run;
    expect(managedWrite(bind.writes).p.rules.find((r) => r.type === 'required_status_checks').parameters.required_status_checks[0].integration_id).toBe(15368);
    // strict off where a merge queue brings the branch up to date
    const { octokit, writes } = github({ [LIST]: [ruleset(), { ...ruleset([]), id: 8, name: 'queue' }],
      [DETAIL]: (p) => (p.ruleset_id === 8 ? { ...ruleset([]), id: 8, name: 'queue', rules: [{ type: 'merge_queue' }] } : ruleset()),
      [RULES]: [...rulesOf(ruleset()), { type: 'merge_queue', ruleset_id: 8 }] });
    expect((await configureRepository(octokit, repoInfo())).success).toBe(true);
    expect(managedWrite(writes).p.rules.find((r) => r.type === 'required_status_checks').parameters.strict_required_status_checks_policy).toBe(false);
  });

  it.each(['disabled', 'evaluate'])('its own ruleset set to %s comes back with its checks', async (enforcement) => {
    const { run, writes } = await enforce({}, { [LIST]: [ruleset(CHECKS, { enforcement })], [DETAIL]: ruleset(CHECKS, { enforcement }), [RULES]: [] });
    await run;
    expect(managedWrite(writes).p.enforcement).toBe('active');
    expect(managedWrite(writes).p.rules.find((r) => r.type === 'required_status_checks').parameters.required_status_checks)
      .toEqual(CHECKS.map((context) => ({ context, integration_id: 15368 })));
  });

  it('an organization ruleset whose detail is not readable stops a sync only where new rules or its checks would come on', async () => {
    const org = { id: 9, name: 'org-wide', target: 'branch', enforcement: 'active', source_type: 'Organization' };
    const beside = (own) => ({ [LIST]: [own, org], [RULES]: [...rulesOf(own), { ...checksRule(['org-check']), ruleset_id: 9 }],
      [DETAIL]: (p) => (p.ruleset_id === 9 ? httpError(404, 'Not Found') : own) });
    const refused = await enforce({}, beside(ruleset()));
    await expect(refused.run).rejects.toThrow(/bypass actors of ruleset 9.*could not be read/);
    expect(refused.writes).toEqual([]);
    const first = await enforce({});
    await first.run;
    const { route: _r, p: { owner: _o, repo: _n, ruleset_id: id, ...written } } = managedWrite(first.writes); // eslint-disable-line no-unused-vars
    const live = { ...written, id, source_type: 'Repository' };
    // Who bypasses org-check is not known, so it is not copied.
    const copied = await enforce({}, beside(live));
    await expect(copied.run).rejects.toThrow(/bypass actors of ruleset 9.*could not be read/);
    expect(copied.writes).toEqual([]);
    const has = { ...live, rules: live.rules.map((r) => (r.type === 'required_status_checks' ? checksRule([...CHECKS, 'org-check']) : r)) };
    const { run, writes } = await enforce({ required_checks: [...CHECKS, 'org-check', 'new'] }, beside(has));
    await run;
    expect(contextsOf(managedWrite(writes))).toEqual(expect.arrayContaining(['org-check', 'new']));
  });

  it('auto-apply keeps hostname-scan where the repo has its own list', async () => {
    const live = ruleset(['build', 'hostname-scan']);
    const { octokit, writes } = github(liveAs(live));
    const base = getConfig();
    const config = { ...base, standards: { ...base.standards, repos: { demo: { required_checks: ['build'] } } }, report: { auto_apply: { enabled: true, repos: ['demo'] } } };
    expect((await autoApply(octokit, 'pulseengine', ['demo'], config))[0].action).toBe('applied');
    expect(contextsOf(managedWrite(writes))).toEqual(['build', 'hostname-scan']);
  });

  it('classic protection is not replaced after a 404 that does not say the branch is unprotected', async () => {
    const lost = github({ [PROTECTION]: httpError(404, 'Not Found') });
    await expect(applyBranchProtection(lost.octokit, 'o', 'r', 'main', bp())).rejects.toThrow(/Not Found/);
    expect(lost.writes).toEqual([]);
    const none = github();
    await applyBranchProtection(none.octokit, 'o', 'r', 'main', bp());
    expect(none.writes.some((w) => w.route.startsWith('PUT'))).toBe(true);
  });

  it('the path without standards keeps the checks too', async () => {
    const { octokit, writes } = github();
    await expect(applyRulesetFromBranchProtection(octokit, 'o', 'r', bp())).rejects.toThrow(/would weaken/);
    expect(writes).toEqual([]);
  });

});

describe('REQ-068: a sync says which part did not happen', () => {
  const failing = () => github({ [RULES]: (p) => (p.repo === 'bad' ? httpError(502) : undefined) }, { repos: ['bad', 'good'] });

  it('sync of all repositories is not a success, and does not publish names', async () => {
    const { octokit, writes } = failing();
    const res = await synchronizeAllRepositories(octokit, 'pulseengine');
    expect(res).toMatchObject({ success: false, repositoriesProcessed: 2, repositoriesFailed: 1 });
    expect(res.error).toMatch(/1 of 2 repositories/);
    expect(res.error).not.toMatch(/bad/);
    expect(writes.some((w) => w.p.repo === 'bad')).toBe(false);
    expect(writes.some((w) => w.p.repo === 'good')).toBe(true);
  });

  it('control: all repositories read, success', async () => {
    expect(await synchronizeAllRepositories(github().octokit, 'pulseengine')).toMatchObject({ success: true, repositoriesFailed: 0 });
  });

  it('a scoped sync lists the repo as failed and writes nothing to it', async () => {
    const { octokit, writes } = failing();
    const res = await scopedSync(octokit, 'pulseengine', { repos: ['bad', 'good'], plannerOpts: { minIntervalMs: 0 } });
    expect(res.failed).toEqual([expect.objectContaining({ repo: 'bad', error: expect.stringMatching(/could not be read completely/) })]);
    expect(writes.some((w) => w.p.repo === 'bad')).toBe(false);
    expect(writes.some((w) => w.p.repo === 'good')).toBe(true);
  });
});
