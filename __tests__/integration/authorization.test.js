// REQ-022: authorization fails closed on every command path, and a bot is
// identified by GitHub's account type, not by a login a person could hold.
jest.mock('../../src/repository.js', () => ({ configureRepository: jest.fn(), reconcileStandards: jest.fn() }));
jest.mock('../../src/organization.js', () => ({
  checkOrganizationMembership: jest.fn(),
  synchronizeAllRepositories: jest.fn(),
  generateOrganizationAnalysisReport: jest.fn()
}));
jest.mock('../../src/logger.js', () => {
  const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return { getLogger: jest.fn(() => mockLogger), setLogger: jest.fn() };
});

import { registerApp } from '../../src/app.js';
import { _setConfigForTesting } from '../../src/config.js';
import { configureRepository } from '../../src/repository.js';
import { checkOrganizationMembership, synchronizeAllRepositories } from '../../src/organization.js';

const COMMENT = 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments';
const OPS = 'pulseengine/temper-ops';
const REQUESTS = 'pulseengine/repo-requests';
let delivery = 0;

function handlersFor(config) {
  _setConfigForTesting(config);
  const handlers = {};
  registerApp({ on: (e, h) => { for (const n of [].concat(e)) handlers[n] = h; }, onError: () => {} }, {});
  return handlers;
}

function kit(rules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci' }] } }]) {
  return {
    graphql: jest.fn().mockResolvedValue({}),
    request: jest.fn(async (route) => {
      if (route.includes('/rules/branches/')) return { status: 200, data: rules };
      if (route.includes('/files')) return { status: 200, data: [{ filename: 'README.md' }] };
      return { status: 200, data: {} };
    })
  };
}
const comments = (o) => o.request.mock.calls.filter(([r]) => r === COMMENT).map(([, a]) => a.body);

const repository = (full) => {
  const [login, name] = full.split('/');
  return { full_name: full, name, default_branch: 'main', owner: { login } };
};
const base = (payload) => ({ id: `auth-${delivery += 1}`, octokit: kit(), payload });

const comment = (login = 'avrabe', body = '/sync-all-repos') => base({
  comment: { body }, issue: { number: 1 }, repository: repository(OPS), sender: { login, type: 'User' }
});
const form = (login = 'avrabe') => base({
  issue: { number: 2, body: '', labels: [{ name: 'chatops:sync-all-repos' }] },
  repository: repository(OPS), sender: { login, type: 'User' }
});
const provision = (login = 'avrabe') => base({
  issue: { number: 3, labels: [{ name: 'repo-request' }], body: '### Repository name\n\nnew-svc\n\n### Visibility\n\nprivate\n\n### Description\n\nx\n' },
  repository: repository(REQUESTS), sender: { login, type: 'User' }
});

const SURFACES = {
  organization: 'pulseengine',
  chatops_repo: { enabled: true, repo: OPS },
  controller_repo: { enabled: true, repo: REQUESTS, label: 'repo-request' }
};

beforeEach(() => {
  jest.clearAllMocks();
  checkOrganizationMembership.mockResolvedValue(true);
  synchronizeAllRepositories.mockResolvedValue({ success: true, repositoriesProcessed: 1 });
  configureRepository.mockResolvedValue({ success: true });
});

const PATHS = [
  ['a slash command', 'issue_comment.created', comment],
  ['a ChatOps issue form', 'issues.opened', form],
  ['a provisioning request', 'issues.opened', provision]
];
// "avrabe" as a bare string would admit any login that is a substring of it.
const UNUSABLE = [
  ['missing', undefined], ['empty', []], ['null', null], ['a bare string', 'avrabe'],
  ['a mapping', { avrabe: true }], ['a list with a non-string', ['avrabe', 7]], ['a list with a blank', ['avrabe', ' ']]
];

// rivet: verifies VER-060
describe.each(PATHS)('REQ-022: %s', (_name, event, make) => {
  it.each(UNUSABLE)('is refused when allowed_command_users is %s', async (_case, users) => {
    const h = handlersFor({ ...SURFACES, allowed_command_users: users });
    const ctx = make();
    await h[event](ctx);
    expect(synchronizeAllRepositories).not.toHaveBeenCalled();
    expect(comments(ctx.octokit).join('\n')).toMatch(/not authori[sz]ed/i);
    expect(comments(ctx.octokit).join('\n')).not.toMatch(/accepted|starting/i);
  });

  it('is refused for a member who is not on the list', async () => {
    const h = handlersFor({ ...SURFACES, allowed_command_users: ['avrabe'] });
    const ctx = make('someone');
    await h[event](ctx);
    expect(synchronizeAllRepositories).not.toHaveBeenCalled();
    expect(comments(ctx.octokit).join('\n')).toMatch(/not authori[sz]ed/i);
  });

  it('is refused for a listed user who is not an organization member', async () => {
    checkOrganizationMembership.mockResolvedValue(false);
    const h = handlersFor({ ...SURFACES, allowed_command_users: ['avrabe'] });
    const ctx = make();
    await h[event](ctx);
    expect(synchronizeAllRepositories).not.toHaveBeenCalled();
    expect(comments(ctx.octokit).join('\n')).toMatch(/member/i);
  });
});

describe('REQ-022: the allowed case still works', () => {
  it.each([PATHS[0], PATHS[1]])('%s runs for a listed member', async (_n, event, make) => {
    const h = handlersFor({ ...SURFACES, allowed_command_users: ['avrabe'] });
    await h[event](make());
    expect(synchronizeAllRepositories).toHaveBeenCalledTimes(1);
  });
});

// rivet: verifies VER-060
describe('REQ-022: bots are identified by account type', () => {
  const pr = (sender, title = 'chore: sync') => base({
    pull_request: { number: 9, node_id: 'PR', title, body: '', changed_files: 1, base: { ref: 'main' }, user: sender },
    repository: repository('pulseengine/loom'), sender
  });
  const CONFIG = { auto_merge: { enabled: true, on_dependabot: true, on_bot_users: ['thrum'], merge_method: 'squash' } };
  const bump = 'build(deps): bump flate2 from 1.1.9 to 1.1.10';

  it.each([
    ['a person named like the configured bot', { login: 'thrum', type: 'User' }, undefined],
    ['the bot login with a User type', { login: 'thrum[bot]', type: 'User' }, undefined],
    ['a sender without a type', { login: 'thrum[bot]' }, undefined],
    ['Dependabot\'s login with a User type', { login: 'dependabot[bot]', type: 'User' }, bump]
  ])('%s does not arm auto-merge', async (_n, sender, title) => {
    const h = handlersFor(CONFIG);
    const ctx = pr(sender, title);
    await h['pull_request.opened'](ctx);
    expect(ctx.octokit.graphql).not.toHaveBeenCalled();
  });

  it.each([
    ['the configured App', { login: 'thrum[bot]', type: 'Bot' }, undefined],
    ['Dependabot', { login: 'dependabot[bot]', type: 'Bot' }, bump]
  ])('%s arms auto-merge', async (_n, sender, title) => {
    const h = handlersFor(CONFIG);
    const ctx = pr(sender, title);
    await h['pull_request.opened'](ctx);
    expect(ctx.octokit.graphql).toHaveBeenCalledTimes(1);
  });
});
