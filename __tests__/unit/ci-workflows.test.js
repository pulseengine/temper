/**
 * The workflows temper runs, and the one it distributes: every job has a time
 * limit, wasmtime is not older than the fixed release, and the hostname scan
 * fails without its denylist.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as yaml from 'js-yaml';

const ROOT = path.resolve(__dirname, '..', '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const inDir = (dir) => fs.readdirSync(path.join(ROOT, dir)).filter((f) => /\.ya?ml$/.test(f))
  .map((f) => ({ file: `${dir}/${f}`, text: read(dir, f) }));
const OWN = inDir('.github/workflows');
const ALL = [...OWN, ...inDir('templates/workflows')].map((w) => ({ ...w, jobs: yaml.load(w.text).jobs }));

describe('time limits', () => {
  const jobs = ALL.flatMap(({ file, jobs }) => Object.entries(jobs).map(([name, job]) => [`${file} ${name}`, job]));

  it('all workflows are looked at', () => {
    expect(OWN.map((w) => path.basename(w.file)).sort()).toEqual(['ci.yml', 'readme-blocks-release.yml', 'triage-release.yml']);
    expect(jobs.length).toBeGreaterThanOrEqual(20);
  });

  // GitHub's own limit is six hours.
  it.each(jobs)('%s stops within an hour', (_name, job) => {
    expect(Number.isInteger(job['timeout-minutes'])).toBe(true);
    expect(job['timeout-minutes']).toBeGreaterThan(0);
    expect(job['timeout-minutes']).toBeLessThanOrEqual(60);
  });
});

describe('wasmtime (RUSTSEC-2026-0691, RUSTSEC-2026-0693)', () => {
  const numbers = (v) => v.split('.').map(Number);
  const atLeast = (v, floor) => {
    const [a, b] = [numbers(v), numbers(floor)];
    const i = a.findIndex((x, k) => x !== b[k]);
    return i === -1 || a[i] > b[i];
  };

  it('control: the comparison is by number', () => {
    expect(['50.0.1', '51.0.1', '9.9.9'].map((v) => atLeast(v, '51.0.2'))).toEqual([false, false, false]);
    expect(['51.0.2', '51.0.10', '52.0.0', '100.0.0'].map((v) => atLeast(v, '51.0.2'))).toEqual([true, true, true, true]);
  });

  it('every version a workflow downloads or names is the fixed one or newer', () => {
    const named = OWN.flatMap(({ file, text }) =>
      [...text.matchAll(/(?:WASMTIME_VERSION:\s*|wasmtime )v(\d+\.\d+\.\d+)/g)].map((m) => [file, m[1]]));
    expect(named.length).toBeGreaterThanOrEqual(3);
    expect(named.filter(([, v]) => !atLeast(v, '51.0.2'))).toEqual([]);
  });

  it('the pinned toolchain layer is the one that carries it, or newer', () => {
    const layer = /^layer\s*=\s*"(\d+\.\d+\.\d+)"$/m.exec(read('varve.toml'))[1];
    expect(atLeast(layer, '2026.12.5')).toBe(true);
  });
});

describe('the hostname scan does not pass without its denylist', () => {
  const scans = ALL.filter((w) => w.jobs['hostname-scan']).map((w) => [w.file, w.jobs['hostname-scan'].steps]);

  it('temper\'s own job and the distributed stub are looked at', () => {
    expect(scans.map(([file]) => file)).toEqual(['.github/workflows/ci.yml', 'templates/workflows/hostname-scan.yml']);
  });

  it.each(scans)('%s', (_file, steps) => {
    const scan = steps.findIndex((s) => /\/hostname-scan(@|$)/.test(s.uses || ''));
    const gate = steps.findIndex((s) => s.name === 'Denylist present');
    expect(gate).toBeGreaterThanOrEqual(0);
    expect(gate).toBeLessThan(scan);
    expect(steps[scan].with.denylist).toBe(steps[gate].env.DENYLIST);
    expect(steps[gate]['continue-on-error']).toBeUndefined();
    // Only fork pull requests and Dependabot, which get no secrets, go without.
    expect(steps[gate].if).toBe("github.actor != 'dependabot[bot]' && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)");

    const run = (DENYLIST) => spawnSync('bash', ['-e', '-c', steps[gate].run], { env: { PATH: process.env.PATH, DENYLIST } }).status;
    expect(['', ' ', '\n\t \n'].map(run)).toEqual([1, 1, 1]);
    expect(run('some-name\n')).toBe(0);
  });
});
