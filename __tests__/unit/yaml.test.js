import fs from 'fs';
import path from 'path';
import { loadYaml, dumpYaml } from '../../src/yaml.js';

describe('src/yaml.js keeps js-yaml 4 semantics on js-yaml 5', () => {
  it('input with no document reads as undefined, not an error', () => {
    for (const s of ['', '   \n', '\n\n', '# only a comment\n', '  # indented\r\n# two\r\n', '﻿']) {
      expect(loadYaml(s)).toBeUndefined();
    }
  });

  it('a real document still parses, and a syntax error still throws (negative control)', () => {
    expect(loadYaml('a: 1\n# trailing\n')).toEqual({ a: 1 });
    expect(loadYaml('---\n')).toBeNull();
    expect(loadYaml('# lead\non: push\n')).toEqual({ on: 'push' });
    expect(() => loadYaml('a: [1,\n')).toThrow();
  });

  it('dump round-trips through load', () => {
    const v = { version: 2, updates: [{ 'package-ecosystem': 'npm', directory: '/' }] };
    expect(loadYaml(dumpYaml(v, { noRefs: true }))).toEqual(v);
  });

  it('src/ imports js-yaml only through src/yaml.js (v5 has no default export)', () => {
    const dir = path.join(__dirname, '..', '..', 'src');
    const offenders = fs.readdirSync(dir)
      .filter((f) => f.endsWith('.js') && f !== 'yaml.js')
      .filter((f) => /['"]js-yaml['"]/.test(fs.readFileSync(path.join(dir, f), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
