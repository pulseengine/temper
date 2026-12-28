/**
 * What the documents say about commands and updates is what temper does:
 * a command needs the list AND the membership (REQ-022), and temper does not
 * update itself (REQ-001).
 */
import fs from 'node:fs';
import path from 'node:path';

const flat = (f) => fs.readFileSync(path.resolve(__dirname, '..', '..', f), 'utf8').replace(/^\s*#\s?/gm, '').replace(/\s+/g, ' ');

// rivet: verifies VER-092
describe('who may give a command', () => {
  it.each(['README.md', 'DEVELOPMENT.md'])('%s names both conditions and what happens without a list', (f) => {
    expect(flat(f)).toMatch(/must be listed in `allowed_command_users` and be an organization member; without a usable list nobody can/);
    expect(flat(f)).not.toMatch(/commenter must be an organization member/);
  });

  it('config.yml.example does not promise commands without a list', () => {
    expect(flat('config.yml.example')).toMatch(/must also be organization members\. Without a usable list \(missing, empty or malformed\) nobody can/);
    expect(flat('config.yml.example')).not.toMatch(/any org member can/);
  });
});

// rivet: verifies VER-092
describe('updates', () => {
  it.each(['README.md', 'DEVELOPMENT.md', 'docs/agent-fleet/quickstart.md', 'config.yml.example'])('%s describes no self-update', (f) => {
    expect(flat(f)).not.toMatch(/self[-_ ]update/i);
  });

  it.each(['README.md', 'docs/agent-fleet/quickstart.md'])('%s says that temper never updates itself', (f) => {
    expect(flat(f)).toMatch(/temper never updates (or restarts )?itself/);
  });
});
