// REQ-067: temper acts only on a configuration it could read completely.
// Every case loads real files; the webhooks go through the registered handlers.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

jest.mock('../../src/logger.js', () => {
  const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return { getLogger: () => log, setLogger: jest.fn() };
});
jest.mock('../../src/task-store.js', () => {
  const store = { enqueue: jest.fn(), getStats: jest.fn(() => ({})), claimNextTask: jest.fn(() => null), completeTask: jest.fn(), failTask: jest.fn() };
  return { initTaskStore: jest.fn(() => store) };
});
jest.mock('../../src/persistent-kv.js', () => ({ initKVStore: () => ({ get: () => null, set: () => {}, has: () => false, ping: () => {} }) }));

import { registerApp, startWhenConfigured, createCustomRoutesHandler, getScheduler } from '../../src/app.js';
import { loadConfig, configProblem, retryConfig, getConfig } from '../../src/config.js';
import { configureRepository, reconcileStandards } from '../../src/repository.js';
import { synchronizeAllRepositories } from '../../src/organization.js';
import { createDashboardHandler } from '../../src/dashboard.js';
import { planOrg } from '../../src/plan.js';
import { getLogger } from '../../src/logger.js';
import { initTaskStore } from '../../src/task-store.js';

const log = getLogger();
const store = initTaskStore();

const GOOD = 'organization: acme\nallowed_command_users: [avrabe]\nbranch_protection:\n  default:\n    enforce_admins: true\n';
const PART = 'organization: acme\nallowed_command_users: [avrabe]\n';
const AUTO = 'auto_merge: {enabled: true, on_dependabot: true, merge_method: squash}\n';

// name, config.yml (null = no such file), config.local.yml (absent = no such file)
const UNUSABLE = [
  ['config.yml is missing', null],
  ['config.yml is not YAML', `${GOOD}broken: [1, 2\n`],
  ['config.yml is empty', ''],
  ['config.yml holds only comments', '# nothing\n'],
  ['config.yml is a list', '- a\n'],
  ['config.yml is a bare word', 'acme\n'],
  ['no protection section', PART],
  ['the protection section is null', `${PART}branch_protection:\n`],
  ['the protection section is empty', `${PART}branch_protection: {}\n`],
  ['the protection section is a string', `${PART}branch_protection: yes please\n`],
  ['the default protection is null', `${PART}branch_protection:\n  default:\n`],
  ['the default protection is empty', `${PART}branch_protection:\n  default: {}\n`],
  ['the default protection is misspelt', `${PART}branch_protection:\n  defualt: {enforce_admins: true}\n`],
  ['a protection rule is misspelt', `${PART}branch_protection:\n  default: {enforce_admin: true}\n`],
  ['only another branch has rules', `${PART}branch_protection:\n  master: {enforce_admins: true}\n`],
  ['main is empty beside a default', `${GOOD}  main: {}\n`],
  ['main is a string beside a default', `${GOOD}  main: "off"\n`],
  ['a fork override is misspelt', `${GOOD}  fork_overrides: {enforce_admin: false}\n`],
  ['a protection rule is not a boolean', `${PART}branch_protection:\n  default: {enforce_admins: "no"}\n`],
  ['a protection rule is null', `${PART}branch_protection:\n  default: {enforce_admins: null}\n`],
  ['a section the validator cannot walk', `${GOOD}issue_labels: [null]\n`],
  ['a null dependabot section', `${GOOD}dependabot: null\n`],
  ['only fork overrides are set', `${PART}branch_protection:\n  fork_overrides: {enforce_admins: false}\n`],
  ['config.local.yml is not YAML', GOOD, 'x: [1\n'],
  ['config.local.yml is a bare word', GOOD, 'acme\n'],
  ['config.local.yml removes the protection section', GOOD, 'branch_protection: null\n'],
  ['config.local.yml removes the default protection', GOOD, 'branch_protection: {default: null}\n']
].map(([name, main, local = null]) => [name, main, local]);

let dir, files, savedOrg, savedToken, seq = 0;
beforeEach(() => {
  jest.clearAllMocks();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'temper-config-'));
  files = { configPath: path.join(dir, 'config.yml'), localPath: path.join(dir, 'config.local.yml') };
  savedOrg = process.env.ORGANIZATION; savedToken = process.env.DASHBOARD_TOKEN;
  process.env.ORGANIZATION = 'acme'; process.env.DASHBOARD_TOKEN = 'tok';
});
afterEach(() => {
  for (const [k, v] of [['ORGANIZATION', savedOrg], ['DASHBOARD_TOKEN', savedToken]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

function load(main, local) {
  if (main === null) fs.rmSync(files.configPath, { force: true }); else fs.writeFileSync(files.configPath, main);
  if (local === null || local === undefined) fs.rmSync(files.localPath, { force: true }); else fs.writeFileSync(files.localPath, local);
  loadConfig(files);
}
// Repaired, and last changed `ageMs` ago.
function repair(ageMs = 10000) {
  fs.writeFileSync(files.configPath, GOOD);
  const t = (Date.now() - ageMs) / 1000;
  fs.utimesSync(files.configPath, t, t);
}
function handlersOf() {
  const h = {};
  registerApp({ on: (e, f) => { for (const n of [].concat(e)) h[n] = f; }, onError: () => {} }, {});
  return h;
}
const kit = () => ({ request: jest.fn(async () => ({ status: 200, data: {} })), graphql: jest.fn(async () => ({})), paginate: jest.fn(async () => []) });
const writes = (o) => o.request.mock.calls.map(([r]) => r).filter((r) => !r.startsWith('GET ')).length + o.graphql.mock.calls.length;
const repository = { id: 77, name: 'new', full_name: 'acme/new', default_branch: 'main', owner: { login: 'acme' }, has_issues: true };
const EVENTS = {
  'repository.created': { repository, organization: { login: 'acme' } },
  'issue_comment.created': { repository, organization: { login: 'acme' }, issue: { number: 1, labels: [] }, comment: { id: 1, body: '/configure-repo', user: { login: 'avrabe', type: 'User' } }, sender: { login: 'avrabe', type: 'User' } },
  'pull_request.opened': { repository, organization: { login: 'acme' }, pull_request: { number: 1, node_id: 'x', title: 'build(deps): bump a from 1.0.0 to 1.0.1', user: { login: 'dependabot[bot]', type: 'Bot' }, head: { sha: 'a' }, base: { ref: 'main' } }, sender: { login: 'dependabot[bot]', type: 'Bot' } }
};
async function send(handlers, event, octokit) {
  await handlers[event]({ id: `strict-${seq++}`, name: event.split('.')[0], octokit, payload: EVENTS[event] });
}
async function http(handler, method, url) {
  const res = { setHeader: jest.fn(), writeHead: jest.fn(), end: jest.fn() };
  await handler({ method, url, headers: { host: 'x', authorization: 'Bearer tok' }, on: jest.fn() }, res);
  return { status: res.writeHead.mock.calls[0]?.[0], body: res.end.mock.calls[0]?.[0] };
}

// rivet: verifies VER-063
describe('REQ-067: an unusable configuration changes nothing', () => {
  it.each(UNUSABLE)('%s: a new repository gets no request at all, and an error is logged', async (_n, main, local) => {
    load(main, local);
    const handlers = handlersOf();
    log.error.mockClear();
    const o = kit();
    await send(handlers, 'repository.created', o);
    expect(o.request).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalled();
  });

  it.each(UNUSABLE)('%s: the shared write functions refuse too', async (_n, main, local) => {
    load(main, local);
    const o = kit();
    expect((await configureRepository(o, repository)).success).toBe(false);
    expect((await synchronizeAllRepositories(o, 'acme')).success).toBe(false);
    await expect(reconcileStandards(o, repository)).rejects.toThrow(/config/);
    await expect(planOrg(o, 'acme', { dryOctokit: o })).rejects.toThrow(/config/);
    expect(o.request).not.toHaveBeenCalled();
    expect(o.paginate).not.toHaveBeenCalled();
  });

  it('no registered event reaches its handler', async () => {
    load(PART + AUTO);
    const handlers = handlersOf();
    expect(Object.keys(handlers).length).toBeGreaterThanOrEqual(8);
    for (const event of Object.keys(handlers)) {
      log.error.mockClear();
      const context = { id: `strict-${seq++}`, octokit: kit(), payload: { repository } };
      await handlers[event](context);
      expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ event }), expect.stringMatching(/not handled/));
      expect(context.octokit.request).not.toHaveBeenCalled();
    }
  });

  it.each(['issue_comment.created', 'pull_request.opened'])('%s writes nothing', async (event) => {
    load(PART + AUTO);
    const o = kit();
    await send(handlersOf(), event, o);
    expect(o.request).not.toHaveBeenCalled();
    expect(o.graphql).not.toHaveBeenCalled();
  });

  it.each(['sync', 'refresh', 'review', 'fix-dependabot-labels', 'check-config', 'check-dependabot', 'analyze-org'])('the dashboard action %s is refused', async (action) => {
    load(PART);
    const r = await http(createDashboardHandler(), 'POST', `/dashboard/actions/${action}`);
    expect(r.status).toBe(503);
    expect(r.body).toMatch(/config/);
  });

  it('the router /health is 503 too', () => {
    load(null);
    const routes = {};
    registerApp({ on: () => {}, onError: () => {} }, { getRouter: () => ({ use: () => {}, get: (p, h) => { routes[p] = h; } }) });
    const res = { status: jest.fn(() => res), json: jest.fn() };
    routes['/health']({}, res);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json.mock.calls[0][0].checks.config.ok).toBe(false);
  });

  it('/health is 503 and names the reason without a path', async () => {
    load(null);
    const r = await http(createCustomRoutesHandler(), 'GET', '/health');
    expect(r.status).toBe(503);
    expect(JSON.parse(r.body).checks.config).toMatchObject({ ok: false, status: 'fail' });
    expect(r.body).not.toContain(dir);
  });
});

// rivet: verifies VER-063
describe('REQ-067: temper tries again', () => {
  it('the next webhook after the file is repaired is handled', async () => {
    load('');
    const handlers = handlersOf();
    repair();
    const o = kit();
    await send(handlers, 'repository.created', o);
    expect(configProblem()).toBeNull();
    expect(writes(o)).toBeGreaterThan(0);
  });

  it('a repository created meanwhile is queued, and the scheduler starts once the file is repaired', async () => {
    jest.useFakeTimers();
    try {
      load('');
      const start = jest.fn();
      startWhenConfigured({}, { start, retryMs: 1000 });
      await send(handlersOf(), 'repository.created', kit());
      expect(store.enqueue).toHaveBeenCalledWith('reconcile-repo', 'reconcile-repo:acme/new:77', { owner: 'acme', repo: 'new' });
      jest.advanceTimersByTime(3000);
      expect(start).not.toHaveBeenCalled();
      expect(log.error.mock.calls.length).toBeGreaterThanOrEqual(3);
      repair();
      jest.advanceTimersByTime(1000);
      expect(start).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(5000);
      expect(start).toHaveBeenCalledTimes(1);
    } finally { jest.useRealTimers(); }
  });
});

describe('REQ-068: a new repository that could not be set up', () => {
  it('is queued; one that was set up is not', async () => {
    jest.useFakeTimers();
    try {
      load('');
      repair();
      retryConfig();
      startWhenConfigured({}, { start: jest.fn(), retryMs: 1000 });
      const key = 'reconcile-repo:acme/new:77';
      store.enqueue.mockClear();
      await send(handlersOf(), 'repository.created', kit());
      expect(store.enqueue.mock.calls.some((c) => c[1] === key)).toBe(false);
      const failing = kit();
      failing.request.mockRejectedValue(Object.assign(new Error('HTTP 502'), { status: 502 }));
      await send(handlersOf(), 'repository.created', failing);
      expect(store.enqueue).toHaveBeenCalledWith('reconcile-repo', key, { owner: 'acme', repo: 'new' });
    } finally { jest.useRealTimers(); }
  });
});

describe('REQ-067: the real start', () => {
  it('registerApp waits, then runs the queue once with the same store; a repository of another organization is skipped', async () => {
    const env = { NODE_ENV: process.env.NODE_ENV, JEST_WORKER_ID: process.env.JEST_WORKER_ID };
    jest.useFakeTimers();
    try {
      load('');
      delete process.env.NODE_ENV; delete process.env.JEST_WORKER_ID;
      const mkdir = jest.spyOn(fs, 'mkdirSync').mockImplementation(() => {});
      const o = { request: jest.fn(async (route, params) => ({ status: 200, data: route === 'GET /rate_limit' ? { resources: { core: { remaining: 5000 } } } : { ...repository, id: 1, owner: { login: params?.repo === 'moved' ? 'other' : 'acme' } } })) };
      store.claimNextTask
        .mockReturnValueOnce({ id: 1, type: 'reconcile-repo', payload: { owner: 'other', repo: 'x' } })
        .mockReturnValueOnce({ id: 3, type: 'reconcile-repo', payload: { owner: 'acme', repo: 'moved' } })
        .mockReturnValueOnce({ id: 2, type: 'reconcile-repo', payload: { owner: 'acme', repo: 'new' } });
      registerApp({ on: () => {}, onError: () => {}, auth: async () => o }, {});
      mkdir.mockRestore();
      await jest.advanceTimersByTimeAsync(120 * 1000);
      expect(store.claimNextTask).not.toHaveBeenCalled();
      expect(o.request).not.toHaveBeenCalled();
      repair();
      await jest.advanceTimersByTimeAsync(61 * 1000);
      expect(initTaskStore).toHaveBeenCalledTimes(1);
      const read = o.request.mock.calls.filter(([r]) => r === 'GET /repos/{owner}/{repo}').map(([, p]) => `${p.owner}/${p.repo}`);
      expect(read).toEqual(['acme/moved', 'acme/new']);
      const owners = o.request.mock.calls.filter(([r]) => !r.startsWith('GET ')).map(([, p]) => p.owner);
      expect([...new Set(owners)]).toEqual(['acme']);
    } finally {
      getScheduler()?.stop();
      for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v;
      jest.useRealTimers();
    }
  });

  it('a file changed less than two seconds ago is not taken yet', () => {
    load('');
    repair(500);
    expect(retryConfig()).toBe(false);
    repair(3000);
    expect(retryConfig()).toBe(true);
  });
});

describe('REQ-067: files that cannot be judged', () => {
  const denied = Object.assign(new Error('EACCES'), { code: 'EACCES' });
  it('a retry survives a file it may not look at', () => {
    load('');
    const stat = jest.spyOn(fs, 'statSync').mockImplementation(() => { throw denied; });
    const read = jest.spyOn(fs, 'readFileSync').mockImplementation(() => { throw denied; });
    try { expect(retryConfig()).toBe(false); } finally { stat.mockRestore(); read.mockRestore(); }
    expect(configProblem()).toMatch(/cannot be read/);
  });

  it('a local file that may not be read is not ignored', () => {
    fs.writeFileSync(files.configPath, GOOD);
    const real = fs.readFileSync;
    const read = jest.spyOn(fs, 'readFileSync').mockImplementation((f, ...a) => { if (f === files.localPath) throw denied; return real(f, ...a); });
    try { loadConfig(files); } finally { read.mockRestore(); }
    expect(configProblem()).toMatch(/cannot be read/);
  });

  it('the local file must be quiet too, and a timestamp in the future does not block', () => {
    load('');
    repair();
    fs.writeFileSync(files.localPath, '');
    expect(retryConfig()).toBe(false);
    const t = Date.now() / 1000 + 3600;
    fs.utimesSync(files.localPath, t, t);
    expect(retryConfig()).toBe(true);
  });
});

describe('REQ-067: positive controls', () => {
  it.each([
    ['config.yml alone', GOOD, null],
    ['an empty local file', GOOD, ''],
    ['protection supplied by the local file', PART, 'branch_protection: {default: {enforce_admins: true}}\n'],
    ['rules for one branch beside the default', `${GOOD}  develop: {enforce_admins: true}\n  fork_overrides: {enforce_admins: false}\n`, null],
    ['empty fork overrides', `${GOOD}  fork_overrides: {}\n`, null],
    ['flat protection', `${PART}branch_protection: {enforce_admins: true}\n`, null]
  ])('%s is usable, and a new repository is configured', async (_n, main, local) => {
    load(main, local);
    expect(configProblem()).toBeNull();
    const o = kit();
    await send(handlersOf(), 'repository.created', o);
    expect(writes(o)).toBeGreaterThan(0);
  });

  it('a usable configuration starts the scheduler at once', () => {
    load(GOOD);
    const start = jest.fn();
    startWhenConfigured({}, { start });
    expect(start).toHaveBeenCalledTimes(1);
  });

  it.each(['config.yml', 'config.yml.example'])('the shipped %s is usable', (name) => {
    loadConfig({ configPath: path.resolve(__dirname, '..', '..', name), localPath: files.localPath });
    expect(configProblem()).toBeNull();
    expect(getConfig().organization).toBe('pulseengine');
  });
});
