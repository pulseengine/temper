import yaml from 'js-yaml';
import { actionsPinned, classifyUses } from '../../src/actions-pinned.js';
import { DEPENDABOT_HEADER } from '../../src/dependabot.js';

const SHA = 'd23441a48e516b6c34aea4fa41551a30e30af803';
const wf = (name, text) => ({ path: `.github/workflows/${name}`, text });
const act = (dir, text) => ({ path: `.github/actions/${dir}/action.yml`, text });
function snap(workflows, { actions = [], wfStatus = 200, acStatus = 404, unread = [], acUnread = [], fork = false } = {}) {
  return {
    repo: { status: 200, body: { default_branch: 'main', fork } },
    workflows: { status: wfStatus },
    workflowTexts: workflows,
    workflowUnread: unread,
    actions: { status: actions.length ? 200 : acStatus, texts: actions, unread: acUnread }
  };
}
const code = (s) => actionsPinned(s).check.code;
const steps = (...uses) => `jobs:\n  a:\n    runs-on: x\n    steps:\n${uses.map((u) => `      - uses: ${u}`).join('\n')}\n`;

describe('classifyUses', () => {
  it.each([
    [`      - uses: actions/checkout@${SHA} # v6.0.1`, 'ok'],
    [`        uses: actions/checkout@${SHA}`, 'ok'],
    [`      - uses: dtolnay/rust-toolchain@${SHA} # stable branch`, 'ok'],
    [`      - uses: actions/checkout@${SHA} # v6`, 'coarse'],
    [`      - uses: cachix/install-nix-action@${SHA} # v31.1`, 'coarse'],
    [`      - uses: "actions/checkout@${SHA}" # 4`, 'coarse'],
    ['      - uses: actions/checkout@v4', 'tag'],
    ['      - uses: actions/checkout@main', 'tag'],
    [`      - uses: actions/checkout@${SHA.slice(0, 12)} # v4.1.0`, 'tag'],
    ['      - uses: actions/checkout', 'tag'],
    [`      - uses: org/repo/.github/workflows/ci.yml@${SHA} # v1.2.3`, 'ok'],
    ['      - uses: ./.github/actions/setup', null],
    ['      - uses: docker://alpine:3.20', null],
    ['      # - uses: actions/checkout@v4', null],
    ['      - run: echo uses: actions/checkout@v4', null]
  ])('%s -> %s', (line, c) => expect(classifyUses(line)).toBe(c));
});

describe('actions.pinned', () => {
  it('every uses SHA-pinned with an exact comment: ok', () => {
    const r = actionsPinned(snap([wf('ci.yml', steps(`actions/checkout@${SHA} # v6.0.1`, './.github/actions/x'))]));
    expect(r.check).toEqual({ id: 'actions.pinned', ok: true, severity: 'medium', code: 'ok' });
    expect([r.tag, r.coarse, r.pinned]).toEqual([0, 0, 1]);
  });
  it('a tag-only uses in a workflow: missing, with samples for the log', () => {
    const r = actionsPinned(snap([wf('ci.yml', steps('actions/checkout@v4', `actions/cache@${SHA} # v4`))]));
    expect(r.check).toEqual({ id: 'actions.pinned', ok: false, severity: 'medium', code: 'missing' });
    expect([r.tag, r.coarse]).toEqual([1, 1]);
    expect(r.samples[0]).toContain('.github/workflows/ci.yml: - uses: actions/checkout@v4');
  });
  it('a tag-only uses in a composite action is found too', () => {
    const a = act('setup', `runs:\n  using: composite\n  steps:\n    - uses: actions/cache@v4\n`);
    expect(code(snap([wf('ci.yml', steps(`actions/checkout@${SHA} # v6.0.1`))], { actions: [a] }))).toBe('missing');
  });
  it('a coarse comment only: weaker_than_standard (report-only nudge)', () => {
    const r = actionsPinned(snap([wf('ci.yml', steps(`actions/checkout@${SHA} # v6`))]));
    expect(r.check).toEqual({ id: 'actions.pinned', ok: false, severity: 'medium', code: 'weaker_than_standard' });
  });
  it('negative control: the same pin with its exact version is ok', () => {
    expect(code(snap([wf('ci.yml', steps(`actions/checkout@${SHA} # v6.0.1`))]))).toBe('ok');
  });
  it('negative control: a branch-released action with a branch comment is ok', () => {
    expect(code(snap([wf('ci.yml', steps(`dtolnay/rust-toolchain@${SHA} # stable branch`))]))).toBe('ok');
  });
  it('no workflows and no composite actions: not_applicable', () => {
    expect(actionsPinned(snap([], { wfStatus: 404 })).check).toEqual({ id: 'actions.pinned', ok: true, severity: 'medium', code: 'not_applicable' });
  });
  it('a fork mirrors upstream: not_applicable', () => {
    expect(code(snap([wf('ci.yml', steps('actions/checkout@v4'))], { fork: true }))).toBe('not_applicable');
  });
  it('unreadable directory or file: error_* (ok null), never ok', () => {
    expect(actionsPinned(snap([], { wfStatus: 500 })).check).toEqual({ id: 'actions.pinned', ok: null, severity: 'medium', code: 'error_api' });
    expect(code(snap([wf('ci.yml', steps(`a/b@${SHA} # v1.0.0`))], { acStatus: 403 }))).toBe('error_permission');
    expect(code(snap([wf('ci.yml', steps(`a/b@${SHA} # v1.0.0`))], { unread: [{ path: '.github/workflows/x.yml', status: 502 }] }))).toBe('error_api');
  });
  it('a finding outranks an unread file', () => {
    expect(code(snap([wf('ci.yml', steps('a/b@v1'))], { unread: [{ path: '.github/workflows/x.yml', status: 502 }] }))).toBe('missing');
  });
  it('an older snapshot without the composite-action read yields no check', () => {
    expect(actionsPinned({ workflowTexts: [] })).toBeNull();
  });
});

describe('dependabot.yml header', () => {
  it('names the exact-version rule and the branch exception, and stays a comment', () => {
    expect(DEPENDABOT_HEADER).toMatch(/# vX\.Y\.Z/);
    expect(DEPENDABOT_HEADER).toMatch(/stable branch/);
    const cfg = { version: 2, updates: [{ 'package-ecosystem': 'npm', directory: '/' }] };
    expect(yaml.load(DEPENDABOT_HEADER + yaml.dump(cfg))).toEqual(cfg);
  });
});
