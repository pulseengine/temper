// jest.mock() calls are hoisted by babel above all other code, so factories
// must be self-contained.  Variables referenced inside factories MUST be
// prefixed with "mock" (case-insensitive).

jest.mock('../../src/repository.js', () => ({
  configureRepository: jest.fn()
}));

jest.mock('../../src/organization.js', () => ({
  checkOrganizationMembership: jest.fn(),
  synchronizeAllRepositories: jest.fn(),
  generateOrganizationAnalysisReport: jest.fn()
}));

jest.mock('../../src/reporting.js', () => ({
  generateConfigurationReport: jest.fn()
}));

jest.mock('../../src/dependabot.js', () => ({
  checkDependabotConfiguration: jest.fn(),
  checkExistingDependabotConfig: jest.fn(),
  extractLabelsFromConfig: jest.fn().mockReturnValue([]),
  fixDependabotPRLabels: jest.fn(),
  generateDependabotConfig: jest.fn(),
  applyDependabotConfig: jest.fn()
}));

jest.mock('../../src/labels.js', () => ({
  ensureLabelsExist: jest.fn().mockResolvedValue(undefined),
  synchronizeIssueLabels: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('../../src/merge-strategy.js', () => ({
  handleSignedCommitMerge: jest.fn(),
  checkPRMergeStrategy: jest.fn()
}));

jest.mock('../../src/ai-review.js', () => ({
  // the real predicate, so the gate under test is the shipped one
  isReviewEnabled: jest.requireActual('../../src/ai-review.js').isReviewEnabled,
  reviewStatus: jest.requireActual('../../src/ai-review.js').reviewStatus,
  reviewPullRequest: jest.fn(),
  updateReviewStatus: jest.fn()
}));

jest.mock('../../src/idempotency.js', () => ({
  isProcessed: jest.fn(),
  markProcessed: jest.fn()
}));

jest.mock('../../src/queue.js', () => ({
  defaultQueue: { stats: jest.fn().mockReturnValue({ pending: 0, active: 0, completed: 0, failed: 0 }) }
}));

jest.mock('../../src/middleware.js', () => ({
  applySecurityMiddleware: jest.fn()
}));

jest.mock('../../src/task-store.js', () => ({
  initTaskStore: jest.fn()
}));

jest.mock('../../src/scheduler.js', () => ({
  createScheduler: jest.fn()
}));

jest.mock('../../src/logger.js', () => {
  const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return {
    getLogger: jest.fn(() => mockLogger),
    setLogger: jest.fn()
  };
});

import { registerApp, mapLegacyEnvVars } from '../../src/app.js';
import { _setConfigForTesting } from '../../src/config.js';
import { configureRepository } from '../../src/repository.js';
import {
  checkOrganizationMembership,
  synchronizeAllRepositories,
  generateOrganizationAnalysisReport
} from '../../src/organization.js';
import { generateConfigurationReport } from '../../src/reporting.js';
import {
  checkDependabotConfiguration,
  checkExistingDependabotConfig,
  fixDependabotPRLabels,
  generateDependabotConfig,
  applyDependabotConfig
} from '../../src/dependabot.js';
import { handleSignedCommitMerge, checkPRMergeStrategy } from '../../src/merge-strategy.js';
import { reviewPullRequest } from '../../src/ai-review.js';
import { isProcessed, markProcessed } from '../../src/idempotency.js';
import { defaultQueue } from '../../src/queue.js';
import { applySecurityMiddleware } from '../../src/middleware.js';
import { getLogger, setLogger } from '../../src/logger.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Commands need a usable allowlist (REQ-022), so the fixtures' senders are on
// one unless a test sets its own. Refusals are tested in authorization.test.js.
function setTestConfig(config) {
  _setConfigForTesting({ allowed_command_users: ['avrabe', 'someuser', 'regularuser'], ...config });
}

/**
 * Register the app, capture the event handlers and route handlers, and return
 * them for the tests to invoke directly.
 */
function setupApp(options = {}) {
  const handlers = {};
  let errorHandler = null;
  const app = {
    on: jest.fn((event, handler) => { handlers[event] = handler; }),
    onError: jest.fn((handler) => { errorHandler = handler; })
  };
  const routeHandlers = {};
  const mockRouter = {
    get: jest.fn((path, handler) => { routeHandlers[path] = handler; }),
    use: jest.fn()
  };

  // Support three modes:
  // 1. getRouter (legacy/Express) - default
  // 2. addHandler (Probot v14 raw HTTP handlers)
  // 3. skipRouter - no routing at all
  const addedHandlers = [];
  const mockAddHandler = jest.fn((handler) => { addedHandlers.push(handler); });
  let getRouter;
  let secondArg;

  if (options.useAddHandler) {
    secondArg = { addHandler: mockAddHandler };
  } else if (options.skipRouter) {
    secondArg = undefined;
  } else {
    getRouter = jest.fn().mockReturnValue(mockRouter);
    secondArg = { getRouter };
  }

  registerApp(app, secondArg);

  return { app, handlers, errorHandler, routeHandlers, mockRouter, getRouter, addedHandlers, mockAddHandler };
}

function createMockOctokit() {
  // Production code now goes through octokit.request() for all issue ops via
  // the issueOps helper (was octokit.issues.X — that namespace turned out to
  // be undefined at runtime for both pull_request.opened and
  // issue_comment.created in Probot v14). Existing assertions still target
  // .issues.X jest.fn()s; route the request mock into them by route so
  // assertions keep working unchanged.
  const issuesCreate = jest.fn().mockResolvedValue({ data: { number: 42 } });
  const issuesCreateComment = jest.fn().mockResolvedValue({ data: { id: 100 } });
  const issuesUpdateComment = jest.fn().mockResolvedValue({});
  const issuesDeleteComment = jest.fn().mockResolvedValue({});

  // Production now uses `.request()` for `repos.getBranch` too (PR fixing
  // Bug #16 — `app.js:268` was on `context.octokit.repos.getBranch` which
  // shares the PR-#22 failure mode). Route GET branches into a namespaced
  // mock so existing `octokit.repos.getBranch.mockX` test calls still work.
  const reposGetBranch = jest.fn().mockResolvedValue({ data: { name: 'main' } });

  const routeDispatch = {
    'POST /repos/{owner}/{repo}/issues': issuesCreate,
    'POST /repos/{owner}/{repo}/issues/{issue_number}/comments': issuesCreateComment,
    'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}': issuesUpdateComment,
    'DELETE /repos/{owner}/{repo}/issues/comments/{comment_id}': issuesDeleteComment,
    'GET /repos/{owner}/{repo}/branches/{branch}': reposGetBranch
  };

  const request = jest.fn((route, params) => {
    const dispatch = routeDispatch[route];
    if (dispatch) return dispatch(params);
    return Promise.resolve({ status: 200, data: {} });
  });

  return {
    issues: {
      create: issuesCreate,
      createComment: issuesCreateComment,
      updateComment: issuesUpdateComment,
      deleteComment: issuesDeleteComment
    },
    repos: {
      getBranch: reposGetBranch
    },
    request
  };
}

function createRepoCreatedContext(overrides = {}) {
  const octokit = createMockOctokit();
  return {
    id: overrides.id ?? 'delivery-1',
    log: overrides.log ?? { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    octokit,
    payload: {
      repository: {
        full_name: 'pulseengine/test-repo',
        name: 'test-repo',
        has_issues: true,
        default_branch: 'main',
        owner: { login: 'pulseengine' },
        ...(overrides.repository || {})
      },
      organization: { login: 'pulseengine', ...(overrides.organization || {}) }
    },
    ...overrides
  };
}

function createIssueCommentContext(command, overrides = {}) {
  const octokit = createMockOctokit();
  return {
    id: overrides.id ?? 'delivery-2',
    log: overrides.log ?? { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    octokit,
    payload: {
      comment: { body: command },
      repository: {
        full_name: 'myorg/myrepo',
        name: 'myrepo',
        owner: { login: 'myorg' }
      },
      sender: { login: 'someuser', ...(overrides.sender || {}) },
      issue: { number: 7, ...(overrides.issue || {}) }
    },
    ...overrides
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('app', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Reset mock implementations to safe defaults so mockRejectedValue from
    // a previous test does not leak.
    isProcessed.mockReturnValue(false);
    markProcessed.mockReturnValue(undefined);
    configureRepository.mockResolvedValue({ success: true });
    checkOrganizationMembership.mockResolvedValue(true);
    synchronizeAllRepositories.mockResolvedValue({ success: true, repositoriesProcessed: 5 });
    generateOrganizationAnalysisReport.mockResolvedValue('# Analysis Report');
    generateConfigurationReport.mockResolvedValue('# Config Report');
    checkDependabotConfiguration.mockResolvedValue('# Dependabot Report');
    checkExistingDependabotConfig.mockResolvedValue({ labelIssues: [] });
    fixDependabotPRLabels.mockResolvedValue({ success: true, fixedIssues: 0 });
    handleSignedCommitMerge.mockResolvedValue({ success: true, action: 'no_change_needed', message: 'ok' });
    checkPRMergeStrategy.mockResolvedValue({
      prTitle: 'My PR',
      baseBranch: 'main',
      hasSignedCommits: false,
      currentMergeStrategy: { allowMergeCommit: false, allowSquashMerge: false, allowRebaseMerge: true },
      commitCount: 2,
      signedCommitCount: 0
    });
    reviewPullRequest.mockResolvedValue({ success: true });
    setTestConfig({});
  });

  afterEach(() => {
    setTestConfig({});
  });

  // =========================================================================
  // pull_request.opened — Dependabot auto-merge is gated on semver (temper#71)
  // =========================================================================
  // rivet: verifies VER-040
  // rivet: verifies VER-042
  describe('pull_request.opened Dependabot auto-merge', () => {
    const REQUIRED_RULES = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci' }] } }];
    function prOpenedContext({ sender, title, body = '', files = [{ filename: 'Cargo.lock' }], filesError = null, changedFiles,
      repoName = 'varve', branch = { name: 'main' }, rules = REQUIRED_RULES, branchError = null, rulesError = null }) {
      const octokit = createMockOctokit();
      // The handler arms auto-merge through a GraphQL mutation; record it.
      octokit.graphql = jest.fn().mockResolvedValue({});
      const base = octokit.request;
      octokit.request = jest.fn((route, params) => {
        if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}/files') {
          if (filesError) return Promise.reject(filesError);
          return Promise.resolve({ status: 200, data: files.slice((params.page - 1) * 100, params.page * 100) });
        }
        if (route === 'GET /repos/{owner}/{repo}/branches/{branch}') {
          return branchError ? Promise.reject(branchError) : Promise.resolve({ status: 200, data: branch });
        }
        if (route === 'GET /repos/{owner}/{repo}/rules/branches/{branch}') {
          return rulesError ? Promise.reject(rulesError) : Promise.resolve({ status: 200, data: rules });
        }
        return base(route, params);
      });
      return {
        id: 'delivery-pr-1',
        log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        octokit,
        payload: {
          pull_request: { number: 157, node_id: 'PR_node', title, body, changed_files: changedFiles, base: { ref: 'main' } },
          repository: {
            name: repoName,
            default_branch: 'main',
            owner: { login: 'pulseengine' }
          },
          sender: { login: sender, type: sender.endsWith('[bot]') ? 'Bot' : 'User' }
        }
      };
    }

    beforeEach(() => {
      setTestConfig({
        auto_merge: { enabled: true, on_dependabot: true, on_bot_users: ['thrum'], merge_method: 'squash' }
      });
    });

    it('arms auto-merge for a non-breaking Dependabot update', async () => {
      const { handlers } = setupApp();
      const ctx = prOpenedContext({
        sender: 'dependabot[bot]',
        title: 'build(deps): bump flate2 from 1.1.9 to 1.1.10'
      });
      await handlers['pull_request.opened'](ctx);
      expect(ctx.octokit.graphql).toHaveBeenCalledTimes(1);
      expect(ctx.octokit.graphql.mock.calls[0][0]).toContain('enablePullRequestAutoMerge');
    });

    it('does NOT arm auto-merge for a breaking Dependabot update, and says why', async () => {
      const { handlers } = setupApp();
      const ctx = prOpenedContext({
        sender: 'dependabot[bot]',
        title: 'build(deps): bump sigstore/cosign-installer from 3.9.1 to 4.1.2'
      });
      await handlers['pull_request.opened'](ctx);

      expect(ctx.octokit.graphql).not.toHaveBeenCalled();

      // Asserted on the ROUTE, not on octokit.issues.createComment: under
      // Probot v14 that namespace is undefined for pull_request.opened, so a
      // call through it throws, is swallowed, and the explanation silently
      // never posts. The route is what production actually uses.
      const commentCalls = ctx.octokit.request.mock.calls.filter(
        ([route]) => route === 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments'
      );
      expect(commentCalls).toHaveLength(1);
      expect(commentCalls[0][1].issue_number).toBe(157);
      expect(commentCalls[0][1].body).toMatch(/did not enable auto-merge/);
      expect(commentCalls[0][1].body).toContain('sigstore/cosign-installer');
    });

    it('does NOT arm a grouped PR that carries one breaking update', async () => {
      const { handlers } = setupApp();
      const ctx = prOpenedContext({
        sender: 'dependabot[bot]',
        title: 'chore(deps): Bump the wasmtime group across 1 directory with 2 updates',
        body: 'Updates `wasmtime` from 47.0.3 to 48.0.1\nUpdates `wasmtime-wasi` from 47.0.3 to 48.0.1'
      });
      await handlers['pull_request.opened'](ctx);
      expect(ctx.octokit.graphql).not.toHaveBeenCalled();
    });

    it('leaves configured bot users on their existing policy', async () => {
      // The decision was about Dependabot majors. A configured bot is not
      // Dependabot, and a title that happens to look like a major must not
      // change how it is treated.
      const { handlers } = setupApp();
      const ctx = prOpenedContext({
        sender: 'thrum[bot]',
        title: 'bump something from 1.0.0 to 2.0.0'
      });
      await handlers['pull_request.opened'](ctx);
      expect(ctx.octokit.graphql).toHaveBeenCalledTimes(1);
    });

    const comments = (ctx) => ctx.octokit.request.mock.calls.filter(
      ([route]) => route === 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments'
    );

    it('does NOT arm a non-breaking grouped actions PR that changes release.yml, and says why (relay#726)', async () => {
      const { handlers } = setupApp();
      const ctx = prOpenedContext({
        sender: 'dependabot[bot]',
        title: 'build(deps): bump the actions-minor-patch group with 2 updates',
        body: 'Updates `actions/cache` from 4.2.0 to 4.2.3',
        files: [{ filename: '.github/workflows/ci.yml' }, { filename: '.github/workflows/release.yml' }]
      });
      await handlers['pull_request.opened'](ctx);
      expect(ctx.octokit.graphql).not.toHaveBeenCalled();
      expect(comments(ctx)).toHaveLength(1);
      expect(comments(ctx)[0][1].body).toContain('.github/workflows/release.yml');
      expect(comments(ctx)[0][1].body).not.toContain('ci.yml');
    });

    it('does NOT arm a configured bot user PR that changes a release workflow', async () => {
      const { handlers } = setupApp();
      const ctx = prOpenedContext({
        sender: 'thrum[bot]', title: 'ci: tidy', files: [{ filename: '.github/workflows/release-npm.yml' }]
      });
      await handlers['pull_request.opened'](ctx);
      expect(ctx.octokit.graphql).not.toHaveBeenCalled();
    });

    it('finds a release workflow past the first page and as a rename source', async () => {
      const { handlers } = setupApp();
      const many = Array.from({ length: 100 }, (_, i) => ({ filename: `src/f${i}.rs` }));
      const ctx = prOpenedContext({
        sender: 'dependabot[bot]',
        title: 'build(deps): bump flate2 from 1.1.9 to 1.1.10',
        files: [...many, { filename: '.github/workflows/publish.yml', previous_filename: '.github/workflows/release.yml' }]
      });
      await handlers['pull_request.opened'](ctx);
      expect(ctx.octokit.graphql).not.toHaveBeenCalled();
    });

    it('matches release workflows case-insensitively', async () => {
      const { handlers } = setupApp();
      const ctx = prOpenedContext({
        sender: 'dependabot[bot]',
        title: 'build(deps): bump flate2 from 1.1.9 to 1.1.10',
        files: [{ filename: '.github/workflows/Release.YML' }]
      });
      await handlers['pull_request.opened'](ctx);
      expect(ctx.octokit.graphql).not.toHaveBeenCalled();
    });

    it('does NOT arm when the listed files are fewer than changed_files', async () => {
      const { handlers } = setupApp();
      const ctx = prOpenedContext({
        sender: 'dependabot[bot]',
        title: 'build(deps): bump flate2 from 1.1.9 to 1.1.10',
        changedFiles: 2
      });
      await handlers['pull_request.opened'](ctx);
      expect(ctx.octokit.graphql).not.toHaveBeenCalled();
      expect(comments(ctx)[0][1].body).toMatch(/could not all be read/);
    });

    it('does NOT arm a PR whose file list reaches GitHub\'s 3000-file cap', async () => {
      const { handlers } = setupApp();
      const ctx = prOpenedContext({
        sender: 'dependabot[bot]',
        title: 'build(deps): bump flate2 from 1.1.9 to 1.1.10',
        files: Array.from({ length: 3000 }, (_, i) => ({ filename: `src/f${i}.rs` }))
      });
      await handlers['pull_request.opened'](ctx);
      expect(ctx.octokit.graphql).not.toHaveBeenCalled();
    });

    it('arms when the listed files match changed_files', async () => {
      const { handlers } = setupApp();
      const ctx = prOpenedContext({
        sender: 'dependabot[bot]',
        title: 'build(deps): bump flate2 from 1.1.9 to 1.1.10',
        changedFiles: 1
      });
      await handlers['pull_request.opened'](ctx);
      expect(ctx.octokit.graphql).toHaveBeenCalledTimes(1);
    });

    it('does NOT arm when the file list cannot be read (fails closed)', async () => {
      const { handlers } = setupApp();
      const ctx = prOpenedContext({
        sender: 'dependabot[bot]',
        title: 'build(deps): bump flate2 from 1.1.9 to 1.1.10',
        filesError: Object.assign(new Error('Server Error'), { status: 502 })
      });
      await handlers['pull_request.opened'](ctx);
      expect(ctx.octokit.graphql).not.toHaveBeenCalled();
      expect(comments(ctx)[0][1].body).toMatch(/could not all be read/);
    });

    it('still arms when only other workflows change (release-like names outside .github/workflows do not match)', async () => {
      const { handlers } = setupApp();
      const ctx = prOpenedContext({
        sender: 'dependabot[bot]',
        title: 'build(deps): bump flate2 from 1.1.9 to 1.1.10',
        files: [{ filename: '.github/workflows/ci.yml' }, { filename: 'docs/release.yml' }, { filename: '.github/workflows/sub/release.yml' }, { filename: '.github/workflows/release/notes.yml' }]
      });
      await handlers['pull_request.opened'](ctx);
      expect(ctx.octokit.graphql).toHaveBeenCalledTimes(1);
    });

    const bump = 'build(deps): bump flate2 from 1.1.9 to 1.1.10';

    it('arms nothing and posts nothing in a repo listed in skip_repos', async () => {
      setTestConfig({
        auto_merge: { enabled: true, on_dependabot: true, on_bot_users: ['thrum'], merge_method: 'squash', skip_repos: ['rivet', 'varve'] }
      });
      const { handlers } = setupApp();
      for (const [sender, title] of [['dependabot[bot]', bump], ['dependabot[bot]', 'build(deps): bump x from 1.0.0 to 2.0.0'], ['thrum[bot]', 'chore: sync']]) {
        const ctx = prOpenedContext({ sender, title });
        await handlers['pull_request.opened'](ctx);
        expect(ctx.octokit.graphql).not.toHaveBeenCalled();
        expect(comments(ctx)).toHaveLength(0);
      }
    });

    it('still arms in a repo not listed in skip_repos', async () => {
      setTestConfig({
        auto_merge: { enabled: true, on_dependabot: true, merge_method: 'squash', skip_repos: ['rivet'] }
      });
      const { handlers } = setupApp();
      const ctx = prOpenedContext({ sender: 'dependabot[bot]', title: bump });
      await handlers['pull_request.opened'](ctx);
      expect(ctx.octokit.graphql).toHaveBeenCalledTimes(1);
    });

    it('does NOT arm on a branch with no required status checks, and says why', async () => {
      const { handlers } = setupApp();
      const ctx = prOpenedContext({ sender: 'dependabot[bot]', title: bump, rules: [{ type: 'deletion' }] });
      await handlers['pull_request.opened'](ctx);
      expect(ctx.octokit.graphql).not.toHaveBeenCalled();
      expect(comments(ctx)[0][1].body).toMatch(/`main` has no required status checks/);
    });

    it('does NOT arm when a required_status_checks rule lists no checks', async () => {
      const { handlers } = setupApp();
      const ctx = prOpenedContext({ sender: 'thrum[bot]', title: 'chore: sync',
        rules: [{ type: 'required_status_checks', parameters: { required_status_checks: [] } }] });
      await handlers['pull_request.opened'](ctx);
      expect(ctx.octokit.graphql).not.toHaveBeenCalled();
    });

    it('arms when classic protection alone requires a check', async () => {
      const { handlers } = setupApp();
      const ctx = prOpenedContext({ sender: 'dependabot[bot]', title: bump, rules: [],
        branch: { name: 'main', protection: { required_status_checks: { contexts: ['ci'], checks: [] } } } });
      await handlers['pull_request.opened'](ctx);
      expect(ctx.octokit.graphql).toHaveBeenCalledTimes(1);
    });

    it('arms when classic protection requires a check by app (checks only)', async () => {
      const { handlers } = setupApp();
      const ctx = prOpenedContext({ sender: 'dependabot[bot]', title: bump, rules: [],
        branch: { name: 'main', protection: { required_status_checks: { contexts: [], checks: [{ context: 'ci', app_id: 15368 }] } } } });
      await handlers['pull_request.opened'](ctx);
      expect(ctx.octokit.graphql).toHaveBeenCalledTimes(1);
    });

    it('does NOT arm when the branch protection cannot be read (fails closed)', async () => {
      const { handlers } = setupApp();
      const ctx = prOpenedContext({ sender: 'dependabot[bot]', title: bump,
        branchError: Object.assign(new Error('Server Error'), { status: 502 }) });
      await handlers['pull_request.opened'](ctx);
      expect(ctx.octokit.graphql).not.toHaveBeenCalled();
      expect(comments(ctx)[0][1].body).toMatch(/required checks of `main` could not be read/);
    });

    it('does NOT arm when the branch rules cannot be read (fails closed)', async () => {
      const { handlers } = setupApp();
      const ctx = prOpenedContext({ sender: 'dependabot[bot]', title: bump,
        rulesError: Object.assign(new Error('Forbidden'), { status: 403 }) });
      await handlers['pull_request.opened'](ctx);
      expect(ctx.octokit.graphql).not.toHaveBeenCalled();
      expect(comments(ctx)[0][1].body).toMatch(/could not be read/);
    });

    it('does NOT arm when the rules answer is not a list (fails closed)', async () => {
      const { handlers } = setupApp();
      const ctx = prOpenedContext({ sender: 'dependabot[bot]', title: bump, rules: {} });
      await handlers['pull_request.opened'](ctx);
      expect(ctx.octokit.graphql).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // chatops_repo enforcement — slash commands only honoured in admin repo
  // =========================================================================
  describe('issue_comment.created chatops_repo gate', () => {
    function ctx(repoFullName, body) {
      const [o, r] = repoFullName.split('/');
      const octokit = createMockOctokit();
      return {
        id: 'delivery-chatops',
        log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        octokit,
        payload: {
          comment: { body },
          repository: { full_name: repoFullName, name: r, owner: { login: o } },
          sender: { login: 'avrabe' },
          issue: { number: 1 }
        }
      };
    }

    it('honours commands from the designated chatops repo', async () => {
      setTestConfig({
        chatops_repo: { enabled: true, repo: 'pulseengine/temper-ops' },
        allowed_command_users: ['avrabe']
      });
      const { handlers } = setupApp();
      configureRepository.mockResolvedValue({ success: true });

      await handlers['issue_comment.created'](ctx('pulseengine/temper-ops', '/configure-repo'));

      expect(configureRepository).toHaveBeenCalled();
    });

    it('silently ignores slash commands from any other repo', async () => {
      setTestConfig({
        chatops_repo: { enabled: true, repo: 'pulseengine/temper-ops' },
        allowed_command_users: ['avrabe']
      });
      const { handlers } = setupApp();

      const c = ctx('pulseengine/some-public-repo', '/configure-repo');
      await handlers['issue_comment.created'](c);

      expect(configureRepository).not.toHaveBeenCalled();
      // Critically: no comment posted back. Silence in public repos.
      expect(c.octokit.issues.createComment).not.toHaveBeenCalled();
    });

    it('does not gate non-command comments (only / triggers are gated)', async () => {
      setTestConfig({
        chatops_repo: { enabled: true, repo: 'pulseengine/temper-ops' }
      });
      const { handlers } = setupApp();

      const c = ctx('pulseengine/some-public-repo', 'just chatting, no command');
      await handlers['issue_comment.created'](c);
      // Plain comments from any repo are still silently dropped (no command
      // matched), and no error is raised.
      expect(c.octokit.issues.createComment).not.toHaveBeenCalled();
    });

    it('falls back to honouring all repos when chatops_repo is disabled (legacy default)', async () => {
      setTestConfig({
        allowed_command_users: ['avrabe']
      });
      const { handlers } = setupApp();
      configureRepository.mockResolvedValue({ success: true });

      await handlers['issue_comment.created'](ctx('pulseengine/anywhere', '/configure-repo'));
      expect(configureRepository).toHaveBeenCalled();
    });
  });

  // =========================================================================
  // issues.opened — controller repo / issue-driven provisioning
  // =========================================================================
  // rivet: verifies VER-009
  describe('issues.opened (controller-repo provisioning)', () => {
    function createIssueOpenedContext(overrides = {}) {
      const octokit = createMockOctokit();
      return {
        id: overrides.id ?? 'delivery-issues-1',
        log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        octokit,
        payload: {
          issue: {
            number: 42,
            body:
              '### Repository name\n\nnew-svc\n\n' +
              '### Visibility\n\nprivate\n\n' +
              '### Description\n\nA new service\n',
            labels: [{ name: 'repo-request' }],
            ...(overrides.issue || {})
          },
          repository: {
            full_name: 'pulseengine/repo-requests',
            name: 'repo-requests',
            owner: { login: 'pulseengine' },
            ...(overrides.repository || {})
          },
          sender: { login: 'avrabe', ...(overrides.sender || {}) },
          ...(overrides.payload || {})
        }
      };
    }

    beforeEach(() => {
      // Bug #4 added an org-membership gate before provisioning.
      // Tests below assume the sender IS a member (true).
      checkOrganizationMembership.mockResolvedValue(true);
    });

    it('ignores issues when controller_repo is disabled', async () => {
      setTestConfig({});
      const { handlers } = setupApp();
      const context = createIssueOpenedContext();
      await handlers['issues.opened'](context);
      expect(context.octokit.issues.createComment).not.toHaveBeenCalled();
    });

    it('ignores issues filed in a non-controller repo', async () => {
      setTestConfig({
        controller_repo: { enabled: true, repo: 'pulseengine/repo-requests', label: 'repo-request' }
      });
      const { handlers } = setupApp();
      const context = createIssueOpenedContext({
        repository: { full_name: 'pulseengine/some-other-repo', name: 'some-other-repo' }
      });
      await handlers['issues.opened'](context);
      expect(context.octokit.issues.createComment).not.toHaveBeenCalled();
    });

    it('ignores issues that lack the configured label', async () => {
      setTestConfig({
        controller_repo: { enabled: true, repo: 'pulseengine/repo-requests', label: 'repo-request' }
      });
      const { handlers } = setupApp();
      const context = createIssueOpenedContext({ issue: { labels: [{ name: 'bug' }] } });
      await handlers['issues.opened'](context);
      expect(context.octokit.issues.createComment).not.toHaveBeenCalled();
    });

    it('rejects invalid form bodies with a comment', async () => {
      setTestConfig({
        controller_repo: { enabled: true, repo: 'pulseengine/repo-requests', label: 'repo-request' }
      });
      const { handlers } = setupApp();
      const context = createIssueOpenedContext({
        issue: { body: '### Repository name\n\n' /* missing */, labels: [{ name: 'repo-request' }] }
      });
      await handlers['issues.opened'](context);
      const body = context.octokit.issues.createComment.mock.calls[0][0].body;
      expect(body).toMatch(/rejected/i);
    });

    it('warns when task store is unavailable (instead of silently dropping the request)', async () => {
      setTestConfig({
        controller_repo: { enabled: true, repo: 'pulseengine/repo-requests', label: 'repo-request' }
      });
      const { handlers } = setupApp();
      const context = createIssueOpenedContext();
      await handlers['issues.opened'](context);
      const body = context.octokit.issues.createComment.mock.calls[0][0].body;
      expect(body).toMatch(/task store offline/i);
    });

    // Bug #6: a reply that throws must still mark the delivery, or a Probot
    // redelivery posts it again.
    it('marks the delivery processed even when a reply throws', async () => {
      setTestConfig({
        controller_repo: { enabled: true, repo: 'pulseengine/repo-requests', label: 'repo-request' }
      });
      const { handlers } = setupApp();
      const context = createIssueOpenedContext();
      context.octokit.issues.createComment.mockRejectedValue(new Error('GitHub 503'));
      context.octokit.request.mockRejectedValue(new Error('GitHub 503'));

      await expect(handlers['issues.opened'](context)).resolves.toBeUndefined();
      expect(markProcessed).toHaveBeenCalledWith('delivery-issues-1');
    });

    // Bug #4 — auth gate before provisioning
    it('rejects sender not in allowed_command_users with a comment', async () => {
      setTestConfig({
        allowed_command_users: ['avrabe'],
        controller_repo: { enabled: true, repo: 'pulseengine/repo-requests', label: 'repo-request' }
      });
      const { handlers } = setupApp();
      const context = createIssueOpenedContext({
        sender: { login: 'random-stranger' }
      });
      await handlers['issues.opened'](context);
      const body = context.octokit.issues.createComment.mock.calls[0][0].body;
      expect(body).toMatch(/not authorised/i);
      // Critically: did NOT proceed to enqueue / post "Request accepted"
      expect(body).not.toMatch(/Request accepted/i);
    });

    it('rejects sender who fails the org-membership check', async () => {
      setTestConfig({
        controller_repo: { enabled: true, repo: 'pulseengine/repo-requests', label: 'repo-request' }
      });
      checkOrganizationMembership.mockResolvedValue(false);
      const { handlers } = setupApp();
      const context = createIssueOpenedContext();
      await handlers['issues.opened'](context);
      const body = context.octokit.issues.createComment.mock.calls[0][0].body;
      expect(body).toMatch(/must be a member/i);
    });
  });

  // =========================================================================
  // issues.opened — chatops_repo issue forms
  // =========================================================================
  describe('chatops issue forms (issues.opened in chatops_repo)', () => {
    function ctx(label, body = '', overrides = {}) {
      const octokit = createMockOctokit();
      return {
        id: 'delivery-chatops-form',
        log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        octokit,
        payload: {
          issue: {
            number: 5,
            body,
            labels: label ? [{ name: label }] : [],
            ...(overrides.issue || {})
          },
          repository: {
            full_name: 'pulseengine/temper-ops',
            name: 'temper-ops',
            owner: { login: 'pulseengine' }
          },
          sender: { login: 'avrabe', ...(overrides.sender || {}) }
        }
      };
    }

    beforeEach(() => {
      setTestConfig({
        organization: 'pulseengine',
        chatops_repo: { enabled: true, repo: 'pulseengine/temper-ops' },
        allowed_command_users: ['avrabe']
      });
    });

    it('chatops:sync-all-repos triggers org-wide sync, replies, closes issue', async () => {
      synchronizeAllRepositories.mockResolvedValue({ success: true, repositoriesProcessed: 13 });
      const { handlers } = setupApp();
      const c = ctx('chatops:sync-all-repos');

      await handlers['issues.opened'](c);

      expect(synchronizeAllRepositories).toHaveBeenCalledWith(c.octokit, 'pulseengine');
      // Two comments: starting + result
      expect(c.octokit.issues.createComment).toHaveBeenCalledTimes(2);
      // Closed via PATCH route
      expect(c.octokit.request).toHaveBeenCalledWith(
        'PATCH /repos/{owner}/{repo}/issues/{issue_number}',
        expect.objectContaining({ state: 'closed' })
      );
    });

    it('chatops:configure-repo parses Repository field, calls configureRepository', async () => {
      configureRepository.mockResolvedValue({ success: true });
      const { handlers } = setupApp();
      const body = '### Repository\n\npulseengine/spar';
      const c = ctx('chatops:configure-repo', body);

      await handlers['issues.opened'](c);

      // 1st request = GET repo (resolves repoData), 2nd = close issue PATCH
      expect(c.octokit.request).toHaveBeenCalledWith(
        'GET /repos/{owner}/{repo}',
        expect.objectContaining({ owner: 'pulseengine', repo: 'spar' })
      );
      expect(configureRepository).toHaveBeenCalled();
    });

    it('chatops:configure-repo rejects when Repository field is missing', async () => {
      const { handlers } = setupApp();
      const c = ctx('chatops:configure-repo', '### Some other field\n\nx');

      await handlers['issues.opened'](c);

      expect(configureRepository).not.toHaveBeenCalled();
      const body = c.octokit.issues.createComment.mock.calls[0][0].body;
      expect(body).toMatch(/Missing field/i);
    });

    it('chatops:analyze-org generates report as a separate issue', async () => {
      generateOrganizationAnalysisReport.mockResolvedValue('# Analysis');
      const { handlers } = setupApp();
      const c = ctx('chatops:analyze-org');

      await handlers['issues.opened'](c);

      expect(generateOrganizationAnalysisReport).toHaveBeenCalled();
      // Created a new analysis report issue (not just a comment)
      expect(c.octokit.issues.create).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringContaining('Organization Analysis Report') })
      );
    });

    it('chatops:review-pr requires Repository AND PR number', async () => {
      reviewPullRequest.mockResolvedValue({ success: true });
      const { handlers } = setupApp();
      const body = '### Repository\n\npulseengine/rivet\n\n### PR number\n\n213';
      const c = ctx('chatops:review-pr', body);

      await handlers['issues.opened'](c);

      expect(reviewPullRequest).toHaveBeenCalledWith(c.octokit, 'pulseengine', 'rivet', 213);
    });

    it('rejects ChatOps from a non-allowed user', async () => {
      setTestConfig({
        organization: 'pulseengine',
        chatops_repo: { enabled: true, repo: 'pulseengine/temper-ops' },
        allowed_command_users: ['someone-else']
      });
      const { handlers } = setupApp();
      const c = ctx('chatops:sync-all-repos');

      await handlers['issues.opened'](c);

      expect(synchronizeAllRepositories).not.toHaveBeenCalled();
      const body = c.octokit.issues.createComment.mock.calls[0][0].body;
      expect(body).toMatch(/not authorised/i);
    });

    it('falls through to controller_repo provisioning when no chatops label', async () => {
      setTestConfig({
        organization: 'pulseengine',
        chatops_repo: { enabled: true, repo: 'pulseengine/temper-ops' },
        controller_repo: { enabled: true, repo: 'pulseengine/temper-ops', label: 'repo-request' }
      });
      const { handlers } = setupApp();
      const c = ctx('repo-request', '### Repository name\n\nnew-svc\n\n### Visibility\n\nprivate');

      await handlers['issues.opened'](c);

      // Provisioning path was reached. In the test env getEnqueueTask returns
      // null (no SQLite store), so the bot posts the offline-fallback message;
      // in production it would be "Request accepted...". Either confirms the
      // controller_repo handler ran (i.e., we fell through past chatops_repo).
      const body = c.octokit.issues.createComment.mock.calls[0][0].body;
      expect(body).toMatch(/Request accepted|task store offline/i);
    });
  });

  // =========================================================================
  // mapLegacyEnvVars
  // =========================================================================
  describe('mapLegacyEnvVars', () => {
    const origEnv = { ...process.env };
    afterEach(() => {
      process.env = { ...origEnv };
    });

    it('maps GITHUB_APP_ID to APP_ID', () => {
      process.env.GITHUB_APP_ID = '12345';
      delete process.env.APP_ID;
      mapLegacyEnvVars();
      expect(process.env.APP_ID).toBe('12345');
    });

    it('does not overwrite existing APP_ID', () => {
      process.env.GITHUB_APP_ID = '12345';
      process.env.APP_ID = '99999';
      mapLegacyEnvVars();
      expect(process.env.APP_ID).toBe('99999');
    });

    it('maps GITHUB_PRIVATE_KEY to PRIVATE_KEY', () => {
      process.env.GITHUB_PRIVATE_KEY = 'secret-key';
      delete process.env.PRIVATE_KEY;
      mapLegacyEnvVars();
      expect(process.env.PRIVATE_KEY).toBe('secret-key');
    });

    it('does not overwrite existing PRIVATE_KEY', () => {
      process.env.GITHUB_PRIVATE_KEY = 'new-key';
      process.env.PRIVATE_KEY = 'old-key';
      mapLegacyEnvVars();
      expect(process.env.PRIVATE_KEY).toBe('old-key');
    });

    it('maps GITHUB_WEBHOOK_SECRET to WEBHOOK_SECRET', () => {
      process.env.GITHUB_WEBHOOK_SECRET = 'my-secret';
      delete process.env.WEBHOOK_SECRET;
      mapLegacyEnvVars();
      expect(process.env.WEBHOOK_SECRET).toBe('my-secret');
    });

    it('does not overwrite existing WEBHOOK_SECRET', () => {
      process.env.GITHUB_WEBHOOK_SECRET = 'new-secret';
      process.env.WEBHOOK_SECRET = 'old-secret';
      mapLegacyEnvVars();
      expect(process.env.WEBHOOK_SECRET).toBe('old-secret');
    });

    it('sets default WEBHOOK_PATH', () => {
      delete process.env.WEBHOOK_PATH;
      mapLegacyEnvVars();
      expect(process.env.WEBHOOK_PATH).toBe('/api/github/webhooks');
    });

    it('does not overwrite existing WEBHOOK_PATH', () => {
      process.env.WEBHOOK_PATH = '/custom/path';
      mapLegacyEnvVars();
      expect(process.env.WEBHOOK_PATH).toBe('/custom/path');
    });

    it('does nothing when legacy vars are absent', () => {
      delete process.env.GITHUB_APP_ID;
      delete process.env.GITHUB_PRIVATE_KEY;
      delete process.env.GITHUB_WEBHOOK_SECRET;
      process.env.WEBHOOK_PATH = '/already-set';
      mapLegacyEnvVars();
      expect(process.env.APP_ID).toBeUndefined();
      expect(process.env.PRIVATE_KEY).toBeUndefined();
      expect(process.env.WEBHOOK_SECRET).toBeUndefined();
    });
  });

  // =========================================================================
  // registerApp - wiring
  // =========================================================================
  describe('registerApp', () => {
    it('registers event handlers and routes', () => {
      const { app, getRouter, mockRouter } = setupApp();

      expect(app.on).toHaveBeenCalledWith('repository.created', expect.any(Function));
      expect(app.on).toHaveBeenCalledWith('issue_comment.created', expect.any(Function));
      expect(app.onError).toHaveBeenCalledWith(expect.any(Function));
      expect(getRouter).toHaveBeenCalledWith('/');
      expect(applySecurityMiddleware).toHaveBeenCalledWith(mockRouter);
      expect(mockRouter.get).toHaveBeenCalledWith('/health', expect.any(Function));
      expect(mockRouter.get).toHaveBeenCalledWith('/webhook', expect.any(Function));
    });

    it('works without getRouter option', () => {
      const { app } = setupApp({ skipRouter: true });
      // 8 events: repository.created, issues.opened, issue_comment.created,
      //          pull_request.opened, pull_request.reopened,
      //          pull_request.synchronize, pull_request.closed, push
      expect(app.on).toHaveBeenCalledTimes(8);
      expect(app.onError).toHaveBeenCalledTimes(1);
    });

    it('subscribes to pull_request.opened, .reopened, .synchronize, .closed', () => {
      const { app } = setupApp();
      expect(app.on).toHaveBeenCalledWith('pull_request.opened', expect.any(Function));
      expect(app.on).toHaveBeenCalledWith('pull_request.reopened', expect.any(Function));
      expect(app.on).toHaveBeenCalledWith('pull_request.synchronize', expect.any(Function));
      expect(app.on).toHaveBeenCalledWith('pull_request.closed', expect.any(Function));
    });

    it('pull_request.synchronize re-runs reviewPullRequest when ai_review enabled', async () => {
      setTestConfig({ ai_review: { enabled: true } });
      reviewPullRequest.mockResolvedValue({ success: true });
      const { handlers } = setupApp();

      const octokit = createMockOctokit();
      const context = {
        id: 'delivery-sync-1',
        log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        octokit,
        payload: {
          pull_request: { number: 99, node_id: 'PR_99', user: { login: 'human-author' } },
          repository: {
            name: 'rivet',
            owner: { login: 'pulseengine' },
            default_branch: 'main'
          }
        }
      };

      await handlers['pull_request.synchronize'](context);

      expect(reviewPullRequest).toHaveBeenCalledWith(octokit, 'pulseengine', 'rivet', 99);
    });

    // temper#92: with the model paused, the rivet oracle still reviews; with
    // both off, nothing runs.
    it.each([
      [{ ai_review: { enabled: false }, rivet_oracle: { enabled: true, binary_path: 'data/rivet/rivet' } }, 1],
      [{ ai_review: { enabled: false }, rivet_oracle: { enabled: false, binary_path: 'data/rivet/rivet' } }, 0]
    ])('pull_request.synchronize reviews when only the oracle is on (%j -> %i call)', async (cfg, calls) => {
      setTestConfig(cfg);
      reviewPullRequest.mockClear();
      reviewPullRequest.mockResolvedValue({ success: true });
      const { handlers } = setupApp();
      await handlers['pull_request.synchronize']({
        id: `delivery-oracle-${calls}`,
        log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        octokit: createMockOctokit(),
        payload: {
          pull_request: { number: 98, node_id: 'PR_98', user: { login: 'human-author' } },
          repository: { name: 'rivet', owner: { login: 'pulseengine' }, default_branch: 'main' }
        }
      });
      expect(reviewPullRequest).toHaveBeenCalledTimes(calls);
    });

    // Bug #13: a redelivered PR event must not re-run auto-merge, the AI
    // review or the dependabot enqueue.
    it.each(['pull_request.opened', 'pull_request.reopened', 'pull_request.synchronize'])(
      '%s skips a duplicate delivery and marks a completed one', async (event) => {
        setTestConfig({ ai_review: { enabled: true } });
        reviewPullRequest.mockClear();
        reviewPullRequest.mockResolvedValue({ success: true });
        const { handlers } = setupApp();
        const context = (id) => ({
          id,
          log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
          octokit: createMockOctokit(),
          payload: {
            pull_request: { number: 7, node_id: 'PR_7', user: { login: 'human' } },
            repository: { name: 'rivet', owner: { login: 'pulseengine' }, default_branch: 'main' },
            sender: { login: 'human' }
          }
        });

        isProcessed.mockReturnValue(true);
        await handlers[event](context('delivery-dup'));
        expect(reviewPullRequest).not.toHaveBeenCalled();
        expect(markProcessed).not.toHaveBeenCalled();

        isProcessed.mockReturnValue(false);
        await handlers[event](context('delivery-new'));
        expect(reviewPullRequest).toHaveBeenCalledTimes(1);
        expect(markProcessed).toHaveBeenCalledWith('delivery-new');
      });

    it('pull_request.synchronize skips review for bot-authored PRs', async () => {
      setTestConfig({ ai_review: { enabled: true } });
      reviewPullRequest.mockClear();
      const { handlers } = setupApp();

      const context = {
        id: 'delivery-sync-2',
        log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        octokit: createMockOctokit(),
        payload: {
          pull_request: { number: 100, node_id: 'PR_100', user: { login: 'dependabot[bot]', type: 'Bot' } },
          repository: { name: 'rivet', owner: { login: 'pulseengine' }, default_branch: 'main' }
        }
      };

      await handlers['pull_request.synchronize'](context);

      expect(reviewPullRequest).not.toHaveBeenCalled();
    });

    it('pull_request.reopened runs the same opened path (review + dependabot check)', async () => {
      setTestConfig({ ai_review: { enabled: true } });
      reviewPullRequest.mockClear();
      reviewPullRequest.mockResolvedValue({ success: true });
      const { handlers } = setupApp();

      const octokit = createMockOctokit();
      const context = {
        id: 'delivery-reopen-1',
        log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        octokit,
        payload: {
          pull_request: { number: 50, node_id: 'PR_50', user: { login: 'human' } },
          repository: { name: 'rivet', owner: { login: 'pulseengine' }, default_branch: 'main' },
          sender: { login: 'human' }
        }
      };

      await handlers['pull_request.reopened'](context);

      expect(reviewPullRequest).toHaveBeenCalledWith(octokit, 'pulseengine', 'rivet', 50);
    });

    it('health endpoint returns correct response', () => {
      const { routeHandlers } = setupApp();
      const mockRes = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      routeHandlers['/health']({}, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'healthy', version: expect.any(String) })
      );
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ queue: expect.any(Object) })
      );
    });

it('health endpoint shows the model review as off, with its reason (temper#92)', () => {
  setTestConfig({ ai_review: { enabled: false, off_reason: 'temper#92: no local model met the bar' } });
  const { routeHandlers } = setupApp();
  const mockRes = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  routeHandlers['/health']({}, mockRes);
  const body = mockRes.json.mock.calls[0][0];
  expect(body.review.model).toEqual({ state: 'off', reason: 'temper#92: no local model met the bar' });
  expect(body.review.oracle.state).toBe('off');
  expect(body.status).toBe('healthy');
});

it('health endpoint includes queue stats', () => {
      defaultQueue.stats.mockReturnValue({ pending: 2, active: 1, completed: 10, failed: 1 });
      const { routeHandlers } = setupApp();
      const mockRes = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      routeHandlers['/health']({}, mockRes);

      const response = mockRes.json.mock.calls[0][0];
      expect(response.queue).toEqual({ pending: 2, active: 1, completed: 10, failed: 1 });
    });

    it('webhook endpoint returns correct response', () => {
      const { routeHandlers } = setupApp();
      const mockRes = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      routeHandlers['/webhook']({}, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Webhook endpoint ready',
          events: expect.arrayContaining(['repository', 'issue_comment', 'pull_request', 'push'])
        })
      );
    });

    it('error handler logs the error', () => {
      const { errorHandler } = setupApp();
      const error = new Error('something went wrong');
      errorHandler(error);

      expect(getLogger().error).toHaveBeenCalledWith({ err: error }, 'Probot error');
    });
  });

  // =========================================================================
  // registerApp - addHandler (Probot v14)
  // =========================================================================
  describe('registerApp with addHandler (Probot v14)', () => {
    function createMockReq(method, url) {
      return { method, url, headers: { host: 'localhost:3000' } };
    }

    function createMockRes() {
      const res = {
        setHeader: jest.fn(),
        writeHead: jest.fn().mockReturnThis(),
        end: jest.fn()
      };
      return res;
    }

    it('registers a handler via addHandler when getRouter is absent', () => {
      const { mockAddHandler, addedHandlers } = setupApp({ useAddHandler: true });

      expect(mockAddHandler).toHaveBeenCalledTimes(2);
      expect(addedHandlers).toHaveLength(2);
      expect(typeof addedHandlers[0]).toBe('function');
    });

    it('does not call addHandler when getRouter is present', () => {
      const { mockAddHandler } = setupApp();

      // mockAddHandler is created but never passed to registerApp in getRouter mode
      // getRouter takes precedence, so addHandler should not be used
      expect(mockAddHandler).not.toHaveBeenCalled();
    });

    it('health endpoint returns correct JSON via addHandler', async () => {
      const { addedHandlers } = setupApp({ useAddHandler: true });
      const handler = addedHandlers[0];
      const req = createMockReq('GET', '/health');
      const res = createMockRes();

      const handled = await handler(req, res);

      expect(handled).toBe(true);
      expect(res.writeHead).toHaveBeenCalledWith(200, { 'Content-Type': 'application/json' });
      const body = JSON.parse(res.end.mock.calls[0][0]);
      expect(body.status).toBe('healthy');
      expect(typeof body.version).toBe('string');
      expect(body.queue).toBeDefined();
      expect(body.timestamp).toBeDefined();
    });

    it('health endpoint includes queue stats via addHandler', async () => {
      defaultQueue.stats.mockReturnValue({ pending: 3, active: 2, completed: 15, failed: 0 });
      const { addedHandlers } = setupApp({ useAddHandler: true });
      const handler = addedHandlers[0];
      const req = createMockReq('GET', '/health');
      const res = createMockRes();

      await handler(req, res);

      const body = JSON.parse(res.end.mock.calls[0][0]);
      expect(body.queue).toEqual({ pending: 3, active: 2, completed: 15, failed: 0 });
    });

    it('webhook endpoint returns correct JSON via addHandler', async () => {
      const { addedHandlers } = setupApp({ useAddHandler: true });
      const handler = addedHandlers[0];
      const req = createMockReq('GET', '/webhook');
      const res = createMockRes();

      const handled = await handler(req, res);

      expect(handled).toBe(true);
      expect(res.writeHead).toHaveBeenCalledWith(200, { 'Content-Type': 'application/json' });
      const body = JSON.parse(res.end.mock.calls[0][0]);
      expect(body.message).toBe('Webhook endpoint ready');
      expect(body.events).toEqual(expect.arrayContaining(['repository', 'issue_comment', 'pull_request', 'push']));
    });

    it('applies security headers on health endpoint', async () => {
      const { addedHandlers } = setupApp({ useAddHandler: true });
      const handler = addedHandlers[0];
      const req = createMockReq('GET', '/health');
      const res = createMockRes();

      await handler(req, res);

      expect(res.setHeader).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
      expect(res.setHeader).toHaveBeenCalledWith('X-Frame-Options', 'SAMEORIGIN');
      expect(res.setHeader).toHaveBeenCalledWith('X-XSS-Protection', '0');
    });

    it('applies security headers on webhook endpoint', async () => {
      const { addedHandlers } = setupApp({ useAddHandler: true });
      const handler = addedHandlers[0];
      const req = createMockReq('GET', '/webhook');
      const res = createMockRes();

      await handler(req, res);

      expect(res.setHeader).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
      expect(res.setHeader).toHaveBeenCalledWith('X-Frame-Options', 'SAMEORIGIN');
      expect(res.setHeader).toHaveBeenCalledWith('X-XSS-Protection', '0');
    });

    it('returns false for unhandled routes', async () => {
      const { addedHandlers } = setupApp({ useAddHandler: true });
      const handler = addedHandlers[0];
      const req = createMockReq('GET', '/unknown');
      const res = createMockRes();

      const handled = await handler(req, res);

      expect(handled).toBe(false);
      expect(res.writeHead).not.toHaveBeenCalled();
      expect(res.end).not.toHaveBeenCalled();
    });

    it('returns false for POST to /health', async () => {
      const { addedHandlers } = setupApp({ useAddHandler: true });
      const handler = addedHandlers[0];
      const req = createMockReq('POST', '/health');
      const res = createMockRes();

      const handled = await handler(req, res);

      expect(handled).toBe(false);
    });

    it('returns false for POST to /webhook', async () => {
      const { addedHandlers } = setupApp({ useAddHandler: true });
      const handler = addedHandlers[0];
      const req = createMockReq('POST', '/webhook');
      const res = createMockRes();

      const handled = await handler(req, res);

      expect(handled).toBe(false);
    });
  });

  // =========================================================================
  // repository.created handler
  // =========================================================================
  describe('repository.created', () => {
    it('sets logger from context.log', async () => {
      const { handlers } = setupApp();
      const context = createRepoCreatedContext();
      await handlers['repository.created'](context);

      expect(setLogger).toHaveBeenCalledWith(context.log);
    });

    it('skips duplicate webhook delivery', async () => {
      isProcessed.mockReturnValue(true);
      const { handlers } = setupApp();
      const context = createRepoCreatedContext();
      await handlers['repository.created'](context);

      expect(getLogger().info).toHaveBeenCalledWith(
        { deliveryId: 'delivery-1' },
        'Skipping duplicate webhook delivery'
      );
      expect(configureRepository).not.toHaveBeenCalled();
    });

    it('passes skipBranchScopedWork=true when default branch never appears', async () => {
      setTestConfig({ organization: 'pulseengine' });
      configureRepository.mockResolvedValue({ success: true, partial: true });
      const { handlers } = setupApp();
      const context = createRepoCreatedContext();
      // Make getBranch always 404 — empty repo
      const err404 = Object.assign(new Error('Not Found'), { status: 404 });
      context.octokit.repos.getBranch.mockRejectedValue(err404);

      await handlers['repository.created'](context);

      expect(configureRepository).toHaveBeenCalledWith(
        context.octokit,
        context.payload.repository,
        undefined,
        { enqueueTask: null, skipBranchScopedWork: true }
      );
    });

    it('configures matching org repo and creates success issue', async () => {
      setTestConfig({ organization: 'pulseengine' });
      configureRepository.mockResolvedValue({ success: true });
      const { handlers } = setupApp();
      const context = createRepoCreatedContext();
      await handlers['repository.created'](context);

      expect(configureRepository).toHaveBeenCalledWith(
        context.octokit,
        context.payload.repository,
        undefined,
        { enqueueTask: null, skipBranchScopedWork: false }
      );
      expect(context.octokit.issues.create).toHaveBeenCalledWith(
        expect.objectContaining({
          owner: 'pulseengine',
          repo: 'test-repo',
          title: 'Repository Configuration',
          labels: ['automation', 'configuration']
        })
      );
      // Body should include success message
      const body = context.octokit.issues.create.mock.calls[0][0].body;
      expect(body).toContain('automatically configured');
    });

    it('creates failure issue when configureRepository fails', async () => {
      setTestConfig({ organization: 'pulseengine' });
      configureRepository.mockResolvedValue({ success: false, error: 'API timeout' });
      const { handlers } = setupApp();
      const context = createRepoCreatedContext();
      await handlers['repository.created'](context);

      const body = context.octokit.issues.create.mock.calls[0][0].body;
      expect(body).toContain('Configuration failed: API timeout');
    });

    it('skips issue creation when has_issues is false', async () => {
      setTestConfig({ organization: 'pulseengine' });
      const { handlers } = setupApp();
      const context = createRepoCreatedContext({
        repository: { has_issues: false }
      });
      await handlers['repository.created'](context);

      expect(configureRepository).toHaveBeenCalled();
      expect(context.octokit.issues.create).not.toHaveBeenCalled();
    });

    it('skips configuration when org does not match', async () => {
      setTestConfig({ organization: 'pulseengine' });
      const { handlers } = setupApp();
      const context = createRepoCreatedContext({
        organization: { login: 'other-org' },
        repository: { owner: { login: 'other-org' } }
      });
      await handlers['repository.created'](context);

      expect(configureRepository).not.toHaveBeenCalled();
    });

    it('uses ORGANIZATION env var as fallback', async () => {
      const origOrg = process.env.ORGANIZATION;
      process.env.ORGANIZATION = 'env-org';
      _setConfigForTesting({});
      const { handlers } = setupApp();
      const context = createRepoCreatedContext({
        organization: { login: 'env-org' },
        repository: { owner: { login: 'env-org' }, name: 'repo1', full_name: 'env-org/repo1', has_issues: false }
      });
      await handlers['repository.created'](context);

      expect(configureRepository).toHaveBeenCalled();
      process.env.ORGANIZATION = origOrg;
    });

    it('skips when no config org or env var is set', async () => {
      const origOrg = process.env.ORGANIZATION;
      delete process.env.ORGANIZATION;
      setTestConfig({});
      const { handlers } = setupApp();
      const context = createRepoCreatedContext();
      await handlers['repository.created'](context);

      expect(configureRepository).not.toHaveBeenCalled();
      process.env.ORGANIZATION = origOrg;
    });

    it('uses repository.owner.login when organization is missing', async () => {
      setTestConfig({ organization: 'pulseengine' });
      const { handlers } = setupApp();
      const context = createRepoCreatedContext();
      // Remove organization from payload
      delete context.payload.organization;
      await handlers['repository.created'](context);

      expect(configureRepository).toHaveBeenCalled();
    });

    it('marks delivery as processed', async () => {
      setTestConfig({ organization: 'pulseengine' });
      const { handlers } = setupApp();
      const context = createRepoCreatedContext();
      await handlers['repository.created'](context);

      expect(markProcessed).toHaveBeenCalledWith('delivery-1');
    });

    it('does not call markProcessed when deliveryId is undefined', async () => {
      const { handlers } = setupApp();
      const context = createRepoCreatedContext({ id: undefined });
      await handlers['repository.created'](context);

      expect(markProcessed).not.toHaveBeenCalled();
    });

    it('does not call setLogger when context.log is falsy', async () => {
      const { handlers } = setupApp();
      const context = createRepoCreatedContext({ log: null });
      await handlers['repository.created'](context);

      expect(setLogger).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // issue_comment.created handler - shared behavior
  // =========================================================================
  describe('issue_comment.created', () => {
    describe('shared pre-checks', () => {
      it('sets logger from context.log', async () => {
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/configure-repo');
        await handlers['issue_comment.created'](context);

        expect(setLogger).toHaveBeenCalledWith(context.log);
      });

      it('does not call setLogger when context.log is falsy', async () => {
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/configure-repo', { log: null });
        await handlers['issue_comment.created'](context);

        expect(setLogger).not.toHaveBeenCalled();
      });

      it('skips duplicate webhook delivery', async () => {
        isProcessed.mockReturnValue(true);
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/configure-repo');
        await handlers['issue_comment.created'](context);

        expect(getLogger().info).toHaveBeenCalledWith(
          { deliveryId: 'delivery-2' },
          'Skipping duplicate webhook delivery'
        );
        expect(configureRepository).not.toHaveBeenCalled();
      });

      it('returns early when comment body is null', async () => {
        const { handlers } = setupApp();
        const context = createIssueCommentContext(null);
        context.payload.comment = { body: null };
        await handlers['issue_comment.created'](context);

        expect(configureRepository).not.toHaveBeenCalled();
        expect(markProcessed).not.toHaveBeenCalled();
      });

      it('returns early when comment is null', async () => {
        const { handlers } = setupApp();
        const context = createIssueCommentContext(null);
        context.payload.comment = null;
        await handlers['issue_comment.created'](context);

        expect(configureRepository).not.toHaveBeenCalled();
      });

      it('does nothing for unrecognized commands', async () => {
        const { handlers } = setupApp();
        const context = createIssueCommentContext('just a normal comment');
        await handlers['issue_comment.created'](context);

        expect(configureRepository).not.toHaveBeenCalled();
        expect(synchronizeAllRepositories).not.toHaveBeenCalled();
        expect(markProcessed).not.toHaveBeenCalled();
      });
    });

    // -----------------------------------------------------------------------
    // requireOrgMember helper
    // -----------------------------------------------------------------------
    // rivet: verifies VER-009
    describe('requireOrgMember (via /configure-repo)', () => {
      it('rejects non-org members with a comment', async () => {
        checkOrganizationMembership.mockResolvedValue(false);
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/configure-repo');
        await handlers['issue_comment.created'](context);

        expect(context.octokit.issues.createComment).toHaveBeenCalledWith(
          expect.objectContaining({
            body: expect.stringContaining('must be an organization member')
          })
        );
        expect(configureRepository).not.toHaveBeenCalled();
      });

      it('passes org membership check for valid members', async () => {
        checkOrganizationMembership.mockResolvedValue(true);
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/configure-repo');
        await handlers['issue_comment.created'](context);

        expect(checkOrganizationMembership).toHaveBeenCalledWith(
          context.octokit, 'myorg', 'someuser'
        );
        expect(configureRepository).toHaveBeenCalled();
      });
    });

    // -----------------------------------------------------------------------
    // /configure-repo
    // -----------------------------------------------------------------------
    describe('/configure-repo', () => {
      it('configures repository and posts success comment', async () => {
        configureRepository.mockResolvedValue({ success: true });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/configure-repo');
        await handlers['issue_comment.created'](context);

        expect(configureRepository).toHaveBeenCalledWith(
          context.octokit, context.payload.repository, undefined, { enqueueTask: null }
        );
        expect(context.octokit.issues.createComment).toHaveBeenCalledWith(
          expect.objectContaining({
            owner: 'myorg',
            repo: 'myrepo',
            issue_number: 7,
            body: expect.stringContaining('Repository configured')
          })
        );
        expect(markProcessed).toHaveBeenCalledWith('delivery-2');
      });

      it('posts failure comment when configureRepository fails', async () => {
        configureRepository.mockResolvedValue({ success: false, error: 'Permission denied' });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/configure-repo');
        await handlers['issue_comment.created'](context);

        const body = context.octokit.issues.createComment.mock.calls[0][0].body;
        expect(body).toContain('Configuration failed: Permission denied');
      });

      // Bug #6: an auth-failure reply marks the delivery, so a redelivery
      // does not post the same rejection again.
      it('marks processed when rejected for non-membership', async () => {
        checkOrganizationMembership.mockResolvedValue(false);
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/configure-repo');
        await handlers['issue_comment.created'](context);

        expect(configureRepository).not.toHaveBeenCalled();
        expect(markProcessed).toHaveBeenCalledWith('delivery-2');
      });

      it('marks processed when rejected for not being an allowed user', async () => {
        setTestConfig({ allowed_command_users: ['someone-else'] });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/configure-repo');
        await handlers['issue_comment.created'](context);

        expect(configureRepository).not.toHaveBeenCalled();
        expect(markProcessed).toHaveBeenCalledWith('delivery-2');
      });

      it('does not mark processed when deliveryId is absent', async () => {
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/configure-repo', { id: undefined });
        await handlers['issue_comment.created'](context);

        expect(markProcessed).not.toHaveBeenCalled();
      });
    });

    // -----------------------------------------------------------------------
    // /sync-all-repos
    // -----------------------------------------------------------------------
    describe('/sync-all-repos', () => {
      it('synchronizes all repos and posts success comment', async () => {
        synchronizeAllRepositories.mockResolvedValue({ success: true, repositoriesProcessed: 12 });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/sync-all-repos');
        await handlers['issue_comment.created'](context);

        expect(synchronizeAllRepositories).toHaveBeenCalledWith(context.octokit, 'myorg');
        const body = context.octokit.issues.createComment.mock.calls[0][0].body;
        expect(body).toContain('Synchronized all repositories');
        expect(body).toContain('12');
        expect(markProcessed).toHaveBeenCalledWith('delivery-2');
      });

      it('uses config organization when set', async () => {
        setTestConfig({ organization: 'config-org' });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/sync-all-repos');
        await handlers['issue_comment.created'](context);

        expect(synchronizeAllRepositories).toHaveBeenCalledWith(context.octokit, 'config-org');
      });

      it('posts failure comment when sync fails', async () => {
        synchronizeAllRepositories.mockResolvedValue({ success: false, error: 'Rate limit exceeded' });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/sync-all-repos');
        await handlers['issue_comment.created'](context);

        const body = context.octokit.issues.createComment.mock.calls[0][0].body;
        expect(body).toContain('Synchronization failed: Rate limit exceeded');
      });

      it('rejects non-members', async () => {
        checkOrganizationMembership.mockResolvedValue(false);
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/sync-all-repos');
        await handlers['issue_comment.created'](context);

        expect(synchronizeAllRepositories).not.toHaveBeenCalled();
      });

      it('does not mark processed when deliveryId is absent', async () => {
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/sync-all-repos', { id: undefined });
        await handlers['issue_comment.created'](context);

        expect(markProcessed).not.toHaveBeenCalled();
      });
    });

    // -----------------------------------------------------------------------
    // /check-config
    // -----------------------------------------------------------------------
    describe('/check-config', () => {
      it('generates and posts a configuration report', async () => {
        generateConfigurationReport.mockResolvedValue('## Config Report\nAll good!');
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/check-config');
        await handlers['issue_comment.created'](context);

        expect(generateConfigurationReport).toHaveBeenCalledWith(context.octokit, 'myorg', 'myrepo');
        expect(context.octokit.issues.createComment).toHaveBeenCalledWith(
          expect.objectContaining({
            body: '## Config Report\nAll good!'
          })
        );
        expect(markProcessed).toHaveBeenCalledWith('delivery-2');
      });

      it('rejects non-members', async () => {
        checkOrganizationMembership.mockResolvedValue(false);
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/check-config');
        await handlers['issue_comment.created'](context);

        expect(generateConfigurationReport).not.toHaveBeenCalled();
      });

      it('does not mark processed when deliveryId is absent', async () => {
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/check-config', { id: undefined });
        await handlers['issue_comment.created'](context);

        expect(markProcessed).not.toHaveBeenCalled();
      });
    });

    // -----------------------------------------------------------------------
    // /check-dependabot
    // -----------------------------------------------------------------------
    describe('/check-dependabot', () => {
      it('generates and posts a dependabot report', async () => {
        checkDependabotConfiguration.mockResolvedValue('## Dependabot is configured');
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/check-dependabot');
        await handlers['issue_comment.created'](context);

        expect(checkDependabotConfiguration).toHaveBeenCalledWith(context.octokit, 'myorg', 'myrepo');
        expect(context.octokit.issues.createComment).toHaveBeenCalledWith(
          expect.objectContaining({
            body: '## Dependabot is configured'
          })
        );
        expect(markProcessed).toHaveBeenCalledWith('delivery-2');
      });

      it('rejects non-members', async () => {
        checkOrganizationMembership.mockResolvedValue(false);
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/check-dependabot');
        await handlers['issue_comment.created'](context);

        expect(checkDependabotConfiguration).not.toHaveBeenCalled();
      });

      it('does not mark processed when deliveryId is absent', async () => {
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/check-dependabot', { id: undefined });
        await handlers['issue_comment.created'](context);

        expect(markProcessed).not.toHaveBeenCalled();
      });
    });

    // -----------------------------------------------------------------------
    // /fix-dependabot-labels
    // -----------------------------------------------------------------------
    describe('/fix-dependabot-labels', () => {
      it('fixes labels when label issues exist', async () => {
        const mockLabelIssues = [
          { number: 10, missingLabels: ['dependencies'] },
          { number: 11, missingLabels: ['automation'] }
        ];
        checkExistingDependabotConfig.mockResolvedValue({ labelIssues: mockLabelIssues });
        fixDependabotPRLabels.mockResolvedValue({ success: true, fixedIssues: 2 });

        const { handlers } = setupApp();
        const context = createIssueCommentContext('/fix-dependabot-labels');
        await handlers['issue_comment.created'](context);

        expect(checkExistingDependabotConfig).toHaveBeenCalledWith(context.octokit, 'myorg', 'myrepo');
        expect(fixDependabotPRLabels).toHaveBeenCalledWith(
          context.octokit, 'myorg', 'myrepo', mockLabelIssues
        );
        const body = context.octokit.issues.createComment.mock.calls[0][0].body;
        expect(body).toContain('Fixed labels on 2 Dependabot PRs');
        expect(markProcessed).toHaveBeenCalledWith('delivery-2');
      });

      it('posts no-issues message when no label issues found', async () => {
        checkExistingDependabotConfig.mockResolvedValue({ labelIssues: [] });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/fix-dependabot-labels');
        await handlers['issue_comment.created'](context);

        expect(fixDependabotPRLabels).not.toHaveBeenCalled();
        const body = context.octokit.issues.createComment.mock.calls[0][0].body;
        expect(body).toContain('No Dependabot PR label issues found');
        expect(markProcessed).toHaveBeenCalledWith('delivery-2');
      });

      it('rejects non-members', async () => {
        checkOrganizationMembership.mockResolvedValue(false);
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/fix-dependabot-labels');
        await handlers['issue_comment.created'](context);

        expect(checkExistingDependabotConfig).not.toHaveBeenCalled();
      });

      it('does not mark processed when deliveryId is absent', async () => {
        checkExistingDependabotConfig.mockResolvedValue({ labelIssues: [] });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/fix-dependabot-labels', { id: undefined });
        await handlers['issue_comment.created'](context);

        expect(markProcessed).not.toHaveBeenCalled();
      });
    });

    // -----------------------------------------------------------------------
    // /generate-dependabot
    // -----------------------------------------------------------------------
    describe('/generate-dependabot', () => {
      it('generates and applies dependabot config', async () => {
        generateDependabotConfig.mockResolvedValue({
          config: { version: 2, updates: [{ 'package-ecosystem': 'npm', directory: '/' }] },
          ecosystems: [{ ecosystem: 'npm', directory: '/' }],
          report: 'Detected 1 ecosystem(s): npm (/)'
        });
        applyDependabotConfig.mockResolvedValue();

        const { handlers } = setupApp();
        const context = createIssueCommentContext('/generate-dependabot');
        // mockImplementationOnce so the dispatcher in createMockOctokit still
        // routes subsequent createComment calls into the namespaced jest.fn.
        context.octokit.request.mockImplementationOnce(() =>
          Promise.resolve({ data: { default_branch: 'main' } })
        );
        await handlers['issue_comment.created'](context);

        expect(generateDependabotConfig).toHaveBeenCalledWith(context.octokit, 'myorg', 'myrepo', 'main');
        expect(applyDependabotConfig).toHaveBeenCalled();
        // Two comments: the config preview + the success message
        expect(context.octokit.issues.createComment).toHaveBeenCalledTimes(2);
      });

      it('says so, rather than claiming success, when the repository already has its own config', async () => {
        generateDependabotConfig.mockResolvedValue({
          config: { version: 2, updates: [{ 'package-ecosystem': 'npm', directory: '/' }] },
          ecosystems: [{ ecosystem: 'npm', directory: '/' }],
          report: 'Detected 1 ecosystem(s): npm (/)'
        });
        applyDependabotConfig.mockResolvedValue({
          applied: false,
          reason: 'myorg/myrepo already has .github/dependabot.yml; it is the repository\'s own and temper does not overwrite it'
        });

        const { handlers } = setupApp();
        const context = createIssueCommentContext('/generate-dependabot');
        context.octokit.request.mockImplementationOnce(() =>
          Promise.resolve({ data: { default_branch: 'main' } })
        );
        await handlers['issue_comment.created'](context);

        const bodies = context.octokit.issues.createComment.mock.calls.map((c) => c[0].body);
        expect(bodies.some((b) => b.includes('applied!'))).toBe(false);
        expect(bodies[bodies.length - 1]).toContain('does not overwrite');
      });

      it('posts message when no ecosystems detected', async () => {
        generateDependabotConfig.mockResolvedValue({
          config: null,
          ecosystems: [],
          report: 'No package ecosystems detected.'
        });

        const { handlers } = setupApp();
        const context = createIssueCommentContext('/generate-dependabot');
        // mockImplementationOnce so the dispatcher in createMockOctokit still
        // routes subsequent createComment calls into the namespaced jest.fn.
        context.octokit.request.mockImplementationOnce(() =>
          Promise.resolve({ data: { default_branch: 'main' } })
        );
        await handlers['issue_comment.created'](context);

        expect(applyDependabotConfig).not.toHaveBeenCalled();
        const body = context.octokit.issues.createComment.mock.calls[0][0].body;
        expect(body).toContain('No package ecosystems detected');
      });

      it('posts error message on failure', async () => {
        generateDependabotConfig.mockRejectedValue(new Error('API error'));

        const { handlers } = setupApp();
        const context = createIssueCommentContext('/generate-dependabot');
        // mockImplementationOnce so the dispatcher in createMockOctokit still
        // routes subsequent createComment calls into the namespaced jest.fn.
        context.octokit.request.mockImplementationOnce(() =>
          Promise.resolve({ data: { default_branch: 'main' } })
        );
        await handlers['issue_comment.created'](context);

        const body = context.octokit.issues.createComment.mock.calls[0][0].body;
        expect(body).toContain('Error generating Dependabot config');
      });

      it('rejects non-members', async () => {
        checkOrganizationMembership.mockResolvedValue(false);
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/generate-dependabot');
        await handlers['issue_comment.created'](context);

        expect(generateDependabotConfig).not.toHaveBeenCalled();
      });
    });

    // -----------------------------------------------------------------------
    // /analyze-org
    // -----------------------------------------------------------------------
    describe('/analyze-org', () => {
      it('creates an analysis report issue and posts a link comment', async () => {
        generateOrganizationAnalysisReport.mockResolvedValue('# Org Analysis');
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/analyze-org');
        context.octokit.issues.create.mockResolvedValue({ data: { number: 99 } });
        await handlers['issue_comment.created'](context);

        expect(generateOrganizationAnalysisReport).toHaveBeenCalledWith(context.octokit, 'myorg');
        expect(context.octokit.issues.create).toHaveBeenCalledWith(
          expect.objectContaining({
            owner: 'myorg',
            repo: 'myrepo',
            title: expect.stringContaining('Organization Analysis Report'),
            body: '# Org Analysis',
            labels: ['analysis', 'report', 'automation']
          })
        );
        expect(context.octokit.issues.createComment).toHaveBeenCalledWith(
          expect.objectContaining({
            body: expect.stringContaining('#99')
          })
        );
        expect(markProcessed).toHaveBeenCalledWith('delivery-2');
      });

      it('uses config organization when set', async () => {
        setTestConfig({ organization: 'config-org' });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/analyze-org');
        await handlers['issue_comment.created'](context);

        expect(generateOrganizationAnalysisReport).toHaveBeenCalledWith(context.octokit, 'config-org');
      });

      it('rejects non-members', async () => {
        checkOrganizationMembership.mockResolvedValue(false);
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/analyze-org');
        await handlers['issue_comment.created'](context);

        expect(generateOrganizationAnalysisReport).not.toHaveBeenCalled();
      });

      it('does not mark processed when deliveryId is absent', async () => {
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/analyze-org', { id: undefined });
        await handlers['issue_comment.created'](context);

        expect(markProcessed).not.toHaveBeenCalled();
      });
    });

    // -----------------------------------------------------------------------
    // /check-merge-strategy
    // -----------------------------------------------------------------------
    describe('/check-merge-strategy', () => {
      it('posts merge strategy analysis with no signed commits', async () => {
        checkPRMergeStrategy.mockResolvedValue({
          prTitle: 'Add feature',
          baseBranch: 'main',
          hasSignedCommits: false,
          currentMergeStrategy: { allowMergeCommit: false, allowSquashMerge: false, allowRebaseMerge: true },
          commitCount: 3,
          signedCommitCount: 0
        });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/check-merge-strategy');
        await handlers['issue_comment.created'](context);

        expect(checkPRMergeStrategy).toHaveBeenCalledWith(context.octokit, 'myorg', 'myrepo', 7);
        const body = context.octokit.issues.createComment.mock.calls[0][0].body;
        expect(body).toContain('Merge Strategy Analysis for PR #7');
        expect(body).toContain('Add feature');
        expect(body).toContain('3 total, 0 signed');
        expect(body).toContain('No signed commits detected');
        expect(body).toContain('Current merge strategy is appropriate');
        expect(markProcessed).toHaveBeenCalledWith('delivery-2');
      });

      it('posts warning when signed commits are detected', async () => {
        checkPRMergeStrategy.mockResolvedValue({
          prTitle: 'Security fix',
          baseBranch: 'main',
          hasSignedCommits: true,
          currentMergeStrategy: { allowMergeCommit: false, allowSquashMerge: true, allowRebaseMerge: true },
          commitCount: 5,
          signedCommitCount: 3
        });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/check-merge-strategy');
        await handlers['issue_comment.created'](context);

        const body = context.octokit.issues.createComment.mock.calls[0][0].body;
        expect(body).toContain('contains signed commits');
        expect(body).toContain('Use merge commit to preserve signatures');
        expect(body).toContain('/allow-merge-commit');
      });

      it('posts error when checkPRMergeStrategy returns error', async () => {
        checkPRMergeStrategy.mockResolvedValue({ error: 'PR not found' });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/check-merge-strategy');
        await handlers['issue_comment.created'](context);

        const body = context.octokit.issues.createComment.mock.calls[0][0].body;
        expect(body).toContain('Error checking merge strategy: PR not found');
        expect(markProcessed).toHaveBeenCalledWith('delivery-2');
      });

      it('includes merge strategy settings in response', async () => {
        checkPRMergeStrategy.mockResolvedValue({
          prTitle: 'Test',
          baseBranch: 'develop',
          hasSignedCommits: false,
          currentMergeStrategy: { allowMergeCommit: true, allowSquashMerge: true, allowRebaseMerge: false },
          commitCount: 1,
          signedCommitCount: 0
        });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/check-merge-strategy');
        await handlers['issue_comment.created'](context);

        const body = context.octokit.issues.createComment.mock.calls[0][0].body;
        expect(body).toContain('Current Repository Settings');
        expect(body).toContain('Allow Merge Commit:');
        expect(body).toContain('Allow Squash Merge:');
        expect(body).toContain('Allow Rebase Merge:');
      });

      it('rejects non-members', async () => {
        checkOrganizationMembership.mockResolvedValue(false);
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/check-merge-strategy');
        await handlers['issue_comment.created'](context);

        expect(checkPRMergeStrategy).not.toHaveBeenCalled();
      });

      it('does not mark processed when deliveryId is absent (no error)', async () => {
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/check-merge-strategy', { id: undefined });
        await handlers['issue_comment.created'](context);

        expect(markProcessed).not.toHaveBeenCalled();
      });

      it('does not mark processed when deliveryId is absent (error path)', async () => {
        checkPRMergeStrategy.mockResolvedValue({ error: 'timeout' });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/check-merge-strategy', { id: undefined });
        await handlers['issue_comment.created'](context);

        expect(markProcessed).not.toHaveBeenCalled();
      });
    });

    // -----------------------------------------------------------------------
    // /allow-merge-commit
    // -----------------------------------------------------------------------
    describe('/allow-merge-commit', () => {
      it('temporarily allows merge commits and posts success comment', async () => {
        setTestConfig({ signed_commit_strategy: { admin_users: [] } });
        handleSignedCommitMerge.mockResolvedValue({
          success: true,
          action: 'temporarily_allowed_merge_commits',
          message: 'Merge commits temporarily allowed.'
        });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/allow-merge-commit');
        await handlers['issue_comment.created'](context);

        expect(handleSignedCommitMerge).toHaveBeenCalledWith(
          context.octokit,
          'myorg',
          'myrepo',
          7,
          { enqueueTask: null }
        );
        const body = context.octokit.issues.createComment.mock.calls[0][0].body;
        expect(body).toContain('Merge commits temporarily allowed.');
        expect(body).toContain('merge commit strategy to preserve signed commits');
        expect(body).toContain('restore to rebase-only after 1 hour');
        expect(markProcessed).toHaveBeenCalledWith('delivery-2');
      });

      it('posts info comment for other successful actions', async () => {
        setTestConfig({ signed_commit_strategy: {} });
        handleSignedCommitMerge.mockResolvedValue({
          success: true,
          action: 'no_change_needed',
          message: 'Already allows merge commits.'
        });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/allow-merge-commit');
        await handlers['issue_comment.created'](context);

        const body = context.octokit.issues.createComment.mock.calls[0][0].body;
        expect(body).toContain('Already allows merge commits.');
        // Should not contain the "temporarily" message
        expect(body).not.toContain('restore to rebase-only');
      });

      it('posts error comment when handleSignedCommitMerge fails', async () => {
        setTestConfig({ signed_commit_strategy: {} });
        handleSignedCommitMerge.mockResolvedValue({ success: false, error: 'API failure' });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/allow-merge-commit');
        await handlers['issue_comment.created'](context);

        const body = context.octokit.issues.createComment.mock.calls[0][0].body;
        expect(body).toContain('Error: API failure');
      });

      it('rejects unauthorized admin users', async () => {
        setTestConfig({ signed_commit_strategy: { admin_users: ['admin1', 'admin2'] } });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/allow-merge-commit', {
          sender: { login: 'regularuser' }
        });
        await handlers['issue_comment.created'](context);

        const body = context.octokit.issues.createComment.mock.calls[0][0].body;
        expect(body).toContain('not authorized to run this command');
        expect(handleSignedCommitMerge).not.toHaveBeenCalled();
      });

      it('allows admin users from the config list', async () => {
        setTestConfig({ signed_commit_strategy: { admin_users: ['admin1', 'someuser'] } });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/allow-merge-commit');
        await handlers['issue_comment.created'](context);

        expect(handleSignedCommitMerge).toHaveBeenCalled();
      });

      it('allows all users when admin_users list is empty', async () => {
        setTestConfig({ signed_commit_strategy: { admin_users: [] } });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/allow-merge-commit');
        await handlers['issue_comment.created'](context);

        expect(handleSignedCommitMerge).toHaveBeenCalled();
      });

      it('allows all users when admin_users is not defined', async () => {
        setTestConfig({ signed_commit_strategy: {} });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/allow-merge-commit');
        await handlers['issue_comment.created'](context);

        expect(handleSignedCommitMerge).toHaveBeenCalled();
      });

      it('rejects non-members before admin check', async () => {
        checkOrganizationMembership.mockResolvedValue(false);
        setTestConfig({ signed_commit_strategy: { admin_users: ['someuser'] } });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/allow-merge-commit');
        await handlers['issue_comment.created'](context);

        expect(handleSignedCommitMerge).not.toHaveBeenCalled();
      });

      it('does not mark processed when deliveryId is absent', async () => {
        setTestConfig({ signed_commit_strategy: {} });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/allow-merge-commit', { id: undefined });
        await handlers['issue_comment.created'](context);

        expect(markProcessed).not.toHaveBeenCalled();
      });
    });

    // -----------------------------------------------------------------------
    // /review-pr
    // -----------------------------------------------------------------------
    describe('/review-pr', () => {
      it('rejects when comment is not on a pull request', async () => {
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/review-pr', {
          issue: { number: 7, pull_request: undefined }
        });
        await handlers['issue_comment.created'](context);

        const body = context.octokit.issues.createComment.mock.calls[0][0].body;
        expect(body).toContain('can only be used on pull requests');
        expect(reviewPullRequest).not.toHaveBeenCalled();
        expect(markProcessed).toHaveBeenCalledWith('delivery-2');
      });

      it('posts working comment, reviews PR, and deletes working comment on success', async () => {
        reviewPullRequest.mockResolvedValue({ success: true });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/review-pr', {
          issue: { number: 7, pull_request: { url: 'https://api.github.com/pulls/7' } }
        });
        context.octokit.issues.createComment.mockResolvedValue({ data: { id: 555 } });
        await handlers['issue_comment.created'](context);

        // First createComment call is the "working on it" indicator
        expect(context.octokit.issues.createComment).toHaveBeenCalledWith(
          expect.objectContaining({
            body: expect.stringContaining('AI review in progress')
          })
        );
        expect(reviewPullRequest).toHaveBeenCalledWith(context.octokit, 'myorg', 'myrepo', 7);
        expect(context.octokit.issues.deleteComment).toHaveBeenCalledWith(
          expect.objectContaining({ comment_id: 555 })
        );
        expect(markProcessed).toHaveBeenCalledWith('delivery-2');
      });

      it('updates working comment with error on failure', async () => {
        reviewPullRequest.mockResolvedValue({ success: false, error: 'AI service unavailable' });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/review-pr', {
          issue: { number: 7, pull_request: { url: 'https://api.github.com/pulls/7' } }
        });
        context.octokit.issues.createComment.mockResolvedValue({ data: { id: 777 } });
        await handlers['issue_comment.created'](context);

        expect(context.octokit.issues.updateComment).toHaveBeenCalledWith(
          expect.objectContaining({
            comment_id: 777,
            body: expect.stringContaining('AI review failed: AI service unavailable')
          })
        );
        expect(context.octokit.issues.deleteComment).not.toHaveBeenCalled();
      });

      it('rejects non-members', async () => {
        checkOrganizationMembership.mockResolvedValue(false);
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/review-pr', {
          issue: { number: 7, pull_request: { url: 'https://api.github.com/pulls/7' } }
        });
        await handlers['issue_comment.created'](context);

        expect(reviewPullRequest).not.toHaveBeenCalled();
      });

      it('does not mark processed when deliveryId is absent', async () => {
        reviewPullRequest.mockResolvedValue({ success: true });
        const { handlers } = setupApp();
        const context = createIssueCommentContext('/review-pr', {
          id: undefined,
          issue: { number: 7, pull_request: { url: 'https://api.github.com/pulls/7' } }
        });
        context.octokit.issues.createComment.mockResolvedValue({ data: { id: 888 } });
        await handlers['issue_comment.created'](context);

        expect(markProcessed).not.toHaveBeenCalled();
      });
    });
  });
});
