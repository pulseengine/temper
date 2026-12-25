// REQ-001: temper never updates, rebuilds or restarts itself. Deployment is a
// separate step outside the running service.
import fs from 'node:fs';
import path from 'node:path';

const mockSpawned = jest.fn(() => ({ unref: () => {}, on: () => {} }));
jest.mock('node:child_process', () => ({
  ...jest.requireActual('node:child_process'),
  spawn: (...a) => mockSpawned(...a), execFile: (...a) => mockSpawned(...a), exec: (...a) => mockSpawned(...a), fork: (...a) => mockSpawned(...a)
}));
jest.mock('../../src/logger.js', () => {
  const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return { getLogger: jest.fn(() => mockLogger), setLogger: jest.fn() };
});

import { registerApp } from '../../src/app.js';
import { _setConfigForTesting } from '../../src/config.js';

const ROOT = path.resolve(__dirname, '..', '..');

// rivet: verifies VER-061
it('REQ-001: a push to temper\'s main starts no process, even with a leftover self_update block', async () => {
  _setConfigForTesting({ self_update: { enabled: true, repo: 'temper', branch: 'main' } });
  const handlers = {};
  registerApp({ on: (e, h) => { for (const n of [].concat(e)) handlers[n] = h; }, onError: () => {} }, {});
  await handlers.push({
    id: 'push-1', octokit: { request: jest.fn() },
    payload: { ref: 'refs/heads/main', after: 'a'.repeat(40), commits: [],
      repository: { name: 'temper', full_name: 'pulseengine/temper', default_branch: 'main', owner: { login: 'pulseengine' } } }
  });
  expect(mockSpawned).not.toHaveBeenCalled();
});

it('REQ-001: the shipped config has no self_update block', () => {
  expect(fs.readFileSync(path.join(ROOT, 'config.yml'), 'utf8')).not.toMatch(/^self_update:/m);
});
