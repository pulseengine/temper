import fs from 'fs';
import path from 'path';
import * as yaml from 'js-yaml';
import { getStandards, renderWorkflowTemplate } from '../../src/standards.js';
import { validateConfig } from '../../src/schema.js';
import {
  stubPushTarget,
  stubTaskKey,
  reconcileStub,
  StubRunPending,
  StubReadRetry,
  STUB_RECONCILE_TASK
} from '../../src/stub-reconcile.js';

const REPO_CONFIG = yaml.load(fs.readFileSync(path.join(__dirname, '..', '..', 'config.yml'), 'utf8'));
const STUB = '.github/workflows/hostname-scan.yml';
const PIN = REPO_CONFIG.standards.required_workflows[0].pin;
const STUB_TEXT = renderWorkflowTemplate(
  fs.readFileSync(path.join(__dirname, '..', '..', 'templates', 'workflows', 'hostname-scan.yml'), 'utf8'),
  { pin: PIN, defaultBranch: 'main' });
const HEAD = 'a'.repeat(40);
const C1 = 'c'.repeat(40);

/** The standards from config.yml, with the reconcile switched on. */
const on = (o = {}) => ({ ...getStandards(REPO_CONFIG), stub_reconcile: true, ...o });

function push(o = {}) {
  return {
    ref: 'refs/heads/main',
    after: HEAD,
    deleted: false,
    forced: false,
    repository: { name: 'sieve', default_branch: 'main', archived: false, fork: false, owner: { login: 'pulseengine' } },
    commits: [{ id: C1, added: [STUB], modified: [] }],
    ...o
  };
}

describe('stubPushTarget: which pushes queue a reconcile', () => {
  it('positive control: the stub added on the default branch queues one task per repo and head', () => {
    const { target } = stubPushTarget(push(), on());
    expect(target).toEqual({ owner: 'pulseengine', repo: 'sieve', sha: HEAD, defaultBranch: 'main', paths: [STUB], commits: [C1] });
    expect(stubTaskKey(target)).toBe(`${STUB_RECONCILE_TASK}:pulseengine/sieve@${HEAD}`);
    // a modified stub counts too
    expect(stubPushTarget(push({ commits: [{ id: C1, added: [], modified: [STUB] }] }), on()).target).not.toBeNull();
  });

  it('negative controls: each condition alone refuses', () => {
    const cases = [
      [push(), getStandards(REPO_CONFIG), 'off'],
      [push(), on({ enabled: false }), 'off'],
      [push({ ref: 'refs/heads/ci/hostname-scan-stub' }), on(), 'not the default branch'],
      [push({ ref: 'refs/tags/v1.0.0' }), on(), 'not the default branch'],
      [push({ forced: true }), on(), 'force-pushed'],
      [push({ deleted: true }), on(), 'deleted'],
      [push({ commits: [{ id: C1, added: ['.github/workflows/ci.yml'], modified: [] }] }), on(), 'no required workflow'],
      [push({ commits: [{ id: C1, added: [], modified: [], removed: [STUB] }] }), on(), 'no required workflow'],
      [push({ after: '0'.repeat(39) }), on(), 'no head commit'],
      [push({ repository: { ...push().repository, archived: true } }), on(), 'archived'],
      [push({ repository: { ...push().repository, fork: true } }), on(), 'fork']
    ];
    for (const [p, s, why] of cases) {
      const r = stubPushTarget(p, s);
      expect(r.target).toBeNull();
      expect(r.reason).toContain(why);
    }
    const cs = stubPushTarget(push(), on(), { isControlSurface: (n) => n === 'pulseengine/sieve' });
    expect(cs).toEqual({ target: null, reason: 'control-surface repo' });
  });

  it('the flag is off in the shipped config.yml, and the schema refuses a non-boolean', () => {
    expect(getStandards(REPO_CONFIG).stub_reconcile).toBe(false);
    const bad = { ...REPO_CONFIG, standards: { ...REPO_CONFIG.standards, stub_reconcile: 'yes' } };
    expect(validateConfig(bad).errors).toContain('standards.stub_reconcile must be a boolean');
  });
});

/** An octokit answering the three reads; each part can be overridden. */
const gone = () => Object.assign(new Error('nope'), { status: 404 });
const down = () => Object.assign(new Error('bad gateway'), { status: 502 });

function kit({ commit, content = STUB_TEXT, runs, fail } = {}) {
  const calls = [];
  return {
    calls,
    request: async (route, p) => {
      calls.push([route, p]);
      if (fail && route.endsWith(fail)) throw down();
      if (route === 'GET /repos/{owner}/{repo}/commits/{ref}') {
        if (commit === null) throw gone();
        return { data: commit || { author: { login: 'avrabe' }, committer: { login: 'avrabe' }, commit: { verification: { verified: true } } } };
      }
      if (route === 'GET /repos/{owner}/{repo}/contents/{path}') {
        if (content === null) throw gone();
        return { data: { content: Buffer.from(content).toString('base64') } };
      }
      if (route === 'GET /repos/{owner}/{repo}/commits/{ref}/check-runs') {
        if (runs === null) throw gone();
        return { data: { check_runs: runs || [{ name: 'hostname-scan', status: 'completed', conclusion: 'success' }] } };
      }
      throw new Error(`unexpected ${route}`);
    }
  };
}

describe('reconcileStub: the task applies the standard only to a verified, template-equal, green stub', () => {
  const task = stubPushTarget(push(), on()).target;
  const deps = (o = {}) => {
    const applied = [];
    return { applied, std: on(), allowedUsers: ['avrabe'], applyStandards: async (owner, repo) => { applied.push(`${owner}/${repo}`); return { actions: ['ruleset "x": updated'] }; }, ...o };
  };

  it('positive control: all conditions hold, the standards enforcement runs once', async () => {
    const d = deps();
    const k = kit();
    expect(await reconcileStub(k, task, d)).toEqual({ applied: true, reason: 'stub verified', actions: ['ruleset "x": updated'] });
    expect(d.applied).toEqual(['pulseengine/sieve']);
    // the file and the run are read at the head commit, the run by the stub's context
    expect(k.calls.find(([r]) => r.endsWith('/contents/{path}'))[1]).toMatchObject({ path: STUB, ref: HEAD });
    expect(k.calls.find(([r]) => r.endsWith('/check-runs'))[1]).toMatchObject({ ref: HEAD, check_name: 'hostname-scan', app_id: 15368 });
    // a merge GitHub made (web-flow) for an allowed author passes too
    const merged = kit({ commit: { author: { login: 'avrabe' }, committer: { login: 'web-flow' }, commit: { verification: { verified: true } } } });
    expect((await reconcileStub(merged, task, deps())).applied).toBe(true);
  });

  it('negative controls: each failed condition refuses and applies nothing', async () => {
    const cases = [
      [kit(), { std: on({ stub_reconcile: false }) }, 'off'],
      [kit(), { allowedUsers: [] }, 'no usable allowed_command_users'],
      [kit(), { allowedUsers: undefined }, 'no usable allowed_command_users'],
      [kit(), { allowedUsers: 'avrabe' }, 'no usable allowed_command_users'],
      [kit(), { allowedUsers: ['avrabe', 7] }, 'no usable allowed_command_users'],
      [kit({ commit: null }), {}, 'unreadable'],
      [kit({ commit: { author: { login: 'avrabe' }, committer: { login: 'avrabe' }, commit: { verification: { verified: false } } } }), {}, 'not verified'],
      [kit({ commit: { author: { login: 'someone' }, committer: { login: 'someone' }, commit: { verification: { verified: true } } } }), {}, 'not committed by an allowed user'],
      // an allowed author signed and committed by someone else: the author alone proves nothing
      [kit({ commit: { author: { login: 'avrabe' }, committer: { login: 'someone' }, commit: { verification: { verified: true } } } }), {}, 'not committed by an allowed user'],
      [kit({ commit: { author: { login: 'someone' }, committer: { login: 'web-flow' }, commit: { verification: { verified: true } } } }), {}, 'not committed by an allowed user'],
      [kit({ commit: { author: null, committer: null, commit: { verification: { verified: true } } } }), {}, 'not committed by an allowed user'],
      [kit({ content: null }), {}, 'unreadable at the head'],
      [kit({ content: STUB_TEXT.replace('hostname-scan', 'hostname-skip') }), {}, 'differs from the template'],
      [kit({ runs: null }), {}, 'check runs for hostname-scan unreadable'],
      [kit({ runs: [{ name: 'hostname-scan', status: 'completed', conclusion: 'failure' }] }), {}, 'did not pass'],
      [kit({ runs: [{ name: 'hostname-scan', status: 'completed', conclusion: 'skipped' }] }), {}, 'did not pass'],
      // a passing run next to a failing one of the same name does not pass
      [kit({ runs: [{ name: 'hostname-scan', status: 'completed', conclusion: 'success' },
        { name: 'hostname-scan', status: 'completed', conclusion: 'failure' }] }), {}, 'did not pass']
    ];
    for (const [k, o, why] of cases) {
      const d = deps(o);
      const res = await reconcileStub(k, task, d);
      expect(res.applied).toBe(false);
      expect(res.reason).toContain(why);
      expect(d.applied).toEqual([]);
    }
    const d = deps();
    expect((await reconcileStub(kit(), { ...task, commits: [] }, d)).reason).toContain('no stub commit');
  });

  it('a run not yet completed (or not yet created) is retried, not refused', async () => {
    for (const runs of [[], [{ name: 'hostname-scan', status: 'in_progress', conclusion: null }],
      [{ name: 'hostname-scan', status: 'completed', conclusion: 'cancelled' }]]) {
      const d = deps();
      await expect(reconcileStub(kit({ runs }), task, d)).rejects.toBeInstanceOf(StubRunPending);
      expect(d.applied).toEqual([]);
    }
  });

  it('a read that may succeed later (5xx, rate limit) is retried; a 404 refuses', async () => {
    for (const fail of ['/commits/{ref}', '/contents/{path}', '/check-runs']) {
      const d = deps();
      await expect(reconcileStub(kit({ fail }), task, d)).rejects.toBeInstanceOf(StubReadRetry);
      expect(d.applied).toEqual([]);
    }
  });
});
