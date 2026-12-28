// REQ-091: a repository whose default branch nothing protects is the first
// thing a plan says, whatever else is true of the repository.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { planOrg, renderPlan, auditSnapshots } from '../../src/plan.js';
import { createDryRunOctokit } from '../../src/dry-run.js';
import { _setConfigForTesting, getConfig } from '../../src/config.js';

const fail = (status, message) => Object.assign(new Error(message), { status });
const BASIC = ['deletion', 'non_fast_forward', 'required_signatures', 'pull_request'];
const CHECKS = { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'verdict' }], strict_required_status_checks_policy: false } };
const rules = (types) => types.map((type) => (type === 'required_status_checks' ? CHECKS : { type, parameters: {} }));

/**
 * Each entry: name -> { fork, private, rulesets: [{ name, types, enforcement }], classic, unread }.
 * `unread` names the answer GitHub refuses.
 */
function github(world) {
  const body = ([name, r]) => ({ name, full_name: `o/${name}`, owner: { login: 'o' }, default_branch: 'main', fork: !!r.fork,
    archived: false, visibility: r.private ? 'private' : 'public', private: !!r.private });
  const items = (r) => (r.rulesets || []).map((s, i) => ({ id: i + 1, name: s.name, target: 'branch', source_type: 'Repository',
    enforcement: s.enforcement || 'active', bypass_actors: [], conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } }, rules: rules(s.types) }));
  return {
    request: async (route, p) => {
      if (!route.startsWith('GET ')) throw new Error(`a write reached GitHub: ${route}`);
      if (route === 'GET /orgs/{org}/repos') return { status: 200, data: p.page === 1 ? Object.entries(world).map(body) : [] };
      const r = world[p.repo];
      const upgrade = () => fail(403, 'Upgrade to GitHub Pro or make this repository public to enable this feature.');
      if (route === 'GET /repos/{owner}/{repo}' && r.unread === 'repository') throw fail(502, 'Bad Gateway');
      if (route === 'GET /repos/{owner}/{repo}' && r.unread === 'repository, no branch') return { status: 200, data: { ...body([p.repo, r]), default_branch: undefined } };
      if (route === 'GET /repos/{owner}/{repo}') return { status: 200, data: body([p.repo, r]) };
      if (route.endsWith('/protection')) {
        if (r.private) throw upgrade();
        if (r.unread === 'classic') throw fail(403, 'Resource not accessible by integration');
        if (r.unread === 'classic, not found') throw fail(404, 'Not Found');
        if (r.unread === 'classic, empty') return { status: 200, data: '' };
        if (!r.classic) throw fail(404, 'Branch not protected');
        return { status: 200, data: r.classic };
      }
      if (route.includes('/rules/branches/')) {
        if (r.unread === 'rules') throw fail(502, 'Bad Gateway');
        return { status: 200, data: items(r).filter((x) => x.enforcement === 'active').flatMap((x) => x.rules.map((y) => ({ ...y, ruleset_id: x.id, ruleset_source_type: 'Repository' }))) };
      }
      if (route.endsWith('/rulesets/{ruleset_id}')) return { status: 200, data: items(r).find((x) => x.id === p.ruleset_id) };
      if (route.endsWith('/rulesets')) { if (r.private) throw upgrade(); return { status: 200, data: items(r) }; }
      if (route.endsWith('/labels') || route.endsWith('/pulls')) return { status: 200, data: [] };
      throw fail(404, 'Not Found');
    }
  };
}

async function top(world, { held = [] } = {}) {
  const cfg = structuredClone(getConfig());
  cfg.standards.repos = Object.fromEntries(held.map((n) => [n, { report_only: 'its robot pushes to main' }]));
  _setConfigForTesting(cfg);
  const gh = github(world);
  const plan = await planOrg(gh, 'o', { dryOctokit: createDryRunOctokit(gh, { minIntervalMs: 0 }) });
  const text = renderPlan(plan.results);
  return { text, results: plan.results, loud: text.split('\n').filter((l) => l.startsWith('!!')), first: text.split('\n').find((l) => l.trim()) };
}

// rivet: verifies VER-093
describe('REQ-091: the plan starts with repositories nothing protects', () => {
  let saved;
  beforeEach(() => { saved = getConfig(); });
  afterEach(() => { _setConfigForTesting(saved); });
  const good = { rulesets: [{ name: 'temper-default-branch-protection', types: BASIC }] };

  it('names a repository without any rule first, with the reason temper leaves it alone', async () => {
    const { first, loud } = await top({ aaa: good, layers: {}, up: { fork: true } }, { held: ['layers'] });
    expect(first).toBe('!! 2 repositories WITHOUT ANY PROTECTION of the default branch:');
    expect(loud).toEqual([first, expect.stringMatching(/^!! {3}layers — a sync writes no rule: report-only: its robot pushes to main$/),
      expect.stringMatching(/^!! {3}up — a sync writes no rule: fork of an upstream project/)]);
  });

  it('says so when a sync would write the rule', async () => {
    const { loud } = await top({ bare: {} });
    expect(loud).toEqual(['!! 1 repository WITHOUT ANY PROTECTION of the default branch:', '!!   bare — a sync writes the standard rule']);
  });

  it('names a repository whose only rule leaves out the basic ones', async () => {
    const { loud } = await top({ re: { fork: true, rulesets: [{ name: 'main: jig verdict', types: ['required_status_checks'] }] } });
    expect(loud[0]).toBe('!! 1 repository WITHOUT A BASIC RULE on the default branch:');
    expect(loud[1]).toMatch(/^!! {3}re — nothing prevents or requires: deletion, non_fast_forward, required_signatures, pull_request; a sync writes no rule: fork/);
  });

  it('does not count a ruleset that is switched off', async () => {
    const { loud } = await top({ off: { fork: true, rulesets: [{ name: 'x', types: BASIC, enforcement: 'disabled' }] } });
    expect(loud[0]).toMatch(/WITHOUT ANY PROTECTION/);
  });

  it('a private repository GitHub offers no rules for has none', async () => {
    const { loud } = await top({ secret: { private: true } });
    expect(loud).toEqual(['!! 1 repository WITHOUT ANY PROTECTION of the default branch:', expect.stringMatching(/^!! {3}secret — a sync writes no rule: private repo on GitHub Free/)]);
  });

  it('says so when a sync would stop', async () => {
    const { loud } = await top({ stuck: { rulesets: [{ name: 'temper-default-branch-protection', types: ['deletion', 'required_linear_history'] }] } });
    expect(loud[1]).toMatch(/^!! {3}stuck — nothing prevents or requires: non_fast_forward, required_signatures, pull_request; a sync stops: .*would weaken ruleset 1/);
  });

  it('an audit names them too, without a word on what a sync would write', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'temper-audit-'));
    const save = (name, answers) => {
      fs.mkdirSync(path.join(root, name));
      const all = { repo: { status: 200, body: { name, default_branch: 'main' } }, protection: { status: 404, body: { message: 'Branch not protected' } },
        branch_rules: { status: 200, body: [] }, rulesets_list: { status: 200, body: [] }, workflows: { status: 404, body: {} }, ...answers };
      for (const [f, v] of Object.entries(all)) fs.writeFileSync(path.join(root, name, `${f}.json`), JSON.stringify(v));
    };
    save('bare', {});
    save('dark', { branch_rules: { status: 502, body: {} } });
    save('gone', { repo: { status: 200, body: { name: 'gone', default_branch: 'main', archived: true } } });
    const loud = renderPlan(auditSnapshots(root)).split('\n').filter((l) => l.startsWith('!!'));
    fs.rmSync(root, { recursive: true, force: true });
    expect(loud).toEqual(['!! 1 repository WITHOUT ANY PROTECTION of the default branch:', '!!   bare',
      '!! 1 repository whose protection COULD NOT BE READ:', '!!   dark — HTTP 502']);
  });

  it.each(['classic', 'rules', 'repository', 'repository, no branch', 'classic, not found', 'classic, empty'])('an answer that was not read (%s) is unknown, neither protected nor bare', async (unread) => {
    const { loud } = await top({ dark: { unread } });
    expect(loud).toEqual(['!! 1 repository whose protection COULD NOT BE READ:', expect.stringMatching(/^!! {3}dark — HTTP (200|403|404|502)$/)]);
  });

  it('branch rules that leave out a ruleset on that branch are no proof of a bare one', async () => {
    const gh = github({ odd: good });
    const request = async (route, p) => (route.includes('/rules/branches/') ? { status: 200, data: [] } : gh.request(route, p));
    const plan = await planOrg({ request }, 'o', { dryOctokit: createDryRunOctokit({ request }, { minIntervalMs: 0 }) });
    const loud = renderPlan(plan.results).split('\n').filter((l) => l.startsWith('!!'));
    expect(loud).toEqual(['!! 1 repository whose protection COULD NOT BE READ:', '!!   odd — the branch rules leave out ruleset 1']);
  });

  it('control: classic protection counts, and what it allows is named', async () => {
    const on = { enabled: true }, off = { enabled: false };
    const full = { enforce_admins: on, required_signatures: on, required_pull_request_reviews: {}, allow_deletions: off, allow_force_pushes: off };
    expect((await top({ old: { fork: true, classic: full } })).loud).toEqual([]);
    const { loud } = await top({ old: { fork: true, classic: { ...full, allow_deletions: on, allow_force_pushes: on } } });
    expect(loud[1]).toMatch(/nothing prevents or requires: deletion, non_fast_forward; /);
  });

  it('control: nothing is said when every repository has the basic rules', async () => {
    const { loud, first } = await top({ aaa: good, up: { fork: true, ...good } });
    expect(loud).toEqual([]);
    expect(first).toMatch(/^## aaa/);
  });
});
