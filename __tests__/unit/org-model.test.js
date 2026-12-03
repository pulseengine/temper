import {
  parseOrgModel, loadOrgModel, secretsVisibility, runnerGroups, actionsPrApproval, bypassActors, fetchOrgSnapshot
} from '../../src/org-model.js';
import { orgChecks, reportSettings } from '../../src/report-sweep.js';
import { buildReport, validateReport, check } from '../../src/report.js';
import { validateConfig } from '../../src/schema.js';

const MODEL = `schema: smithy-org-model.v1
secrets:
  - {name: NPM_TOKEN, visibility: selected, repos: [sigil, meld]}
runner_groups:
  - name: private
    visibility: selected
    repos: [temper]
    restricted_to_workflows: true
    workflows: ["pulseengine/temper/.github/workflows/ci.yml@refs/heads/main"]
    allows_public_repositories: false
actions: {can_approve_pull_request_reviews: false, default_workflow_permissions: read}
rulesets:
  - repo: temper
    name: temper-standards
    target: branch
    enforcement: active
    bypass_actors: []
`;
const model = () => parseOrgModel(MODEL);

const secretsSnap = (items, status = 200) => ({ secrets: { status, items: status === 200 ? items : null } });
const groupsSnap = (items, status = 200) => ({ groups: { status, items: status === 200 ? items : null } });
const actionsSnap = (body, status = 200) => ({ actions: { status, body } });
const goodGroup = () => ({
  name: 'private', visibility: 'selected', repos: ['temper'], allows_public_repositories: false,
  restricted_to_workflows: true, selected_workflows: ['pulseengine/temper/.github/workflows/ci.yml@refs/heads/main']
});

describe('parseOrgModel', () => {
  it('reads the agreed subset', () => {
    const m = model();
    expect(m.secrets).toEqual([{ name: 'NPM_TOKEN', visibility: 'selected', repos: ['sigil', 'meld'] }]);
    expect(m.groups[0].restricted_to_workflows).toBe(true);
    expect(m.rulesets[0]).toEqual({ repo: 'temper', name: 'temper-standards', target: 'branch', enforcement: 'active', actors: [] });
  });

  it.each([
    ['an unknown top key', MODEL + 'variables: []\n', /unknown key variables/],
    ['an unknown entry key', MODEL.replace('visibility: selected, repos', 'visibility: selected, value: x, repos'), /unknown key value/],
    ['another schema', MODEL.replace('smithy-org-model.v1', 'smithy-org.v1'), /schema/],
    ['a duplicate secret', MODEL.replace('runner_groups:', '  - {name: NPM_TOKEN, visibility: all}\nrunner_groups:'), /duplicate NPM_TOKEN/],
    ['a bad visibility', MODEL.replace('visibility: selected, repos', 'visibility: everyone, repos'), /not one of/]
  ])('refuses %s', (_, text, err) => expect(() => parseOrgModel(text)).toThrow(err));

  it('loadOrgModel says why there is no model', () => {
    expect(loadOrgModel(null).model).toBeNull();
    expect(loadOrgModel('/x', () => { const e = new Error('no'); e.code = 'ENOENT'; throw e; }).error).toMatch(/ENOENT/);
    expect(loadOrgModel('/x', () => 'schema: other\n').error).toMatch(/refused/);
    expect(loadOrgModel('/x', () => MODEL).model.secrets).toHaveLength(1);
  });
});

describe('org.secrets_visibility', () => {
  it('floor only without a model: a secret visible to all repos is weaker', () => {
    const r = secretsVisibility(secretsSnap([{ name: 'A', visibility: 'all' }, { name: 'B', visibility: 'selected', repos: ['x'] }]), null);
    expect(r.code).toBe('weaker_than_standard');
    expect(r.findings).toEqual([{ kind: 'floor', what: 'secret A visibility all' }]);
    expect(secretsVisibility(secretsSnap([{ name: 'B', visibility: 'selected', repos: ['x'] }]), null).code).toBe('ok');
  });

  it('matches the model -> ok; each kind of drift -> weaker, named as mismatch', () => {
    const live = (over = {}) => [{ name: 'NPM_TOKEN', visibility: 'selected', repos: ['meld', 'sigil'], ...over }];
    expect(secretsVisibility(secretsSnap(live()), model()).code).toBe('ok');
    const extra = secretsVisibility(secretsSnap([...live(), { name: 'NEW', visibility: 'selected', repos: [] }]), model());
    expect(extra.findings).toEqual([{ kind: 'mismatch', what: 'secret NEW live, not declared' }]);
    expect(secretsVisibility(secretsSnap(live({ repos: ['meld'] })), model()).findings[0].what).toMatch(/repos differ/);
    expect(secretsVisibility(secretsSnap([]), model()).findings[0].what).toMatch(/declared, not live/);
  });

  it('a model that writes down a wide secret is still below the floor', () => {
    const m = parseOrgModel(MODEL.replace('visibility: selected, repos: [sigil, meld]', 'visibility: all'));
    const r = secretsVisibility(secretsSnap([{ name: 'NPM_TOKEN', visibility: 'all' }]), m);
    expect(r.code).toBe('weaker_than_standard');
    expect(r.findings.map((f) => f.kind)).toEqual(['floor', 'floor']);
  });

  it('none live and none declared is not_applicable; unread is an error, never ok', () => {
    expect(secretsVisibility(secretsSnap([]), null).code).toBe('not_applicable');
    expect(secretsVisibility(secretsSnap(null, 403), model()).code).toBe('error_permission');
    expect(secretsVisibility(secretsSnap(null, 500), model()).code).toBe('error_api');
    expect(secretsVisibility(secretsSnap([{ name: 'B', visibility: 'selected', repos: null, repos_status: 403 }]), null).code)
      .toBe('error_permission');
  });
});

describe('org.runner_groups', () => {
  it('floor: open to all, public repos or any workflow is weaker', () => {
    const r = runnerGroups(groupsSnap([{ name: 'Default', visibility: 'all', allows_public_repositories: true, restricted_to_workflows: false }]), null);
    expect(r.code).toBe('weaker_than_standard');
    expect(r.findings.map((f) => f.what)).toEqual([
      'group Default visibility all', 'group Default allows public repositories', 'group Default not restricted to workflows'
    ]);
  });

  it('matches the model -> ok; a changed workflow pin -> mismatch', () => {
    expect(runnerGroups(groupsSnap([goodGroup()]), model()).code).toBe('ok');
    const moved = { ...goodGroup(), selected_workflows: ['pulseengine/temper/.github/workflows/ci.yml@refs/heads/dev'] };
    expect(runnerGroups(groupsSnap([moved]), model()).findings).toEqual([{ kind: 'mismatch', what: 'group private differs: workflows' }]);
    expect(runnerGroups(groupsSnap(null, 403), model()).code).toBe('error_permission');
  });
});

describe('org.actions_pr_approval', () => {
  it('Actions approving PRs is below the floor; the model adds the permissions default', () => {
    expect(actionsPrApproval(actionsSnap({ can_approve_pull_request_reviews: true, default_workflow_permissions: 'read' }), null).code)
      .toBe('weaker_than_standard');
    expect(actionsPrApproval(actionsSnap({ can_approve_pull_request_reviews: false, default_workflow_permissions: 'read' }), model()).code)
      .toBe('ok');
    expect(actionsPrApproval(actionsSnap({ can_approve_pull_request_reviews: false, default_workflow_permissions: 'write' }), model()).findings)
      .toEqual([{ kind: 'mismatch', what: 'default_workflow_permissions write, declared read' }]);
    expect(actionsPrApproval(actionsSnap(null, 403), null).code).toBe('error_permission');
  });
});

describe('protection.bypass_actors', () => {
  const rs = (id, name, actors, over = {}) => ({ id, name, target: 'branch', enforcement: 'active', source_type: 'Repository', bypass_actors: actors, ...over });
  const snap = (items, status = 200) => ({ name: 'temper', rulesets: { status, items } });

  it('an App or a team bypassing the default branch is weaker; the admin role is not', () => {
    const r = bypassActors(snap([rs(1, 'main', [{ actor_type: 'Integration', actor_id: 9, bypass_mode: 'always' }])]), null, new Set([1]));
    expect(r.findings).toEqual([{ kind: 'floor', what: 'ruleset main lets Integration:9 bypass the default branch' }]);
    expect(bypassActors(snap([rs(1, 'main', [{ actor_type: 'RepositoryRole', actor_id: 5, bypass_mode: 'always' }])]), null, new Set([1])).code)
      .toBe('ok');
  });

  it('a ruleset not on the default branch (a tag ruleset) is outside the floor', () => {
    const tag = rs(2, 'tags', [{ actor_type: 'Integration', actor_id: 9, bypass_mode: 'always' }], { target: 'tag' });
    expect(bypassActors(snap([tag]), null, new Set()).code).toBe('ok');
  });

  it('against the model: matches -> ok; an undeclared ruleset -> mismatch', () => {
    expect(bypassActors(snap([rs(1, 'temper-standards', [])]), model(), new Set([1])).code).toBe('ok');
    const r = bypassActors(snap([rs(1, 'temper-standards', []), rs(3, 'extra', [])]), model(), new Set([1]));
    expect(r.findings).toEqual([{ kind: 'mismatch', what: 'ruleset extra live, not declared' }]);
  });

  it('unreadable bypass actors are an error, never ok', () => {
    expect(bypassActors(snap([rs(1, 'main', undefined)]), null, new Set([1])).code).toBe('error_permission');
    expect(bypassActors(snap(null, 403), null, new Set()).code).toBe('error_permission');
  });

  it('an unread or possibly truncated branch-rules read is an error, not "no ruleset applies"', () => {
    const bad = [rs(1, 'main', [{ actor_type: 'Integration', actor_id: 9, bypass_mode: 'always' }])];
    expect(bypassActors({ ...snap(bad), branchRules: { status: 403 } }, null, new Set()).code).toBe('error_permission');
    expect(bypassActors({ ...snap(bad), branchRules: { status: 500 } }, null, new Set()).code).toBe('error_api');
    const full = Array.from({ length: 100 }, () => ({ type: 'deletion', ruleset_id: 2 }));
    expect(bypassActors({ ...snap(bad), branchRules: { status: 200, body: full } }, null, new Set([2])).code).toBe('error_api');
  });
});

describe('org checks in the report', () => {
  const settings = (on) => ({ orgSecrets: on, orgRunnerGroups: on, orgActionsPrApproval: on });
  const octokit = (routes) => ({
    request: async (route) => {
      if (!(route in routes)) { const e = new Error('nope'); e.status = 403; throw e; }
      return { status: 200, data: routes[route] };
    }
  });

  it('every flag off: no org reads and no org checks', async () => {
    const calls = [];
    expect(await orgChecks({ request: async (r) => { calls.push(r); return {}; } }, 'o', settings(false), null)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('without the App permissions every org check is error_permission, and the report stays valid', async () => {
    const checks = await orgChecks(octokit({}), 'o', settings(true), null);
    expect(checks.map((c) => [c.id, c.code])).toEqual([
      ['org.secrets_visibility', 'error_permission'], ['org.runner_groups', 'error_permission'], ['org.actions_pr_approval', 'error_permission']
    ]);
    const report = buildReport({
      org: 'o', now: 0, build: { version: '1.0.0', commit: 'a'.repeat(40), config_sha256: 'b'.repeat(64) },
      source: { trigger: 'sweep', last_sweep_at: null, api: { calls_last_hour: 0, remaining: 0, limit: 0, reset_at: '1970-01-01T00:00:00Z' } },
      repos: [], orgChecks: checks,
      reviews: { window_days: 7, posted: 0, suppressed_no_findings: 0, findings: 0, dropped_unquoted: 0, rivet_oracle_runs: 0, errors: 0 },
      tasks: { pending: 0, in_progress: 0, failed: 0, oldest_pending_age_s: 0, stale_in_progress: 0 }
    });
    expect(validateReport(report)).toBeNull();
    report.repos = [{ name: 'r', checked_at: '1970-01-01T00:00:00Z', default_branch: 'main', checks: [check('org.runner_groups', 'critical', 'ok')] }];
    expect(validateReport(report)).toBe('invalid repos[0]');
  });

  it('reads secrets, groups and workflow permissions from the org', async () => {
    const snap = await fetchOrgSnapshot(octokit({
      'GET /orgs/{org}/actions/secrets': { total_count: 1, secrets: [{ name: 'NPM_TOKEN', visibility: 'selected' }] },
      'GET /orgs/{org}/actions/secrets/{secret_name}/repositories': { total_count: 2, repositories: [{ name: 'sigil' }, { name: 'meld' }] },
      'GET /orgs/{org}/actions/runner-groups': { total_count: 1, runner_groups: [{ id: 3, ...goodGroup(), repos: undefined }] },
      'GET /orgs/{org}/actions/runner-groups/{runner_group_id}/repositories': { total_count: 1, repositories: [{ name: 'temper' }] },
      'GET /orgs/{org}/actions/permissions/workflow': { can_approve_pull_request_reviews: false, default_workflow_permissions: 'read' }
    }), 'o');
    const m = model();
    expect([secretsVisibility(snap, m).code, runnerGroups(snap, m).code, actionsPrApproval(snap, m).code]).toEqual(['ok', 'ok', 'ok']);
  });

  it('flags and the model path are config, off by default', () => {
    expect(reportSettings({ report: {} })).toMatchObject({ bypassActors: false, orgSecrets: false, orgRunnerGroups: false, orgActionsPrApproval: false, orgModelPath: null });
    expect(validateConfig({ report: { org_secrets_visibility: 'yes' } }).errors).toContain('report.org_secrets_visibility must be a boolean');
    expect(validateConfig({ report: { org_model_path: 'rel/x.yml' } }).errors).toContain('report.org_model_path must be an absolute path');
  });
});
