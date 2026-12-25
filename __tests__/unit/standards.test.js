import fs from 'fs';
import os from 'os';
import path from 'path';
import * as yaml from 'js-yaml';
import {
  getStandards,
  validateStandards,
  deriveState,
  evaluateRepo,
  hasDrift,
  intendedContexts,
  buildManagedRuleset,
  buildTagRuleset,
  enforceStandards,
  fetchSnapshot,
  loadSnapshotDir,
  renderWorkflowTemplate
} from '../../src/standards.js';
import { validateConfig } from '../../src/schema.js';
import { rulesetsMatch } from '../../src/rulesets.js';
import { parseRequiredContexts } from '../../src/required-contexts.js';

const REPO_CONFIG = yaml.load(fs.readFileSync(path.join(__dirname, '..', '..', 'config.yml'), 'utf8'));
const ADMIN = { actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' };

/** Standards as config.yml defines them, plus a pinned workflow for tests. */
function std(overrides = {}) {
  return { ...getStandards(REPO_CONFIG), ...overrides };
}

/** The standards with no accepted deviation: enforce_admins off is drift again. */
const strict = (overrides = {}) => std({ accepted_deviations: new Set(), ...overrides });

const ok = (body) => ({ status: 200, body });
const err = (status, message) => ({ status, body: { message } });

// The tag standard as pulseengine.eu applied it (2026-11-26): deletion and
// update blocked, creation open, the admin role may bypass.
const tagRulesets = () => [
  { id: 901, name: 'tag-v-protection', target: 'tag', enforcement: 'active', source_type: 'Repository',
    conditions: { ref_name: { include: ['refs/tags/v*'], exclude: [] } },
    rules: [{ type: 'deletion' }, { type: 'update' }], bypass_actors: [ADMIN] }
];

// temper's earlier two-ruleset shape (ordeal#186): stricter than the standard.
const oldTagRulesets = () => [
  { id: 911, name: 'temper-release-tags-immutable', target: 'tag', enforcement: 'active', source_type: 'Repository',
    conditions: { ref_name: { include: ['refs/tags/v*'], exclude: [] } },
    rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }, { type: 'update' }], bypass_actors: [] },
  { id: 912, name: 'temper-release-tags-create', target: 'tag', enforcement: 'active', source_type: 'Repository',
    conditions: { ref_name: { include: ['refs/tags/v*'], exclude: [] } },
    rules: [{ type: 'creation' }], bypass_actors: [ADMIN] }
];

/** A repo that meets every standard: the positive control. */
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
      required_pull_request_reviews: { required_approving_review_count: 0 },
      required_linear_history: { enabled: false }
    }),
    branchRules: ok(managed.rules.map((r) => ({ ...r, ruleset_id: 100, ruleset_source_type: 'Repository' }))),
    rulesets: { status: 200, items: [managed, ...tagRulesets()] },
    workflows: ok([{ name: 'ci.yml', path: '.github/workflows/ci.yml' },
      { name: 'hostname-scan.yml', path: '.github/workflows/hostname-scan.yml' }]),
    workflowTexts: [{ path: '.github/workflows/ci.yml', text: 'on: [pull_request]\n' },
      { path: '.github/workflows/hostname-scan.yml', text: STUB_TEXT }]
  };
}

// The hostname-scan stub exactly as the owner pushes it: the template rendered
// at config.yml's pin for a repo whose default branch is main.
const STUB_TEXT = renderWorkflowTemplate(
  fs.readFileSync(path.join(__dirname, '..', '..', 'templates', 'workflows', 'hostname-scan.yml'), 'utf8'),
  { pin: REPO_CONFIG.standards.required_workflows[0].pin, defaultBranch: 'main' });

const drifted = (ev) => ev.findings.filter((f) => f.drift).map((f) => f.rule).sort();

describe('config.yml standards', () => {
  it('.github/required-contexts.txt mirrors temper\'s own required checks', () => {
    const text = fs.readFileSync(path.join(__dirname, '..', '..', '.github', 'required-contexts.txt'), 'utf8');
    expect(text.endsWith('\n')).toBe(true);
    expect(parseRequiredContexts(text)).toEqual(REPO_CONFIG.standards.repos.temper.required_checks);
  });

  it('the shipped config.yml validates, standards included', () => {
    expect(validateConfig(REPO_CONFIG)).toEqual({ valid: true, errors: [] });
    expect(getStandards(REPO_CONFIG).enabled).toBe(true);
  });

  describe('negative controls: a config violating the floor is rejected', () => {
    it('enforce_admins false contradicts no_bypass', () => {
      const cfg = structuredClone(REPO_CONFIG);
      cfg.branch_protection.default.enforce_admins = false;
      expect(validateConfig(cfg).errors).toContain(
        'standards.no_bypass requires branch_protection.default.enforce_admins: true');
      cfg.branch_protection.default.enforce_admins = true; // restore by re-editing
      expect(validateConfig(cfg).valid).toBe(true);
    });

    it('signed commits off contradicts required_signatures', () => {
      const cfg = structuredClone(REPO_CONFIG);
      cfg.branch_protection.default.require_signed_commits = false;
      expect(validateConfig(cfg).valid).toBe(false);
      cfg.branch_protection.default.require_signed_commits = true;
      expect(validateConfig(cfg).valid).toBe(true);
    });

    it('rebase merges are rejected alongside required signatures', () => {
      const cfg = structuredClone(REPO_CONFIG);
      cfg.settings.merge.allow_rebase_merge = true;
      expect(validateConfig(cfg).valid).toBe(false);
    });

    it('a workflow pin must be a full commit sha', () => {
      const cfg = structuredClone(REPO_CONFIG);
      cfg.standards.required_workflows[0].pin = 'main';
      expect(validateConfig(cfg).errors.join()).toMatch(/40-hex/);
      cfg.standards.required_workflows[0].pin = 'a'.repeat(40);
      expect(validateConfig(cfg).valid).toBe(true);
    });

    it('checks_app_id must be a positive integer', () => {
      const cfg = structuredClone(REPO_CONFIG);
      expect(cfg.standards.checks_app_id).toBe(15368);
      expect(validateConfig(cfg).valid).toBe(true);
      for (const bad of ['15368', 0, -1, 1.5]) {
        cfg.standards.checks_app_id = bad;
        expect(validateConfig(cfg).errors.join()).toMatch(/checks_app_id must be a positive integer/);
      }
    });

    it('rejects malformed blocks', () => {
      expect(validateStandards({ standards: 'yes' })).toEqual(['standards must be an object']);
      expect(validateStandards({ standards: { enabled: false, merge_queue: { repos: 'x' } } })).toEqual([]);
      const e = validateStandards({
        branch_protection: { default: { enforce_admins: true, require_signed_commits: true } },
        standards: { enabled: true, merge_queue: { repos: 'x' }, required_workflows: [{ name: 'x' }],
          repos: { a: { required_checks: 'build' } } }
      });
      expect(e).toEqual(expect.arrayContaining([
        'standards.merge_queue.repos must be an array',
        'standards.required_workflows[0] needs name, context, path and template',
        'standards.repos.a.required_checks must be an array'
      ]));
    });
  });
});

// rivet: verifies VER-041
describe('evaluateRepo', () => {
  it('positive control: a compliant repo has no drift', () => {
    const ev = evaluateRepo(compliantSnapshot(), std());
    expect(ev.scope).toBe('enforced');
    expect(drifted(ev)).toEqual([]);
    expect(hasDrift(ev)).toBe(false);
  });

  it('negative control: breaking each standard shows drift; re-editing restores', () => {
    const snap = compliantSnapshot();
    // Checks stay binding through the bypass-free ruleset, so only no_bypass drifts.
    snap.protection.body.enforce_admins.enabled = false;
    expect(drifted(evaluateRepo(snap, strict()))).toEqual(['no_bypass']);
    snap.protection.body.enforce_admins.enabled = true;

    snap.rulesets.items[0].bypass_actors = [ADMIN];
    const ev = evaluateRepo(snap, std());
    // A bypassable ruleset binds no one, so its check binding does not count either.
    expect(drifted(ev)).toEqual(['check_source', 'no_bypass', 'required_checks']);
    expect(ev.findings.find((f) => f.rule === 'no_bypass').actual).toMatch(/RepositoryRole:5\/always/);
    snap.rulesets.items[0].bypass_actors = [];

    snap.protection.body.required_signatures.enabled = false;
    snap.branchRules.body = snap.branchRules.body.filter((r) => r.type !== 'required_signatures');
    expect(drifted(evaluateRepo(snap, std()))).toEqual(['required_signatures']);

    expect(hasDrift(evaluateRepo(compliantSnapshot(), std()))).toBe(false);
  });

  it('classic enforce_admins off + an inert ruleset = admin bypass, checks not binding', () => {
    const snap = compliantSnapshot('r1');
    snap.protection.body.enforce_admins.enabled = false;
    snap.protection.body.required_pull_request_reviews = null;
    snap.rulesets.items = [{ id: 7, name: 'main', target: 'branch', enforcement: 'active',
      source_type: 'Repository', conditions: { ref_name: { include: [], exclude: [] } },
      rules: [{ type: 'pull_request' }], bypass_actors: [] }];
    snap.branchRules.body = [];
    const ev = evaluateRepo(snap, strict());
    const byRule = Object.fromEntries(ev.findings.map((f) => [f.rule, f]));
    expect(byRule.no_bypass.drift).toBe(true);
    expect(byRule.no_bypass.note).toMatch(/inert ruleset.*"main"/);
    expect(byRule.required_checks.actual).toBe('1 required, 0 binding admins');
    expect(byRule.required_checks.fix).toBe('auto');
    expect(byRule.pull_request.drift).toBe(true);
    expect(byRule.tag_protection.drift).toBe(true);
  });

  it('no required checks anywhere is an owner decision, never an invented name', () => {
    const snap = compliantSnapshot('bare');
    snap.protection = err(404, 'Branch not protected');
    snap.branchRules.body = snap.branchRules.body.filter((r) => r.type !== 'required_status_checks');
    snap.rulesets.items[0].rules = snap.rulesets.items[0].rules.filter((r) => r.type !== 'required_status_checks');
    snap.workflows = ok([{ name: 'ci.yml', path: '.github/workflows/ci.yml' }]);
    const f = evaluateRepo(snap, std()).findings.find((x) => x.rule === 'required_checks');
    expect(f).toMatchObject({ drift: true, fix: 'owner' });
    expect(intendedContexts(deriveState(snap), std())).toEqual([]);
  });

  it('a per-repo override supplies the checks', () => {
    const snap = compliantSnapshot('bare');
    snap.protection = err(404, 'Branch not protected');
    snap.branchRules.body = [];
    const s = std({ repos: { bare: { required_checks: ['test', 'lint'] } } });
    const f = evaluateRepo(snap, s).findings.find((x) => x.rule === 'required_checks');
    expect(f).toMatchObject({ drift: true, fix: 'auto', intended: 'non-empty, binding (3)' });
  });

  it('queue repo: strict up-to-date is drift only once the queue is live', () => {
    const snap = compliantSnapshot('q');
    snap.protection.body.required_status_checks.strict = true;
    const s = std({ merge_queue_repos: ['q'] });
    let ev = evaluateRepo(snap, s);
    expect(drifted(ev)).toEqual(['merge_queue']);
    expect(ev.findings.find((f) => f.rule === 'update_branch' && f.intended.startsWith('strict')).note)
      .toMatch(/same change that turns the queue on/);

    snap.branchRules.body.push({ type: 'merge_queue', ruleset_id: 55, parameters: {} });
    ev = evaluateRepo(snap, s);
    expect(drifted(ev)).toEqual(['update_branch']);
    expect(ev.findings.find((f) => f.rule === 'update_branch' && f.drift).fix).toBe('auto');
  });

  it('allow_update_branch true is rule-3 drift', () => {
    const snap = compliantSnapshot();
    snap.repo.body.allow_update_branch = true;
    expect(drifted(evaluateRepo(snap, std()))).toEqual(['update_branch']);
  });

  const tagFinding = (snap, s = std()) => evaluateRepo(snap, s).findings.find((x) => x.rule === 'tag_protection');

  it('the standard ruleset meets the tag standard exactly (not stricter)', () => {
    const f = tagFinding(compliantSnapshot());
    expect(f).toMatchObject({ drift: false, note: '' });
    expect(f.stricter).toBeUndefined();
  });

  it('a ruleset missing update (force-move allowed) is drift', () => {
    const snap = compliantSnapshot('r2');
    snap.rulesets.items.find((r) => r.id === 901).rules = [{ type: 'deletion' }];
    expect(tagFinding(snap)).toMatchObject({ drift: true, note: 'a covering ruleset lacks a standard rule or has another bypass actor' });
  });

  it('a bypass actor outside the standard list is drift', () => {
    const snap = compliantSnapshot();
    snap.rulesets.items.find((r) => r.id === 901).bypass_actors = [ADMIN, { actor_id: 1, actor_type: 'OrganizationAdmin', bypass_mode: 'always' }];
    expect(tagFinding(snap).drift).toBe(true);
  });

  it('unknown bypass actors (not readable) do not meet the standard', () => {
    const snap = compliantSnapshot();
    snap.rulesets.items.find((r) => r.id === 901).bypass_actors = undefined;
    expect(tagFinding(snap).drift).toBe(true);
  });

  it("varve's deletion+update+required_signatures is stricter, not drift", () => {
    const snap = compliantSnapshot('varve');
    snap.rulesets.items.find((r) => r.id === 901).rules.push({ type: 'required_signatures' });
    expect(tagFinding(snap)).toMatchObject({ drift: false, stricter: true, note: 'stricter than the standard' });
  });

  it("temper's old two-ruleset shape (no bypass, creation restricted) is stricter, not drift", () => {
    const snap = compliantSnapshot();
    snap.rulesets.items = [...snap.rulesets.items.filter((r) => r.target !== 'tag'), ...oldTagRulesets()];
    expect(tagFinding(snap)).toMatchObject({ drift: false, stricter: true });
  });

  it('a creation-only ruleset beside the standard one makes it stricter', () => {
    const snap = compliantSnapshot();
    snap.rulesets.items.push(oldTagRulesets()[1]);
    expect(tagFinding(snap).stricter).toBe(true);
  });

  it('evaluate-mode or excluded tag rulesets do not count', () => {
    const snap = compliantSnapshot();
    snap.rulesets.items.find((r) => r.id === 901).enforcement = 'evaluate';
    expect(tagFinding(snap)).toMatchObject({ drift: true, note: 'no active tag ruleset covers it' });
    const snap2 = compliantSnapshot();
    snap2.rulesets.items.find((r) => r.id === 901).conditions.ref_name.exclude = ['refs/tags/v**'];
    expect(tagFinding(snap2).note).toBe('no active tag ruleset covers it');
  });

  it('accepted deviations: enforce_admins off and 0 approvals are reported, not drift', () => {
    const snap = compliantSnapshot();
    snap.protection.body.enforce_admins.enabled = false;
    const ev = evaluateRepo(snap, std());
    expect(drifted(ev)).toEqual([]);
    const byRule = Object.fromEntries(ev.findings.map((f) => [f.rule, f]));
    expect(byRule.enforce_admins).toMatchObject({ drift: false, accepted: true, actual: 'enforce_admins=false' });
    expect(byRule.required_reviews).toMatchObject({ drift: false, accepted: true, actual: 'required approving reviews = 0' });
    // with no deviation accepted, the same repo drifts and no accepted finding appears
    const evStrict = evaluateRepo(snap, strict());
    expect(drifted(evStrict)).toEqual(['no_bypass']);
    expect(evStrict.findings.some((f) => f.accepted)).toBe(false);
  });

  it('the enforce_admins deviation lapses once classic protection is retired (admin-bypass-lapse, 2026-12-11)', () => {
    for (const name of ['warte', 'kiln']) {
      const snap = compliantSnapshot(name);
      snap.protection = err(404, 'Branch not protected');
      const ev = evaluateRepo(snap, std());
      expect(drifted(ev)).toEqual([]);
      expect(ev.findings.some((f) => f.rule === 'enforce_admins')).toBe(false);
      expect(ev.findings.find((f) => f.rule === 'no_bypass')).toMatchObject({ drift: false });
      // the managed ruleset carries no bypass for them
      expect(buildManagedRuleset(REPO_CONFIG.branch_protection.default, deriveState(snap), std()).bypass_actors).toEqual([]);
      // negative control: an admin bypass on the managed ruleset is drift, not accepted
      snap.rulesets.items[0].bypass_actors = [ADMIN];
      expect(drifted(evaluateRepo(snap, std()))).toContain('no_bypass');
    }
  });

  it('an accepted deviation does not hide a bypass actor on a branch ruleset', () => {
    const snap = compliantSnapshot();
    snap.protection.body.enforce_admins.enabled = false;
    snap.rulesets.items[0].bypass_actors = [ADMIN];
    expect(drifted(evaluateRepo(snap, std()))).toContain('no_bypass');
  });

  it('one required approval leaves nothing to accept for reviews', () => {
    const snap = compliantSnapshot();
    snap.protection.body.required_pull_request_reviews.required_approving_review_count = 1;
    expect(evaluateRepo(snap, std()).findings.some((f) => f.rule === 'required_reviews')).toBe(false);
    const viaRuleset = compliantSnapshot();
    viaRuleset.branchRules.body.find((r) => r.type === 'pull_request').parameters = { required_approving_review_count: 2 };
    expect(evaluateRepo(viaRuleset, std()).findings.some((f) => f.rule === 'required_reviews')).toBe(false);
  });

  it('a repo-level review count is enforced: zwinger below 1 is drift, not an accepted deviation', () => {
    const snap = compliantSnapshot('zwinger');
    const rule = (ev) => ev.findings.find((f) => f.rule === 'required_reviews');
    expect(rule(evaluateRepo(snap, std()))).toMatchObject({ drift: true, fix: 'auto', intended: 'required approving reviews >= 1' });
    expect(rule(evaluateRepo(snap, std())).accepted).toBeUndefined();
    snap.protection.body.required_pull_request_reviews.required_approving_review_count = 1;
    expect(rule(evaluateRepo(snap, std()))).toMatchObject({ drift: false });
    // negative control: another repo with 0 approvals stays an accepted deviation
    expect(rule(evaluateRepo(compliantSnapshot('other'), std()))).toMatchObject({ drift: false, accepted: true });
  });

  it('private repo on GitHub Free is unenforceable, but repo settings are still evaluated', () => {
    const snap = compliantSnapshot('priv');
    const msg = 'gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)';
    snap.repo.body.private = true;
    snap.repo.body.allow_auto_merge = false;
    snap.protection = err(403, msg);
    snap.branchRules = err(403, msg);
    snap.rulesets = { status: 403, body: { message: msg }, items: [] };
    const ev = evaluateRepo(snap, std());
    expect(ev.scope).toBe('unenforceable');
    expect(ev.blocker).toMatch(/GitHub Free/);
    expect(drifted(ev)).toEqual(['auto_merge']);
    expect(ev.findings.find((f) => f.rule === 'auto_merge').fix).toBe('blocked');
  });

  it('a secondary-rate-limit 403 is NOT mistaken for the plan block', () => {
    const snap = compliantSnapshot();
    snap.protection = err(403, 'You have exceeded a secondary rate limit');
    expect(evaluateRepo(snap, std()).scope).toBe('enforced');
  });

  it('forks are out of scope by default; archived repos are skipped', () => {
    const fork = compliantSnapshot('upstream-fork');
    fork.repo.body.fork = true;
    expect(evaluateRepo(fork, std())).toMatchObject({ scope: 'fork', findings: [] });
    expect(evaluateRepo(fork, std({ include_forks: true })).scope).toBe('enforced');
    const arch = compliantSnapshot('old');
    arch.repo.body.archived = true;
    expect(evaluateRepo(arch, std()).scope).toBe('archived');
  });

  it('report_only: findings are reported but nothing is enforced', async () => {
    const snap = compliantSnapshot('held');
    snap.protection.body.enforce_admins.enabled = false;
    const s = strict({ repos: { held: { report_only: 'bot pushes to main' } } });
    const ev = evaluateRepo(snap, s);
    expect(ev).toMatchObject({ scope: 'held', blocker: 'report-only: bot pushes to main' });
    expect(drifted(ev)).toContain('no_bypass');
    const kit = recordingOctokit();
    expect((await enforceStandards(kit, 'o', REPO_CONFIG.branch_protection.default, snap, s, {})).actions).toEqual([]);
    expect(kit.calls).toEqual([]);
    expect(validateStandards({ branch_protection: { default: { enforce_admins: true, require_signed_commits: true } },
      standards: { enabled: true, repos: { x: { report_only: '' } } } }))
      .toEqual(['standards.repos.x.report_only must be a non-empty reason string']);
  });

  it('hostname-scan: absent stub with no pin is blocked; with a pin it is the owner\'s push', () => {
    const snap = compliantSnapshot();
    snap.workflows = ok([{ name: 'ci.yml', path: '.github/workflows/ci.yml' }]);
    snap.branchRules.body[4].parameters.required_status_checks = [{ context: 'build' }];
    const unpinned = std({ required_workflows: [{ ...std().required_workflows[0], pin: null }] });
    const f1 = evaluateRepo(snap, unpinned).findings.find((x) => x.rule === 'hostname_scan');
    expect(f1).toMatchObject({ drift: true, fix: 'blocked' });
    // config.yml pins it (a 40-hex temper main sha), so the stub is plannable
    expect(std().required_workflows[0].pin).toMatch(/^[0-9a-f]{40}$/);
    expect(evaluateRepo(snap, std()).findings.find((x) => x.rule === 'hostname_scan')).toMatchObject({ drift: true, fix: 'owner' });
    const pinned = std({ required_workflows: [{ ...std().required_workflows[0], pin: 'b'.repeat(40) }] });
    const f2 = evaluateRepo(snap, pinned).findings.find((x) => x.rule === 'hostname_scan');
    expect(f2).toMatchObject({ drift: true, fix: 'owner' });
    expect(f2.note).toMatch(/cannot write \.github\/workflows/);
    // present (the template at config.yml's pin) but its context not required:
    // temper adds the context itself
    snap.workflows = ok([{ name: 'hostname-scan.yml', path: '.github/workflows/hostname-scan.yml' }]);
    expect(evaluateRepo(snap, std()).findings.find((x) => x.rule === 'hostname_scan').fix).toBe('auto');
    expect(intendedContexts(deriveState(snap), std())).toContain('hostname-scan');
  });

  it('hostname-scan: only a stub equal to the template at the pin makes its context intended', () => {
    const base = () => {
      const snap = compliantSnapshot();
      snap.branchRules.body[4].parameters.required_status_checks = [{ context: 'build' }];
      return snap;
    };
    const finding = (snap, s = std()) => evaluateRepo(snap, s).findings.find((x) => x.rule === 'hostname_scan');
    // positive control: the rendered template is intended and only needs requiring
    expect(finding(base())).toMatchObject({ drift: true, fix: 'auto', actual: 'stub present, not required' });
    // another file at the stub path: never made required, the owner replaces it
    const other = base();
    other.workflowTexts = [{ path: '.github/workflows/hostname-scan.yml',
      text: 'on: [pull_request]\njobs:\n  hostname-scan: { runs-on: ubuntu-24.04, steps: [{ run: "true" }] }\n' }];
    expect(finding(other)).toMatchObject({ drift: true, fix: 'owner' });
    expect(intendedContexts(deriveState(other), std())).not.toContain('hostname-scan');
    // one byte off is a different file
    const edited = base();
    edited.workflowTexts = [{ path: '.github/workflows/hostname-scan.yml', text: STUB_TEXT + ' ' }];
    expect(finding(edited).fix).toBe('owner');
    // the template at another pin, or for another default branch, differs too
    expect(finding(base(), std({ required_workflows: [{ ...std().required_workflows[0], pin: 'b'.repeat(40) }] })).fix).toBe('owner');
    const trunk = base();
    trunk.repo.body.default_branch = 'trunk';
    expect(finding(trunk).fix).toBe('owner');
    // a stub whose text was not read is unknown: blocked, and never made required
    const unread = base();
    delete unread.workflowTexts;
    expect(finding(unread)).toMatchObject({ drift: true, fix: 'blocked', unread: true });
    expect(intendedContexts(deriveState(unread), std())).not.toContain('hostname-scan');
    // an already required context is carried over, never removed, whatever the stub
    const req = compliantSnapshot();
    req.workflowTexts = other.workflowTexts;
    expect(intendedContexts(deriveState(req), std())).toContain('hostname-scan');
    expect(finding(req)).toMatchObject({ drift: true, fix: 'owner', actual: 'stub differs from the template at the pin, required' });
    // ... also with a per-repo required_checks override (rules_ordeal's shape),
    // where base contexts are not carried over: a differing or unread stub
    // never drops an already required hostname-scan from the managed ruleset
    const override = std({ repos: { good: { required_checks: ['build'] } } });
    for (const texts of [other.workflowTexts, undefined]) {
      const s = compliantSnapshot();
      if (texts) s.workflowTexts = texts; else delete s.workflowTexts;
      const st = deriveState(s);
      expect(intendedContexts(st, override)).toEqual(['build', 'hostname-scan']);
      expect(buildManagedRuleset(REPO_CONFIG.branch_protection.default, st, override).rules
        .find((r) => r.type === 'required_status_checks').parameters.required_status_checks.map((c) => c.context))
        .toEqual(['build', 'hostname-scan']);
    }
  });

  it('merge-method drift is reported against config, not a hardcoded rebase-only ideal', () => {
    const snap = compliantSnapshot();
    snap.repo.body.allow_rebase_merge = true;
    const f = evaluateRepo(snap, std()).findings.filter((x) => x.rule === 'merge_methods' && x.drift);
    expect(f).toHaveLength(1);
    expect(f[0].intended).toBe('allow_rebase_merge=false');
  });
});

describe('managed and tag rulesets', () => {
  it('managed ruleset carries existing contexts, binds admins, keeps strictness off a queue', () => {
    const st = deriveState(compliantSnapshot('r'));
    const rs = buildManagedRuleset(REPO_CONFIG.branch_protection.default, st, std());
    expect(rs.bypass_actors).toEqual([]);
    const checks = rs.rules.find((r) => r.type === 'required_status_checks').parameters;
    expect(checks.required_status_checks.map((c) => c.context).sort()).toEqual(['build', 'hostname-scan']);
    expect(checks.strict_required_status_checks_policy).toBe(false);
    expect(rs.rules.map((r) => r.type)).toContain('required_signatures');
  });

  it('classic protection can go after a sync: its checks and their apps are in the managed ruleset', () => {
    const before = compliantSnapshot('r');
    // Classic protection requires two checks the ruleset lacks; one is bound to its own app.
    before.protection.body.required_status_checks = {
      strict: false, contexts: ['build', 'proofs', 'fuzz'],
      checks: [{ context: 'build', app_id: 15368 }, { context: 'proofs', app_id: 4242 }, { context: 'fuzz', app_id: null }]
    };
    const required = deriveState(before).allContexts;
    expect(required).toEqual(expect.arrayContaining(['build', 'hostname-scan', 'proofs', 'fuzz']));
    const written = buildManagedRuleset(REPO_CONFIG.branch_protection.default, deriveState(before), std());

    const after = compliantSnapshot('r');
    after.protection = err(404, 'Branch not protected');
    after.rulesets.items[0] = { ...after.rulesets.items[0], ...written };
    after.branchRules = ok(written.rules.map((r) => ({ ...r, ruleset_id: 100, ruleset_source_type: 'Repository' })));
    const state = deriveState(after);
    expect([...state.allContexts].sort()).toEqual([...required].sort());
    expect([...state.bindingContexts].sort()).toEqual([...required].sort());
    expect(state.contextApps.get('proofs')).toBe(4242);
    expect(drifted(evaluateRepo(after, std()))).not.toContain('required_checks');
  });

  it('a repo-level review count goes into the managed ruleset, so a sync keeps it (zwinger, 2026-12-02)', () => {
    const count = (name) => buildManagedRuleset(REPO_CONFIG.branch_protection.default, deriveState(compliantSnapshot(name)), std())
      .rules.find((r) => r.type === 'pull_request').parameters.required_approving_review_count;
    expect(count('zwinger')).toBe(1);
    expect(count('other')).toBe(0);
    // the live zwinger ruleset (count 1) matches, so ensureRepositoryRuleset leaves it unchanged
    const desired = buildManagedRuleset(REPO_CONFIG.branch_protection.default, deriveState(compliantSnapshot('zwinger')), std());
    const live = JSON.parse(JSON.stringify(desired));
    expect(rulesetsMatch(live, desired)).toBe(true);
    live.rules.find((r) => r.type === 'pull_request').parameters.required_approving_review_count = 0;
    expect(rulesetsMatch(live, desired)).toBe(false);
  });

  it('standards.repos.<repo>.required_approving_review_count must be an integer 0..6', () => {
    const withCount = (n) => {
      const cfg = JSON.parse(JSON.stringify(REPO_CONFIG));
      cfg.standards.repos.zwinger.required_approving_review_count = n;
      return validateStandards(cfg);
    };
    for (const bad of [-1, 1.5, '1', 7]) {
      expect(withCount(bad).join(' ')).toContain('standards.repos.zwinger.required_approving_review_count');
    }
    expect(withCount(1)).toEqual([]);
  });

  it('tag ruleset: the standard rules, the admin bypass, named tag-v-protection', () => {
    expect(buildTagRuleset(std())).toEqual({
      name: 'tag-v-protection', target: 'tag', enforcement: 'active',
      conditions: { ref_name: { include: ['refs/tags/v*'], exclude: [] } },
      rules: [{ type: 'deletion' }, { type: 'update' }], bypass_actors: [ADMIN]
    });
  });

  it('renders the stub template with pin and branch', () => {
    expect(renderWorkflowTemplate('a@__TEMPER_PIN__ [__TEMPER_DEFAULT_BRANCH__]', { pin: 'c'.repeat(40), defaultBranch: 'master' }))
      .toBe(`a@${'c'.repeat(40)} [master]`);
  });

  it('the stub template selects the self-hosted runner from an allowlist of trusted events', () => {
    const text = fs.readFileSync(path.join(__dirname, '..', '..', 'templates', 'workflows', 'hostname-scan.yml'), 'utf8');
    const runsOn = yaml.load(text).jobs['hostname-scan']['runs-on'];
    // self-hosted only for a push or a PR whose head is this repo
    expect(runsOn).toBe("${{ (github.event_name == 'push' || (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository)) && fromJSON('[\"self-hosted\",\"linux\",\"x64\",\"light\"]') || 'ubuntu-24.04' }}");
    expect(runsOn).not.toMatch(/event_name\s*!=/);
    expect(runsOn).not.toMatch(/head\.repo\.fork/);
  });

  it('the stub template routes each event to the expected runner', () => {
    const text = fs.readFileSync(path.join(__dirname, '..', '..', 'templates', 'workflows', 'hostname-scan.yml'), 'utf8');
    const expr = yaml.load(text).jobs['hostname-scan']['runs-on'].replace(/^\$\{\{\s*|\s*\}\}$/g, '');
    // A small evaluator for the subset the template uses: ( ) && || ==,
    // string literals, fromJSON('[...]') and three context names. It follows
    // GitHub's && / || value semantics (the operand value, not a boolean).
    const runner = (event, headRepo) => {
      const ctx = {
        'github.event_name': event,
        'github.event.pull_request.head.repo.full_name': headRepo,
        'github.repository': 'pulseengine/x'
      };
      const toks = expr.match(/fromJSON\('[^']*'\)|'[^']*'|&&|\|\||==|[()]|[\w.]+/g);
      let i = 0;
      const atom = () => {
        const t = toks[i++];
        if (t === '(') { const v = or(); i++; return v; }
        if (t.startsWith('fromJSON(')) return JSON.parse(t.slice(10, -2));
        if (t.startsWith("'")) return t.slice(1, -1);
        if (!(t in ctx)) throw new Error(`unknown name ${t}`);
        return ctx[t];
      };
      const eq = () => { let v = atom(); while (toks[i] === '==') { i++; v = v === atom(); } return v; };
      const and = () => { let v = eq(); while (toks[i] === '&&') { i++; const r = eq(); v = v ? r : v; } return v; };
      const or = () => { let v = and(); while (toks[i] === '||') { i++; const r = and(); v = v || r; } return v; };
      const v = or();
      expect(i).toBe(toks.length);
      return v;
    };
    const SELF = ['self-hosted', 'linux', 'x64', 'light'];
    expect(runner('push', null)).toEqual(SELF);
    expect(runner('pull_request', 'pulseengine/x')).toEqual(SELF);
    expect(runner('pull_request', 'someone/x')).toBe('ubuntu-24.04');
    expect(runner('pull_request', null)).toBe('ubuntu-24.04');
    for (const ev of ['merge_group', 'workflow_dispatch', 'schedule', 'pull_request_target', 'issue_comment', 'workflow_run']) {
      expect(runner(ev, 'pulseengine/x')).toBe('ubuntu-24.04');
    }
  });

  it('the stub template fails on an empty denylist wherever secrets are available', () => {
    const text = fs.readFileSync(path.join(__dirname, '..', '..', 'templates', 'workflows', 'hostname-scan.yml'), 'utf8');
    const steps = yaml.load(text).jobs['hostname-scan'].steps;
    const gate = steps.findIndex((s) => s.name === 'Denylist present');
    const scan = steps.findIndex((s) => String(s.uses || '').includes('/hostname-scan@'));
    expect(gate).toBeGreaterThanOrEqual(0);
    expect(gate).toBeLessThan(scan);
    expect(steps[gate].env.DENYLIST).toBe('${{ secrets.HOSTNAME_SCAN_DENYLIST }}');
    expect(steps[gate].run).toMatch(/exit 1/);
    // skipped only where GitHub withholds secrets: fork PRs and Dependabot
    expect(steps[gate].if).toBe("github.actor != 'dependabot[bot]' && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)");
    expect(steps[scan].with.denylist).toBe('${{ secrets.HOSTNAME_SCAN_DENYLIST }}');
  });
});

function recordingOctokit(existingRulesets = []) {
  const calls = [];
  return {
    calls,
    paginate: jest.fn().mockResolvedValue(existingRulesets),
    request: jest.fn().mockImplementation((route, params) => {
      calls.push([route, params]);
      if (route.startsWith('POST /repos/{owner}/{repo}/rulesets')) return Promise.resolve({ data: { id: 1 } });
      if (route.startsWith('GET /repos/{owner}/{repo}/rulesets/{ruleset_id}')) {
        return Promise.resolve({ data: existingRulesets.find((r) => r.id === params.ruleset_id) });
      }
      if (route.startsWith('GET /repos/{owner}/{repo}/git/ref')) return Promise.resolve({ data: { object: { sha: 'x' } } });
      if (route === 'GET /repos/{owner}/{repo}') return Promise.resolve({ data: { default_branch: 'main' } });
      if (route.startsWith('GET /repos/{owner}/{repo}/contents')) return Promise.reject(Object.assign(new Error('nf'), { status: 404 }));
      return Promise.resolve({ status: 200, data: { number: 3 } });
    })
  };
}

/** A repo requiring no check and with no stub: the zwinger#86 shape. */
function noChecksSnapshot(name = 'bare') {
  const snap = compliantSnapshot(name);
  snap.protection.body.required_status_checks = null;
  const strip = (rules) => rules.filter((r) => r.type !== 'required_status_checks');
  snap.rulesets.items[0].rules = strip(snap.rulesets.items[0].rules);
  snap.branchRules.body = strip(snap.branchRules.body);
  snap.workflows = ok([{ name: 'ci.yml', path: '.github/workflows/ci.yml' }]);
  return snap;
}

describe('auto-merge never on with 0 required checks (2026-12-02)', () => {
  const bp = REPO_CONFIG.branch_protection.default;
  const am = (ev) => ev.findings.find((f) => f.rule === 'auto_merge');
  const autoWrites = (kit) => kit.calls.filter((c) => c[0] === 'PATCH /repos/{owner}/{repo}' && 'allow_auto_merge' in c[1]);

  it('positive control: required checks binding and auto-merge on is no drift', () => {
    expect(am(evaluateRepo(compliantSnapshot('r'), std()))).toMatchObject({ drift: false, intended: 'true' });
  });

  it('auto-merge on, no check required or intended: drift, intended off, fixed by a sync', () => {
    const f = am(evaluateRepo(noChecksSnapshot(), std()));
    expect(f).toMatchObject({ drift: true, intended: 'false', fix: 'auto', actual: 'true with 0 required checks binding' });
    expect(f.note).toContain('required_checks');
  });

  it('auto-merge off on a repo with no checks is not drift', () => {
    const snap = noChecksSnapshot();
    snap.repo.body.allow_auto_merge = false;
    expect(am(evaluateRepo(snap, std()))).toMatchObject({ drift: false, intended: 'false' });
  });

  it('checks configured but not yet written: intended on, yet on today is still drift until the sync', () => {
    const s = std({ repos: { bare: { required_checks: ['ci'] } } });
    expect(am(evaluateRepo(noChecksSnapshot(), s))).toMatchObject({ drift: true, intended: 'true' });
  });

  it('a sync turns auto-merge off where no check exists', async () => {
    const snap = noChecksSnapshot();
    const kit = recordingOctokit([snap.rulesets.items[0]]);
    const { actions } = await enforceStandards(kit, 'pulseengine', bp, snap, std({ required_workflows: [] }), {});
    expect(autoWrites(kit).map((c) => c[1].allow_auto_merge)).toEqual([false]);
    expect(actions).toContain('auto-merge off (no required checks)');
  });

  it('a sync writes the checks first, then turns auto-merge on', async () => {
    const snap = noChecksSnapshot();
    snap.repo.body.allow_auto_merge = false;
    const kit = recordingOctokit([snap.rulesets.items[0]]);
    await enforceStandards(kit, 'pulseengine', bp, snap, std({ required_workflows: [], repos: { bare: { required_checks: ['ci'] } } }), {});
    const routes = kit.calls.map((c) => c[0]);
    const put = routes.indexOf('PUT /repos/{owner}/{repo}/rulesets/{ruleset_id}');
    const on = kit.calls.findIndex((c) => c[0] === 'PATCH /repos/{owner}/{repo}' && c[1].allow_auto_merge === true);
    expect(put).toBeGreaterThanOrEqual(0);
    expect(on).toBeGreaterThan(put);
  });

  it('no write when auto-merge already matches', async () => {
    const snap = compliantSnapshot('r');
    const kit = recordingOctokit([snap.rulesets.items[0]]);
    await enforceStandards(kit, 'pulseengine', bp, snap, std(), {});
    expect(autoWrites(kit)).toEqual([]);
  });
});

describe('enforceStandards', () => {
  const bp = REPO_CONFIG.branch_protection.default;

  it('classic bypass: narrow legacy fixes, managed ruleset with carried contexts, tag rulesets; never PUT protection', async () => {
    const snap = compliantSnapshot('r1');
    snap.protection.body.enforce_admins.enabled = false;
    snap.rulesets.items = [];
    snap.branchRules.body = [];
    const kit = recordingOctokit();
    const { actions } = await enforceStandards(kit, 'pulseengine', bp, snap, strict(), {});
    const routes = kit.calls.map((c) => c[0]);
    expect(routes).toContain('POST /repos/{owner}/{repo}/branches/{branch}/protection/enforce_admins');
    expect(routes).not.toContain('PUT /repos/{owner}/{repo}/branches/{branch}/protection');
    const created = kit.calls.filter((c) => c[0] === 'POST /repos/{owner}/{repo}/rulesets').map((c) => c[1]);
    expect(created.map((r) => r.name)).toEqual([
      'temper-default-branch-protection', 'tag-v-protection']);
    const checks = created[0].rules.find((r) => r.type === 'required_status_checks');
    // hostname-scan is a required workflow temper names: bound to Actions;
    // build was carried over unbound and stays that way.
    expect(checks.parameters.required_status_checks).toEqual([{ context: 'build' }, { context: 'hostname-scan', integration_id: 15368 }]);
    expect(actions).toEqual(expect.arrayContaining(['classic protection: enforce_admins on']));
  });

  it('an accepted enforce_admins deviation is never written; a stricter tag shape is left alone', async () => {
    const snap = compliantSnapshot('r1');
    snap.protection.body.enforce_admins.enabled = false;
    snap.rulesets.items = [...snap.rulesets.items.filter((r) => r.target !== 'tag'), ...oldTagRulesets()];
    const kit = recordingOctokit([snap.rulesets.items[0]]);
    await enforceStandards(kit, 'pulseengine', bp, snap, std(), {});
    const routes = kit.calls.map((c) => c[0]);
    expect(routes).not.toContain('POST /repos/{owner}/{repo}/branches/{branch}/protection/enforce_admins');
    expect(kit.calls.some((c) => c[1]?.target === 'tag')).toBe(false);
  });

  it('strips bypass actors from a foreign repo ruleset, keeping its rules', async () => {
    const snap = compliantSnapshot('r');
    const foreign = { id: 300, name: 'their-ruleset', target: 'branch', enforcement: 'active', source_type: 'Repository',
      conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
      rules: [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'x' }] } }],
      bypass_actors: [ADMIN] };
    snap.rulesets.items.push(foreign);
    snap.branchRules.body.push({ type: 'required_status_checks', ruleset_id: 300, parameters: foreign.rules[0].parameters });
    const kit = recordingOctokit([snap.rulesets.items[0], foreign]);
    await enforceStandards(kit, 'pulseengine', bp, snap, std(), {});
    const put = kit.calls.find((c) => c[0] === 'PUT /repos/{owner}/{repo}/rulesets/{ruleset_id}' && c[1].ruleset_id === 300);
    expect(put[1]).toMatchObject({ bypass_actors: [], rules: foreign.rules, name: 'their-ruleset' });
    expect(kit.calls.some((c) => c[0].startsWith('PUT') && c[1].ruleset_id === 300 && c[1].bypass_actors.length)).toBe(false);
  });

  it('does not touch an org-sourced ruleset (reported for the owner instead)', async () => {
    const snap = compliantSnapshot('r');
    snap.rulesets.items.push({ id: 400, name: 'org', target: 'branch', enforcement: 'active', source_type: 'Organization',
      conditions: {}, rules: [{ type: 'deletion' }], bypass_actors: [ADMIN] });
    snap.branchRules.body.push({ type: 'deletion', ruleset_id: 400 });
    expect(evaluateRepo(snap, std()).findings.find((f) => f.rule === 'no_bypass').fix).toBe('owner');
    const kit = recordingOctokit([snap.rulesets.items[0]]);
    await enforceStandards(kit, 'pulseengine', bp, snap, std(), {});
    expect(kit.calls.some((c) => c[1]?.ruleset_id === 400 && c[0].startsWith('PUT'))).toBe(false);
  });

  it('switches classic strict off on a live queue repo via the narrow endpoint', async () => {
    const snap = compliantSnapshot('q');
    snap.protection.body.required_status_checks.strict = true;
    snap.branchRules.body.push({ type: 'merge_queue', ruleset_id: 55 });
    snap.rulesets.items.push({ id: 55, name: 'queue', target: 'branch', enforcement: 'active', source_type: 'Repository', bypass_actors: [],
      conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } }, rules: [{ type: 'merge_queue' }] });
    const kit = recordingOctokit([snap.rulesets.items[0]]);
    await enforceStandards(kit, 'pulseengine', bp, snap, std({ merge_queue_repos: ['q'] }), {});
    const patch = kit.calls.find((c) => c[0] === 'PATCH /repos/{owner}/{repo}/branches/{branch}/protection/required_status_checks');
    expect(patch[1]).toMatchObject({ strict: false });
  });

  it('never writes the stub: an absent pinned stub is reported, the other fixes still land', async () => {
    const snap = compliantSnapshot('r');
    snap.workflows = ok([]);
    snap.protection.body.enforce_admins.enabled = false;
    const pinned = strict({ required_workflows: [{ ...std().required_workflows[0], pin: 'd'.repeat(40) }] });
    const kit = recordingOctokit([snap.rulesets.items[0]]);
    const { evaluation, actions } = await enforceStandards(kit, 'pulseengine', REPO_CONFIG.branch_protection.default, snap, pinned);
    // a fix before the stub step still lands
    expect(actions).toContain('classic protection: enforce_admins on');
    expect(actions.some((a) => a.includes('hostname-scan'))).toBe(false);
    const routes = kit.calls.map((c) => c[0]);
    expect(routes.some((r) => r.startsWith('PUT /repos/{owner}/{repo}/contents/'))).toBe(false);
    expect(routes).not.toContain('POST /repos/{owner}/{repo}/git/refs');
    expect(routes).not.toContain('POST /repos/{owner}/{repo}/pulls');
    expect(evaluation.findings.find((x) => x.rule === 'hostname_scan')).toMatchObject({ drift: true, fix: 'owner' });
  });

  it('does nothing on unenforceable or fork repos', async () => {
    const snap = compliantSnapshot('w');
    snap.repo.body.fork = true;
    const kit = recordingOctokit();
    expect((await enforceStandards(kit, 'o', bp, snap, std(), {})).actions).toEqual([]);
    expect(kit.calls).toEqual([]);
  });
});

describe('snapshots', () => {
  it('fetchSnapshot records statuses instead of throwing', async () => {
    const kit = {
      request: jest.fn().mockImplementation((route) => {
        if (route === 'GET /repos/{owner}/{repo}') return Promise.resolve({ status: 200, data: { default_branch: 'main' } });
        if (route.endsWith('/protection')) return Promise.reject(Object.assign(new Error('Branch not protected'), { status: 404 }));
        if (route.endsWith('/rulesets')) return Promise.resolve({ status: 200, data: [{ id: 1 }] });
        if (route.endsWith('{ruleset_id}')) return Promise.resolve({ status: 200, data: { id: 1, name: 'x', bypass_actors: [] } });
        return Promise.resolve({ status: 200, data: [] });
      })
    };
    const snap = await fetchSnapshot(kit, 'o', 'r');
    expect(snap.protection).toEqual({ status: 404, body: { message: 'Branch not protected' } });
    expect(snap.rulesets.items).toEqual([{ id: 1, name: 'x', bypass_actors: [] }]);
  });

  it('fetchSnapshot reads same-org sha-pinned reusable workflows at the pin, and nothing else', async () => {
    const sha = 'd'.repeat(40);
    const ci = `on: [pull_request]
jobs:
  required: { uses: o/shared/.github/workflows/required.yml@${sha} }
  tagged: { uses: o/shared/.github/workflows/required.yml@v2 }
  foreign: { uses: x/shared/.github/workflows/required.yml@${sha} }
`;
    const b64 = (t) => Buffer.from(t).toString('base64');
    const calls = [];
    const kit = {
      request: jest.fn().mockImplementation((route, p) => {
        if (route === 'GET /repos/{owner}/{repo}') return Promise.resolve({ status: 200, data: { default_branch: 'main' } });
        if (route.endsWith('{path}')) {
          calls.push(`${p.owner}/${p.repo}/${p.path}@${p.ref}`);
          if (p.path === '.github/workflows') return Promise.resolve({ status: 200, data: [{ name: 'ci.yml', path: '.github/workflows/ci.yml' }] });
          if (p.path === '.github/workflows/ci.yml' && p.repo === 'r') return Promise.resolve({ status: 200, data: { content: b64(ci) } });
          if (p.repo === 'shared') return Promise.resolve({ status: 200, data: { content: b64('jobs: {}') } });
          return Promise.reject(Object.assign(new Error('Not Found'), { status: 404 }));
        }
        return Promise.resolve({ status: 200, data: [] });
      })
    };
    const snap = await fetchSnapshot(kit, 'o', 'r');
    expect(calls.filter((c) => c.startsWith('o/shared') || c.startsWith('x/'))).toEqual([`o/shared/.github/workflows/required.yml@${sha}`]);
    expect(snap.remoteWorkflows).toEqual([
      { uses: `o/shared/.github/workflows/required.yml@${sha}`, text: 'jobs: {}' },
      { uses: 'o/shared/.github/workflows/required.yml@v2', reason: 'ref "v2" is not a full commit sha, so it is not read' },
      { uses: `x/shared/.github/workflows/required.yml@${sha}`, reason: 'another org (x) is not read' }
    ]);
  });

  it('loadSnapshotDir reads a sweep cache and evaluates like the live snapshot', () => {
    const live = compliantSnapshot('fromdisk');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'temper-snap-'));
    const repoDir = path.join(dir, 'fromdisk');
    fs.mkdirSync(repoDir);
    const w = (f, v) => fs.writeFileSync(path.join(repoDir, f), JSON.stringify(v));
    w('repo.json', live.repo);
    w('protection.json', live.protection);
    w('branch_rules.json', live.branchRules);
    w('rulesets_list.json', ok(live.rulesets.items.map((r) => ({ id: r.id, name: r.name }))));
    for (const r of live.rulesets.items) w(`ruleset_${r.id}.json`, ok(r));
    w('workflows.json', live.workflows);
    w('workflow_texts.json', live.workflowTexts);
    const fromDisk = loadSnapshotDir(repoDir);
    expect(evaluateRepo(fromDisk, std())).toEqual(evaluateRepo(live, std()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// temper#100: a single required context ("required / verdict") is the whole
// gate, so a check temper names must come from GitHub Actions, not from any
// app that posts a status under that name.
describe('required checks are bound to the app that reports them', () => {
  const bound = (rs) => rs.rules.find((r) => r.type === 'required_status_checks').parameters.required_status_checks;

  it('every check from standards.repos.<repo>.required_checks is bound to Actions', () => {
    const s = std({ repos: { r: { required_checks: ['required / verdict', 'baseline / guard'] } } });
    const st = deriveState(compliantSnapshot('r'));
    const checks = bound(buildManagedRuleset(REPO_CONFIG.branch_protection.default, st, s));
    expect(checks.filter((c) => c.context !== 'hostname-scan')).toEqual([
      { context: 'required / verdict', integration_id: 15368 },
      { context: 'baseline / guard', integration_id: 15368 }
    ]);
    expect(checks.every((c) => c.integration_id === 15368)).toBe(true);
  });

  it('no repo in config.yml requires a check that needs a macOS runner (owner, 2026-12-03 and 2026-12-10)', () => {
    const named = Object.entries(REPO_CONFIG.standards.repos).flatMap(([repo, r]) => (r.required_checks || []).map((c) => `${repo}: ${c}`));
    expect(named.length).toBeGreaterThan(30);
    expect(named.filter((c) => /mac-?\s?os|seatbelt|darwin|apple/i.test(c))).toEqual([]);
    // Each keeps its Linux gate.
    expect(REPO_CONFIG.standards.repos.rules_ordeal.required_checks).toEqual(['bazel test (ubuntu-24.04)']);
    expect(REPO_CONFIG.standards.repos.zwinger.required_checks).toContain('Linux confinement (self-hosted x64)');
  });

  it('zwinger from config.yml: its 10 checks bound to Actions and one approving review (2026-12-02; macOS off the gate 2026-12-10)', () => {
    const snap = compliantSnapshot('zwinger');
    const rs = buildManagedRuleset(REPO_CONFIG.branch_protection.default, deriveState(snap), std());
    const named = bound(rs).filter((c) => REPO_CONFIG.standards.repos.zwinger.required_checks.includes(c.context));
    expect(named).toHaveLength(10);
    expect(REPO_CONFIG.standards.repos.zwinger.required_checks).not.toContain('macOS confinement (seatbelt)');
    expect(named.every((c) => c.integration_id === 15368)).toBe(true);
    expect(rs.rules.find((r) => r.type === 'pull_request').parameters.required_approving_review_count).toBe(1);
  });

  it('a carried-over context keeps its app (legacy app_id or ruleset integration_id)', () => {
    const snap = compliantSnapshot('r');
    snap.protection.body.required_status_checks.checks = [{ context: 'build', app_id: 4242 }];
    let checks = bound(buildManagedRuleset(REPO_CONFIG.branch_protection.default, deriveState(snap), std()));
    expect(checks).toContainEqual({ context: 'build', integration_id: 4242 });

    const snap2 = compliantSnapshot('r');
    snap2.rulesets.items[0].rules[4].parameters.required_status_checks[0] = { context: 'build', integration_id: 777 };
    snap2.branchRules.body[4].parameters.required_status_checks[0] = { context: 'build', integration_id: 777 };
    checks = bound(buildManagedRuleset(REPO_CONFIG.branch_protection.default, deriveState(snap2), std()));
    expect(checks).toContainEqual({ context: 'build', integration_id: 777 });
  });

  it('a named context bound to another app is rebound to Actions and reported until then', () => {
    const snap = compliantSnapshot('r');
    for (const rules of [snap.rulesets.items[0].rules, snap.branchRules.body]) {
      rules[4].parameters.required_status_checks[1] = { context: 'hostname-scan', integration_id: 4242 };
    }
    const checks = bound(buildManagedRuleset(REPO_CONFIG.branch_protection.default, deriveState(snap), std()));
    expect(checks).toContainEqual({ context: 'hostname-scan', integration_id: 15368 });
    expect(evaluateRepo(snap, std()).findings.find((f) => f.rule === 'check_source').drift).toBe(true);
  });

  it('a binding only in a bypassable ruleset does not count as bound', () => {
    const snap = compliantSnapshot('r');
    snap.rulesets.items[0].bypass_actors = [ADMIN];
    expect(evaluateRepo(snap, std()).findings.find((f) => f.rule === 'check_source').drift).toBe(true);
  });

  it('a context named like an Object.prototype key is not confused with a binding', () => {
    const snap = compliantSnapshot('r');
    for (const rules of [snap.rulesets.items[0].rules, snap.branchRules.body]) {
      rules[4].parameters.required_status_checks.push({ context: '__proto__' }, { context: 'constructor' });
    }
    const checks = bound(buildManagedRuleset(REPO_CONFIG.branch_protection.default, deriveState(snap), std()));
    expect(checks).toContainEqual({ context: '__proto__' });
    expect(checks).toContainEqual({ context: 'constructor' });
  });

  it('a context carried over unbound stays unbound (temper cannot know its app)', () => {
    const checks = bound(buildManagedRuleset(REPO_CONFIG.branch_protection.default, deriveState(compliantSnapshot('r')), std()));
    expect(checks).toContainEqual({ context: 'build' });
  });

  it('check_source: positive control clean; a named check accepted from any app is drift', () => {
    const clean = evaluateRepo(compliantSnapshot('r'), std()).findings.find((f) => f.rule === 'check_source');
    expect(clean.drift).toBe(false);
    const snap = compliantSnapshot('r');
    for (const rules of [snap.rulesets.items[0].rules, snap.branchRules.body]) {
      rules[4].parameters.required_status_checks[1] = { context: 'hostname-scan' };
    }
    const f = evaluateRepo(snap, std()).findings.find((x) => x.rule === 'check_source');
    expect(f).toMatchObject({ drift: true, fix: 'auto' });
    expect(f.actual).toContain('hostname-scan');
  });

  it('a bound ruleset matches what temper builds, so a sync does not re-PUT it', () => {
    const snap = compliantSnapshot('r');
    const desired = buildManagedRuleset(REPO_CONFIG.branch_protection.default, deriveState(snap), std());
    // The fixture's pull_request rule carries no parameters; give it the ones
    // temper sets, so only the status-check bindings are under test.
    const actual = structuredClone(snap.rulesets.items[0]);
    actual.rules[3].parameters = desired.rules.find((r) => r.type === 'pull_request').parameters;
    expect(rulesetsMatch(actual, desired)).toBe(true);
    // Negative control: the same ruleset without the binding is drift.
    actual.rules[4].parameters.required_status_checks[1] = { context: 'hostname-scan' };
    expect(rulesetsMatch(actual, desired)).toBe(false);
  });
});

describe('per-repo release-tag patterns (standards.repos.<repo>.tag_include)', () => {
  const bp = REPO_CONFIG.branch_protection.default;
  const falcon = (snap) => {
    for (const r of snap.rulesets.items.filter((x) => x.target === 'tag')) {
      r.conditions.ref_name.include = ['refs/tags/v*', 'refs/tags/falcon-v*'];
    }
    return snap;
  };

  it('config.yml holds relay to v* and falcon-v*, every other repo to v*', () => {
    expect(std().repos.relay.tag_include).toEqual(['refs/tags/v*', 'refs/tags/falcon-v*']);
    expect(evaluateRepo(compliantSnapshot('relay'), std()).tags.include).toEqual(['refs/tags/v*', 'refs/tags/falcon-v*']);
    expect(evaluateRepo(compliantSnapshot('sieve'), std()).tags.include).toEqual(['refs/tags/v*']);
  });

  it('v*-only rulesets leave relay drifting: no ruleset covers falcon-v1.0.0', () => {
    const f = evaluateRepo(compliantSnapshot('relay'), std()).findings.find((x) => x.rule === 'tag_protection');
    expect(f).toMatchObject({ drift: true, intended: 'refs/tags/v*,refs/tags/falcon-v*: rules deletion+update, bypass only RepositoryRole:5' });
    expect(f.note).toBe('no active tag ruleset covers it');
  });

  it('positive control: rulesets covering both patterns are ok for relay', () => {
    const f = evaluateRepo(falcon(compliantSnapshot('relay')), std()).findings.find((x) => x.rule === 'tag_protection');
    expect(f.drift).toBe(false);
  });

  it('every pattern must be covered: falcon-v*-only rulesets leave v* drifting', () => {
    const snap = compliantSnapshot('relay');
    for (const r of snap.rulesets.items.filter((x) => x.target === 'tag')) r.conditions.ref_name.include = ['refs/tags/falcon-v*'];
    const f = evaluateRepo(snap, std()).findings.find((x) => x.rule === 'tag_protection');
    expect(f.note).toBe('no active tag ruleset covers it');
  });

  it('enforcement builds relay\'s tag ruleset on both patterns', async () => {
    const snap = compliantSnapshot('relay');
    snap.rulesets.items = snap.rulesets.items.filter((r) => r.target !== 'tag');
    const kit = recordingOctokit();
    await enforceStandards(kit, 'pulseengine', bp, snap, std(), {});
    const tags = kit.calls.filter((c) => c[0] === 'POST /repos/{owner}/{repo}/rulesets' && c[1].target === 'tag').map((c) => c[1]);
    expect(tags.map((t) => t.name)).toEqual(['tag-v-protection']);
    for (const t of tags) expect(t.conditions.ref_name.include).toEqual(['refs/tags/v*', 'refs/tags/falcon-v*']);
  });

  it('the builders default to the org patterns', () => {
    expect(buildTagRuleset(std()).conditions.ref_name.include).toEqual(['refs/tags/v*']);
    expect(buildTagRuleset(std(), ['refs/tags/x*']).conditions.ref_name.include).toEqual(['refs/tags/x*']);
  });

  it('accepted_deviations and the tag standard are validated', () => {
    const v = (s) => validateStandards({ standards: { enabled: true, ...s } }).filter((e) => !e.includes('requires branch_protection'));
    expect(v({ accepted_deviations: ['enforce_admins', 'required_reviews'] })).toEqual([]);
    expect(v({ accepted_deviations: ['signatures'] })).toEqual(['standards.accepted_deviations must list only: enforce_admins, required_reviews']);
    expect(v({ tag_protection: { rules: ['deletion', 'rename'] } }).join()).toMatch(/tag_protection.rules/);
    expect(v({ tag_protection: { rules: [] } }).join()).toMatch(/tag_protection.rules/);
    expect(v({ tag_protection: { bypass_actors: [{}] } }).join()).toMatch(/bypass_actors/);
    expect(v({ tag_protection: { name: '' } }).join()).toMatch(/tag_protection.name/);
  });

  it('tag_include must be a non-empty list of refs/tags/ patterns', () => {
    const bad = (v) => validateStandards({ standards: { enabled: true, repos: { r: { tag_include: v } } } })
      .filter((e) => e.includes('tag_include'));
    expect(bad(['refs/tags/falcon-v*'])).toEqual([]);
    for (const v of [[], 'refs/tags/v*', ['falcon-v*'], [7]]) expect(bad(v).join()).toMatch(/tag_include/);
  });
});
