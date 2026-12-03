import { jest } from '@jest/globals';
import { labelsSynced } from '../../src/report.js';
import { reconcileDependabotLabels } from '../../src/report-sweep.js';

const DEP = 'version: 2\nupdates:\n  - package-ecosystem: cargo\n    directory: /\n    schedule: {interval: monthly}\n    labels: [dependencies, rust]\n  - package-ecosystem: github-actions\n    directory: /\n    schedule: {interval: monthly}\n    labels: [dependencies]\n';
const snap = (file, labels) => ({ dependabotFile: file, repoLabels: labels });
const ok = (text) => ({ status: 200, text });
const have = (...names) => ({ status: 200, names });

describe('labels.synced', () => {
  it('every named label exists: ok', () => {
    expect(labelsSynced(snap(ok(DEP), have('dependencies', 'rust', 'bug')))).toEqual({
      check: { id: 'labels.synced', ok: true, severity: 'low', code: 'ok' }, missing: []
    });
  });
  it('a named label is absent: missing, with the names for the log', () => {
    expect(labelsSynced(snap(ok(DEP), have('rust', 'bug')))).toEqual({
      check: { id: 'labels.synced', ok: false, severity: 'low', code: 'missing' }, missing: ['dependencies']
    });
  });
  it('negative control: names compare case-insensitively, as on GitHub', () => {
    expect(labelsSynced(snap(ok(DEP), have('Dependencies', 'RUST'))).check.code).toBe('ok');
  });
  it('no dependabot.yml: not_applicable', () => {
    expect(labelsSynced(snap({ status: 404, text: null }, null)).check).toEqual({ id: 'labels.synced', ok: true, severity: 'low', code: 'not_applicable' });
  });
  it('a dependabot.yml without labels: ok without reading labels', () => {
    expect(labelsSynced(snap(ok('version: 2\nupdates:\n  - package-ecosystem: npm\n    directory: /\n'), null)).check.code).toBe('ok');
  });
  it('an unparsable dependabot.yml: unknown (ok null)', () => {
    expect(labelsSynced(snap(ok('updates: [\n'), have())).check).toEqual({ id: 'labels.synced', ok: null, severity: 'low', code: 'unknown' });
  });
  it('unreadable file or labels: error_* (ok null), never ok', () => {
    expect(labelsSynced(snap({ status: 500, text: null }, null)).check.code).toBe('error_api');
    expect(labelsSynced(snap({ status: 403, text: null }, null)).check.code).toBe('error_permission');
    expect(labelsSynced(snap(ok(DEP), { status: 502, names: [] })).check).toMatchObject({ code: 'error_api', ok: null });
    expect(labelsSynced(snap(ok(DEP), null)).check.code).toBe('error_api');
  });
  it('an alias-amplified dependabot.yml is walked within bounds', () => {
    const labels = Array.from({ length: 2000 }, (_, i) => `l${i}`);
    const text = `x: &e {package-ecosystem: npm, directory: /, labels: [${labels.join(', ')}]}\nupdates: [${Array(20000).fill('*e').join(', ')}]\n`;
    const t0 = Date.now();
    const r = labelsSynced(snap(ok(text), have()));
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r.check.code).toBe('missing');
    expect(r.missing).toHaveLength(50); // one entry's first 50 labels
  });
  it('an older snapshot without the read yields no check', () => {
    expect(labelsSynced({})).toBeNull();
  });
});

describe('reconcileDependabotLabels', () => {
  function kit({ failRepo } = {}) {
    const created = [];
    return {
      created,
      paginate: jest.fn(async (_r, p) => {
        if (p.repo === failRepo) throw Object.assign(new Error('nope'), { status: 403 });
        return [{ name: 'bug' }];
      }),
      request: jest.fn(async (r, p) => { created.push(`${p.repo}:${p.name}`); return { status: 201, data: {} }; })
    };
  }
  it('creates only labels temper manages; others are left to the repo', async () => {
    const k = kit();
    const res = await reconcileDependabotLabels(k, 'pulseengine', [{ repo: 'scry', missing: ['dependencies', 'rust'] }], ['dependencies']);
    expect(k.created).toEqual(['scry:dependencies']);
    expect(res).toEqual([{ repo: 'scry', created: ['dependencies'] }]);
  });
  it('negative control: nothing managed is missing, nothing is written', async () => {
    const k = kit();
    expect(await reconcileDependabotLabels(k, 'pulseengine', [{ repo: 'kapsel', missing: ['rust'] }], ['dependencies'])).toEqual([]);
    expect(k.request).not.toHaveBeenCalled();
  });
  it('one repo failing does not stop the next', async () => {
    const k = kit({ failRepo: 'scry' });
    const res = await reconcileDependabotLabels(k, 'pulseengine',
      [{ repo: 'scry', missing: ['dependencies'] }, { repo: 'sieve', missing: ['dependencies'] }], ['dependencies']);
    expect(res).toEqual([{ repo: 'scry', created: [], failed: true }, { repo: 'sieve', created: ['dependencies'] }]);
    expect(k.created).toEqual(['sieve:dependencies']);
  });
});
