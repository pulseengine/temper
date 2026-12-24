import fs from 'fs';
import path from 'path';
import * as yaml from 'js-yaml';
import { autoApply, autoApplySettings } from '../../src/auto-apply.js';
import { validateConfig } from '../../src/schema.js';

const REPO_CONFIG = yaml.load(fs.readFileSync(path.join(__dirname, '..', '..', 'config.yml'), 'utf8'));
const withList = (repos, enabled = true) => ({ ...REPO_CONFIG, report: { ...REPO_CONFIG.report, auto_apply: { enabled, repos } } });
const snap = (name, status = 200) => ({ name, repo: { status, body: { name, default_branch: 'main', fork: false } } });

function spies({ failOn = null } = {}) {
  const fetched = [];
  const enforced = [];
  return {
    fetched,
    enforced,
    fetch: async (_o, _org, name) => { fetched.push(name); return name === 'gone' ? snap(name, 403) : snap(name); },
    enforce: async (_o, _org, _pc, s, std) => {
      if (s.name === failOn) throw new Error('PUT refused');
      enforced.push({ repo: s.name, workflows: std.required_workflows.length });
      return { evaluation: { scope: 'enforced' }, actions: s.name === 'drifty' ? ['ruleset "x": updated'] : [] };
    }
  };
}

describe('auto-apply after a report sweep (owner, 2026-12-02, option ii)', () => {
  it('config.yml ships it off with an empty list, and that applies nothing', async () => {
    expect(autoApplySettings(REPO_CONFIG)).toEqual({ enabled: false, repos: [] });
    expect(validateConfig(REPO_CONFIG).valid).toBe(true);
    const s = spies();
    expect(await autoApply({}, 'pulseengine', ['a'], REPO_CONFIG, s)).toEqual([]);
    expect(s.fetched).toEqual([]);
  });

  it('a list with enabled false applies nothing (negative control)', async () => {
    const s = spies();
    expect(await autoApply({}, 'pulseengine', ['drifty'], withList(['drifty'], false), s)).toEqual([]);
    expect(s.enforced).toEqual([]);
  });

  it('writes only on listed repos, with the required workflows a sync has', async () => {
    const s = spies();
    const res = await autoApply({}, 'pulseengine', ['drifty', 'clean', 'other'], withList(['drifty', 'clean']), s);
    expect(s.enforced).toEqual([{ repo: 'drifty', workflows: REPO_CONFIG.standards.required_workflows.length }, { repo: 'clean', workflows: REPO_CONFIG.standards.required_workflows.length }]);
    expect(s.fetched).not.toContain('other');
    expect(res).toEqual([
      { repo: 'drifty', action: 'applied', scope: 'enforced', actions: ['ruleset "x": updated'] },
      { repo: 'clean', action: 'unchanged', scope: 'enforced', actions: [] }
    ]);
  });

  it('a listed repo the sweep did not report on is skipped without a read', async () => {
    const s = spies();
    const res = await autoApply({}, 'pulseengine', ['clean'], withList(['typo', 'clean']), s);
    expect(res[0]).toEqual({ repo: 'typo', action: 'skipped' });
    expect(s.fetched).toEqual(['clean']);
  });

  it('one repo failing or unreadable does not stop the rest', async () => {
    const s = spies({ failOn: 'drifty' });
    const res = await autoApply({}, 'pulseengine', ['gone', 'drifty', 'clean'], withList(['gone', 'drifty', 'clean']), s);
    expect(res.map((r) => [r.repo, r.action])).toEqual([['gone', 'failed'], ['drifty', 'failed'], ['clean', 'unchanged']]);
    expect(s.enforced.map((e) => e.repo)).toEqual(['clean']);
  });

  it('standards off applies nothing', async () => {
    const s = spies();
    const cfg = { ...withList(['drifty']), standards: { ...REPO_CONFIG.standards, enabled: false } };
    expect(await autoApply({}, 'pulseengine', ['drifty'], cfg, s)).toEqual([]);
    expect(s.fetched).toEqual([]);
  });

  it('the schema wants an object with a boolean and distinct repo names', () => {
    const bad = (aa) => validateConfig({ ...REPO_CONFIG, report: { ...REPO_CONFIG.report, auto_apply: aa } }).valid;
    expect(bad({ enabled: true, repos: ['rules_ordeal', 'sieve'] })).toBe(true);
    expect(bad({ enabled: 'yes' })).toBe(false);
    expect(bad({ repos: 'sieve' })).toBe(false);
    expect(bad({ repos: ['sieve', 'sieve'] })).toBe(false);
    expect(bad({ repos: ['pulseengine/sieve'] })).toBe(false);
    expect(bad(['sieve'])).toBe(false);
  });
});
