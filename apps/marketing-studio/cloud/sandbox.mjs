import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Sandbox } from '@vercel/sandbox';
import { agentFiles } from '../vercel.mjs';

const port = 8765;
const name = 'studio-workspace';
const root = '/tmp/yk-studio';
const files = [
  'adops.py', 'engine.py', 'media_provider.py', 'platform_store.py', 'production.py',
  'provider.py', 'security.py', 'server.py', 'taxonomy.py', 'requirements.txt',
  'static/index.html', 'static/studio.js', 'static/studio.css', 'static/control-center.js','cloud/bootstrap.sh', ...agentFiles,
];
let sourcePromise;
let preparing;

async function sources() {
  const entries = await Promise.all(files.map(async path => {
    const bytes = await readFile(new URL('../' + path, import.meta.url));
    const content = path.endsWith('.sh') ? Buffer.from(bytes.toString('utf8').replace(/\r\n/g, '\n')) : bytes;
    return {path, content};
  }));
  const hash = createHash('sha256');
  for (const {path, content} of entries) {
    hash.update(path).update('\0').update(createHash('sha256').update(content).digest());
  }
  return {entries, version: hash.digest('hex')};
}

async function command(session, cmd, args) {
  const result = await session.runCommand({cmd, args});
  if (result.exitCode !== 0) throw new Error('Studio sandbox command failed: ' + cmd + ' (exit ' + result.exitCode + ')');
  return result;
}

// A filesystem marker alone can survive a snapshot. Check that the process owns
// the durable lock and that its current listening socket actually accepts traffic.
const probe = `set -eu
mountpoint -q /data
if [[ -s /tmp/yk-studio/active ]] && ! flock -n /data/.studio-server.lock true; then
  if [[ "$(cat /tmp/yk-studio/active)" != "$1" ]]; then echo older; exit 0; fi
  if (exec 3<>/dev/tcp/127.0.0.1/8765) 2>/dev/null; then echo ready; exit 0; fi
fi
echo starting`;

async function status(session, identity) {
  const result = await command(session, 'bash', ['-c', probe, 'studio', identity]);
  const state = (await result.stdout()).trim();
  if (state === 'older') throw new Error('Studio is completing the previous release session.');
  return state;
}

function report(stage, error) {
  const allowed = new Set(['ENOENT','EACCES','EPERM','ERR_MODULE_NOT_FOUND','ETIMEDOUT','ECONNRESET',
    'forbidden','unauthorized','not_found','conflict','invalid_token','snapshot_not_found','sandbox_not_found',
    'VercelOidcContextError','LocalOidcContextError','APIError','FetchError','TypeError']);
  const type = [error?.code,error?.json?.error?.code,error?.name,error?.cause?.code].filter(value => allowed.has(value));
  const http = error?.response?.status;
  const diagnostic = JSON.stringify({stage,type,
    http:Number.isInteger(http) ? http : undefined, oidcEnv: Boolean(process.env.VERCEL_OIDC_TOKEN),
    oidcFile: Boolean(process.env.VERCEL_OIDC_TOKEN_FILE), projectEnv: Boolean(process.env.VERCEL_PROJECT_ID)});
  if (error instanceof Error && Object.isExtensible(error)) error.studioDiagnostic = diagnostic;
  console.error('Studio runtime diagnostic', diagnostic);
}

async function backend(trace) {
  const secret = process.env.STUDIO_PROXY_SECRET || '';
  const claim = process.env.STUDIO_ADMIN_CLAIM_SHA256 || '';
  const frontend = new URL(process.env.STUDIO_ORIGIN);
  if (frontend.protocol !== 'https:' || frontend.origin !== process.env.STUDIO_ORIGIN ||
      !/^[A-Za-z0-9_-]{32,256}$/.test(secret) || (claim && !/^[a-f0-9]{64}$/.test(claim))) {
    throw new Error('Invalid Studio runtime configuration.');
  }
  trace.stage = 'bundle.read';
  const {entries, version} = await (sourcePromise ??= sources());
  const options = {
    name, resume: true, persistent: true, region: 'icn1',
    image: 'vercel/sandbox/python:3.14', ports: [port], timeout: 300_000,
    mounts: {'/data': {drive: 'studio-data', mode: 'read-write'}},
    keepLastSnapshots: {count: 1}, resources: {vcpus: 2},
  };
  let sb;
  trace.stage = 'sdk.getOrCreate';
  try {
    sb = await Sandbox.getOrCreate(options);
  } catch (error) {
    // SDK v5 performs a get followed by create. Another cold function may
    // have won the named creation while our first GET was still in flight.
    if (error?.response?.status !== 409) throw error;
    await delay(350);
    trace.stage = 'sdk.resolveConflict';
    sb = await Sandbox.get({name, resume: true});
  }
  trace.stage = 'mount.verify';
  const mount = sb.mounts?.['/data'];
  if (mount?.drive !== 'studio-data' || mount.mode !== 'read-write' || sb.region !== 'icn1') {
    throw new Error('Studio sandbox storage configuration differs from its production Drive.');
  }
  trace.stage = 'session.domain';
  const session = sb.currentSession();
  const origin = new URL(session.domain(port));
  if (origin.protocol !== 'https:' || !origin.hostname.endsWith('.vercel.run') ||
      origin.origin !== session.domain(port)) throw new Error('Unexpected Sandbox origin.');
  const workerEnv = {};
  // The worker owns session advisory locks and sets search_path at startup.
  const workerDsn = process.env.STUDIO_AGENT_DATABASE_URL_UNPOOLED || process.env.STUDIO_AGENT_DATABASE_URL;
  if (workerDsn) workerEnv.STUDIO_AGENT_DATABASE_URL = workerDsn;
  if (workerEnv.STUDIO_AGENT_DATABASE_URL && process.env.STUDIO_AGENT_ALLOW_PAID === '1') {
    for (const key of ['STUDIO_AGENT_ALLOW_PAID','STUDIO_AGENT_GEMINI_KEY','STUDIO_AGENT_GEMINI_PRICING']) {
      if (process.env[key]) workerEnv[key] = process.env[key];
    }
  }
  const identity = createHash('sha256').update(JSON.stringify([
    version, session.sessionId, origin.origin, frontend.origin, secret, claim, workerEnv,
  ])).digest('hex');
  trace.stage = 'server.probe';
  if (await status(session, identity) !== 'ready') {
    const stage = '/tmp/yk-studio-stage-' + randomUUID();
    const release = root + '/' + version;
    trace.stage = 'bundle.upload';
    await command(session, 'mkdir', ['-p', root, stage + '/static', stage + '/cloud',stage + '/agent_control']);
    await session.writeFiles(entries.map(({path, content}) => ({path: stage + '/' + path, content})));
    trace.stage = 'dependencies.install';
    await command(session, 'flock', [root + '/setup.lock', 'bash', stage + '/cloud/bootstrap.sh', stage, release]);
    trace.stage = 'server.start';
    await session.runCommand({
      cmd: 'flock', detached: true,
      args: ['-n', '-F', '/data/.studio-server.lock', 'bash', '-c',
        'umask 077; printf "%s" "$1" > /tmp/yk-studio/active.tmp && mv /tmp/yk-studio/active.tmp /tmp/yk-studio/active && exec "$2" "$3"',
        'studio', identity, release + '.venv/bin/python', release + '/server.py'],
      env: {...workerEnv, STUDIO_DATA: '/data', STUDIO_HOST: '0.0.0.0', STUDIO_PORT: String(port),
        STUDIO_ORIGIN: frontend.origin, STUDIO_BACKEND_ORIGIN: origin.origin,
        STUDIO_PROXY_SECRET: secret, STUDIO_ADMIN_CLAIM_SHA256: claim, PYTHONDONTWRITEBYTECODE: '1'},
    });
    trace.stage = 'server.ready';
    for (let i = 0; ; i++) {
      if (await status(session, identity) === 'ready') break;
      if (i >= 35) throw new Error('Studio server startup timed out.');
      await delay(350);
    }
  }
  return {session, origin: origin.origin, secret};
}

// Coordinate extension across independent Vercel Function instances. Only a
// single request can extend from a given observed deadline. Others refresh it.
async function ensureTime(session, floor) {
  for (let i = 0; i < 15; i++) {
    const fresh = await Sandbox.get({name});
    const now = fresh.currentSession();
    if (now.sessionId !== session.sessionId || fresh.status !== 'running') throw new Error('Studio session changed.');
    const deadline = fresh.expiresAt?.getTime();
    if (!deadline) throw new Error('Studio session has no deadline.');
    const remaining = deadline - Date.now();
    if (remaining >= floor) return;
    const lock = root + '/extend-' + deadline;
    // A gateway instance can disappear after taking a reservation. Reclaim
    // stale reservations under a VM-local flock before retrying the API call.
    const acquired = await session.runCommand({cmd: 'flock', args: [root + '/extend.lock',
      'bash', '-c', 'if test -d "$1" && (( $(date +%s) - $(stat -c %Y "$1") > 30 )); then rmdir "$1"; fi; mkdir "$1"',
      'studio', lock]});
    if (acquired.exitCode === 0) {
      try {
        await now.extendTimeout(Math.max(60_000, floor + 5_000 - remaining));
      } catch (error) {
        await session.runCommand({cmd: 'rmdir', args: [lock]});
        throw error;
      }
    } else await delay(150);
  }
  throw new Error('Studio session extension unavailable.');
}

export async function getBackend({minRemainingMs = 0} = {}) {
  if (!Number.isFinite(minRemainingMs) || minRemainingMs < 0 || minRemainingMs > 1_800_000) {
    throw new Error('Unsupported Studio session duration.');
  }
  const trace = {stage:'config'};
  preparing ??= backend(trace).catch(error => {
    report(trace.stage, error);
    throw error;
  }).finally(() => { preparing = undefined; });
  const {session, origin, secret} = await preparing;
  try {
    await ensureTime(session, Math.max(60_000, minRemainingMs));
  } catch (error) {
    report('session.deadline', error);
    throw error;
  }
  return {origin, secret};
}
