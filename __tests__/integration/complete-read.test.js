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

  // Plan against one state (three reads: plan, configure, update), apply against another.
  const planThenApply = async (planned, live, opts = {}) => {
    let reads = 0;
    const { octokit, writes } = github({ ...planned, [DETAIL]: (p) => (++reads <= 3 ? planned[DETAIL](p) : live(p)) });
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
    const none = await enforce({}, withTag(tagSet(['deletion'], { bypass_actors: [] })));
    await none.run;
    expect(tagWrite(none.writes).p.bypass_actors).toEqual([]);
    const limited = { ...ADMIN, bypass_mode: 'pull_request' };
    const pull = await enforce({}, withTag(tagSet(['deletion'], { bypass_actors: [limited, { ...ADMIN, actor_id: 4 }] })));
    await pull.run;
    expect(tagWrite(pull.writes).p.bypass_actors).toEqual([limited]);
    const unread = await enforce({}, withTag(tagSet(['deletion'], { bypass_actors: undefined })));
    await expect(unread.run).rejects.toThrow(/bypass actors.*could not be read/);
    expect(unread.writes).toEqual([]);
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

  it('an organization ruleset whose detail is not readable does not stop the sync', async () => {
    const org = { id: 9, name: 'org-wide', target: 'branch', enforcement: 'active', source_type: 'Organization' };
    const { run, writes } = await enforce({}, { [LIST]: [ruleset(), org],
      [RULES]: [...rulesOf(ruleset()), { ...checksRule(['org-check']), ruleset_id: 9 }],
      [DETAIL]: (p) => (p.ruleset_id === 9 ? httpError(404, 'Not Found') : ruleset()) });
    await run;
    expect(contextsOf(managedWrite(writes))).toEqual([...CHECKS, 'org-check']);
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
