import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';

// Tests run on the same Node major as the gateway and never provision resources.
const mockModule = 'data:text/javascript,export const Sandbox=globalThis.studioTestSdk';
registerHooks({resolve(specifier, context, next) {
  return specifier === '@vercel/sandbox' ? {url: mockModule, shortCircuit: true} : next(specifier, context);
}});
process.env.STUDIO_ORIGIN = 'https://studio.example.org';
process.env.STUDIO_PROXY_SECRET = 'x'.repeat(48);
process.env.STUDIO_ADMIN_CLAIM_SHA256 = '1'.repeat(64);
process.env.STUDIO_AGENT_DATABASE_URL = 'postgresql://example.invalid/fixture';
process.env.STUDIO_AGENT_ALLOW_PAID = '1';
process.env.STUDIO_AGENT_GEMINI_KEY = 'fixture-only';
process.env.STUDIO_AGENT_GEMINI_PRICING = '{}';
process.env.CRON_SECRET = 'must-not-reach-worker';
let launched = false;
let sessions = 0;
let deadline = Date.now() + 290_000;
let mount = 'studio-data';
const invocations = [];
const session = {
  sessionId: 'test-session', domain: () => 'https://test-sandbox.vercel.run',
  async writeFiles(files) {
    assert(files.some(file => file.path.endsWith('/server.py')));
    assert(files.some(file => file.path.endsWith('/agent_control/schema.sql')));
    assert(files.some(file => file.path.endsWith('/static/control-center.js')));
    assert(files.every(file => Buffer.isBuffer(file.content)));
  },
  async runCommand(options) {
    invocations.push(options);
    if (options.detached) launched = true;
    return {exitCode: 0, stdout: async () => launched ? 'ready' : 'starting'};
  },
  async extendTimeout(ms) { deadline += ms; },
};
const handle = {
  region: 'icn1', status: 'running', currentSession: () => session,
  get mounts() { return {'/data': {drive: mount, mode: 'read-write'}}; },
  get expiresAt() { return new Date(deadline); },
};
globalThis.studioTestSdk = {
  async getOrCreate(options) {
    sessions++;
    assert.equal(options.mounts['/data'].drive, 'studio-data');
    return handle;
  },
  async get() { return handle; },
};
const {getBackend} = await import('../cloud/sandbox.mjs');

test('concurrent cold requests start one server and extend only the required time', async () => {
  const [first, second] = await Promise.all([getBackend(), getBackend()]);
  assert.deepEqual(first, second);
  assert.equal(first.origin, session.domain());
  assert.equal(sessions, 1);
  assert.equal(invocations.filter(call => call.detached).length, 1);
  const worker = invocations.find(call=>call.detached);
  for(const key of ['STUDIO_AGENT_DATABASE_URL','STUDIO_AGENT_ALLOW_PAID','STUDIO_AGENT_GEMINI_KEY','STUDIO_AGENT_GEMINI_PRICING'])
    assert.equal(worker.env[key],process.env[key]);
  assert.equal(worker.env.CRON_SECRET,undefined);
  assert(invocations.find(call=>call.cmd==='mkdir').args.some(a=>a.endsWith('/agent_control')));
  assert(invocations.filter(call => !call.detached).every(call => !call.env));
  await getBackend({minRemainingMs: 600_000});
  assert(deadline - Date.now() >= 600_000 && deadline - Date.now() <= 606_000);
  assert.equal(invocations.filter(call => call.detached).length, 1);
  await assert.rejects(getBackend({minRemainingMs: 1_800_001}), /duration/);
});

test('the worker prefers the direct connection for session locks', async () => {
  process.env.STUDIO_AGENT_DATABASE_URL_UNPOOLED = 'postgresql://direct.invalid/fixture';
  launched = false;
  await getBackend();
  const worker = invocations.findLast(call=>call.detached);
  assert.equal(worker.env.STUDIO_AGENT_DATABASE_URL,process.env.STUDIO_AGENT_DATABASE_URL_UNPOOLED);
  assert.equal(worker.env.STUDIO_AGENT_DATABASE_URL_UNPOOLED,undefined);
});

test('reject a named sandbox with an unexpected drive before invoking commands', async () => {
  mount = 'other-drive';
  const before = invocations.length;
  await assert.rejects(getBackend(), /storage configuration/);
  assert.equal(invocations.length, before);
});
