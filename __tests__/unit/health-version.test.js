/** /health names the running commit, from the environment of the deploy. */
jest.mock('../../src/logger.js', () => {
  const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return { getLogger: jest.fn(() => mockLogger), setLogger: jest.fn() };
});

const SHA = 'b151f24c0ffee0123456789abcdef0123456789a';

/** temper started with TEMPER_COMMIT set; the version each /health route answers. */
async function versions(commit) {
  const before = process.env.TEMPER_COMMIT;
  process.env.TEMPER_COMMIT = commit;
  let registerApp;
  try {
    jest.isolateModules(() => { ({ registerApp } = require('../../src/app.js')); });
  } finally {
    if (before === undefined) delete process.env.TEMPER_COMMIT;
    else process.env.TEMPER_COMMIT = before;
  }
  const app = () => ({ on: () => {}, onError: () => {} });
  const routes = {};
  registerApp(app(), { getRouter: () => ({ use: () => {}, get: (p, h) => { routes[p] = h; }, post: () => {} }) });
  const viaRouter = {};
  const res = { status: () => res, json: (b) => Object.assign(viaRouter, b) };
  routes['/health']({}, res);

  const handlers = [];
  registerApp(app(), { addHandler: (h) => handlers.push(h) });
  let text;
  await handlers[0]({ method: 'GET', url: '/health', headers: {} }, { setHeader: () => {}, writeHead: () => {}, end: (b) => { text = b; } });
  return [viaRouter.version, JSON.parse(text).version];
}

it('both /health routes answer with the deployed commit', async () => {
  expect(await versions(SHA)).toEqual(['b151f24', 'b151f24']);
});
