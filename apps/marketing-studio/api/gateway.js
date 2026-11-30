import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { cronPath } from '../vercel.mjs';
import pg from 'pg';
import { getCache } from '@vercel/functions';

const scheduleCache = () => getCache({namespace:'studio-agent-cron-icn1-v1'});
async function markActive(cache) {
  try {
    const store = cache();
    await Promise.allSettled([store.set('active',true,{ttl:600}), store.delete('idle')]);
  } catch { /* Cache availability must not affect a committed action. */ }
}
async function shouldWake(dsn, checkDue, cache) {
  let store;
  let active = false;
  try {
    store = cache();
    const [idle, recentlyChanged] = await Promise.all([store.get('idle'),store.get('active')]);
    active = recentlyChanged === true;
    if (idle === true && !active) return false;
  } catch { store = undefined; }
  const {due, occupied} = await checkDue(dsn);
  if (store) {
    try {
      if (occupied || active) await store.delete('idle');
      else await store.set('idle',true,{ttl:1800});
    } catch { /* A miss falls back to another database probe. */ }
  }
  return due;
}

async function workDue(connectionString) {
  const client = new pg.Client({connectionString, connectionTimeoutMillis:5000, query_timeout:6000, statement_timeout:5000});
  // Idle socket errors have no pending query promise to receive them.
  client.on('error', () => {});
  try {
    await client.connect();
    const {rows} = await client.query(`
      SELECT EXISTS (SELECT FROM studio_agent_control.schedule WHERE next_at <= now())
        OR EXISTS (SELECT FROM studio_agent_control.run
                   WHERE status = 'running' AND started_at < now() - interval '5 minutes')
        OR EXISTS (SELECT FROM studio_agent_control.run r WHERE r.status = 'queued' AND (
          EXISTS (SELECT FROM studio_agent_control.run p WHERE p.id = ANY(r.parents)
                  AND p.status IN ('failed','blocked','cancelled'))
          OR (r.ready_at <= now() AND NOT EXISTS (
            SELECT FROM studio_agent_control.run p WHERE p.id = ANY(r.parents)
            AND p.status NOT IN ('succeeded','cached'))))) AS due,
        EXISTS (SELECT FROM studio_agent_control.schedule)
        OR EXISTS (SELECT FROM studio_agent_control.run WHERE status IN ('queued','running')) AS occupied`);
    return rows[0];
  } finally {
    await client.end();
  }
}

const actions = new Set([
  'create-product', 'add-source', 'add-reference', 'review-knowledge', 'edit-message', 'edit-source',
  'edit-insight', 'edit-plan', 'add-knowledge', 'research', 'extract-insights', 'generate-plans',
  'generate-message', 'learn', 'asset.render', 'review.decide', 'campaign.prepare', 'metric.add',
  'metric.fetch', 'campaign.validate', 'campaign.configure', 'save-settings', 'create-staff',
  'update-staff', 'backup', 'import-url', 'upload-file', 'cancel-job', 'retry-job',
]);
const privateHeaders = {
  'cache-control': 'private, no-store',
  'vercel-cdn-cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};
const queued = new Set(['import-url', 'research', 'extract-insights', 'generate-plans', 'generate-message', 'learn']);
function jobRunway(path) {
  if (path === '/api/agent-control/run' || path === '/api/agent-control/retry') return 600_000;
  if (!path.startsWith('/api/actions/')) return 0;
  const action = path.slice('/api/actions/'.length);
  if (action === 'asset.render' || action === 'retry-job') return 1_800_000;
  return queued.has(action) ? 600_000 : 0;
}
function json(status, data) {
  return Response.json(data, {status, headers: privateHeaders});
}
function signature(token, secret) {
  return createHmac('sha256', secret).update('studio-session-v1:' + token).digest('base64url');
}
function same(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
function sessionToken(request, secret) {
  const match = (request.headers.get('cookie') || '').match(/(?:^|;\s*)studio=([\w-]{43})\.([\w-]{43})(?:;|$)/);
  return match && same(signature(match[1], secret), match[2]) ? match[1] : null;
}
function route(path) {
  if (path === '/api/session' || path === '/api/state' || path === '/api/agent-control') return 'GET';
  if (/^\/api\/agent-control\/(?:save|run|cancel|retry|history)$/.test(path)) return 'POST';
  if (/^\/(?:files|backups)\/[\w-][\w.-]{0,150}$/.test(path) && !path.includes('..')) return 'GET';
  if (['/api/login', '/api/logout', '/api/claim-admin', '/api/upload-part', '/api/upload-finish'].includes(path)) return 'POST';
  if (path.startsWith('/api/actions/') && actions.has(path.slice('/api/actions/'.length))) return 'POST';
}
async function readBody(request, limit) {
  if (Number(request.headers.get('content-length')) > limit) return null;
  const chunks = [];
  let size = 0;
  if (!request.body) return null;
  for await (const chunk of request.body) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return size ? Buffer.concat(chunks, size) : null;
}
async function wake(options) {
  let getBackend;
  try { ({getBackend} = await import('../cloud/sandbox.mjs')); }
  catch (error) {
    // Match only static diagnostic vocabulary. SDK errors can contain tokens.
    const text = String(error?.stack || '');
    const terms = ['@vercel/sandbox','@vercel/oidc','@connectrpc','zod','undici','agent-base',
      'not defined','Cannot find','Cannot read properties','Unexpected token','does not provide',
      'not a function','not supported','ENOENT','require','__dirname','exports','File','crypto'];
    const typed = ['Error','TypeError','SyntaxError','ReferenceError','RangeError'].includes(error?.name) ? error.name : 'unknown';
    const code = /^ERR_[A-Z_]{2,48}$/.test(error?.code || '') ? error.code : 'none';
    error.studioDiagnostic = JSON.stringify({stage:'sdk.import',type:typed,code,terms:terms.filter(term=>text.includes(term))});
    throw error;
  }
  return getBackend(options);
}

export async function handle(request, env = process.env, backend = wake, forward = fetch, checkDue = workDue, cache = scheduleCache) {
  const url = new URL(request.url);
  const canonical = env.STUDIO_ORIGIN;
  const secret = env.STUDIO_PROXY_SECRET || '';
  if (!canonical || !/^[\w-]{32,256}$/.test(secret)) return json(503, {error:'서비스 설정을 확인하세요.'});
  const path = /^\/api\/gateway(?:\.js)?$/.test(url.pathname) && url.searchParams.getAll('studio_path').length === 1
    ? '/' + url.searchParams.get('studio_path') : url.pathname;
  const deploymentCron = path === cronPath && env.VERCEL_ENV === 'production' && env.VERCEL_URL &&
    url.origin === 'https://' + env.VERCEL_URL;
  if (url.origin !== canonical && !deploymentCron) return json(404, {error:'허용되지 않은 주소입니다.'});
  if (/^\/api\/setup\/?$/.test(path)) return json(403, {error:'관리자 등록 링크가 필요합니다.'});
  if (path === cronPath) {
    if (request.method !== 'GET' || env.STUDIO_AGENT_CRON_ENABLED !== '1') return json(404,{error:'경로를 찾을 수 없습니다.'});
    if (!/^[\w-]{32,256}$/.test(env.CRON_SECRET || '') ||
        !same(request.headers.get('authorization') || '', 'Bearer ' + env.CRON_SECRET)) return json(401,{error:'인증이 필요합니다.'});
    if (!env.STUDIO_AGENT_DATABASE_URL) return json(503,{error:'전용 DB 설정이 필요합니다.'});
    try {
      if (!await shouldWake(env.STUDIO_AGENT_DATABASE_URL,checkDue,cache)) return new Response(null,{status:204,headers:privateHeaders});
    } catch (error) {
      if (error?.code === '42P01' || error?.code === '3F000') return json(503,{error:'관리자로 스튜디오에 로그인하여 전용 DB를 초기화하세요.'});
      return json(503,{error:'예약 작업 DB를 확인할 수 없습니다.'});
    }
    try {
      await backend({minRemainingMs:120000});
      return new Response(null,{status:204,headers:privateHeaders});
    } catch {
      return json(503,{error:'예약 작업 서버에 연결할 수 없습니다.'});
    }
  }
  const method = route(path);
  if (!method || method !== request.method) return json(404, {error:'경로를 찾을 수 없습니다.'});
  const token = sessionToken(request, secret);
  if (!token && path === '/api/session') return json(200, {user:null, csrfToken:null, needsSetup:false, cloud:true});
  if (!token && !['/api/login','/api/claim-admin'].includes(path)) return json(401, {error:'로그인이 필요합니다.'});
  const headers = new Headers();
  let body;
  if (method === 'POST') {
    if (request.headers.get('origin') !== canonical || request.headers.get('sec-fetch-site') === 'cross-site')
      return json(403, {error:'요청 출처를 확인하세요.'});
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
      return json(415, {error:'JSON 요청이 필요합니다.'});
    const csrf = request.headers.get('x-csrf-token');
    if (!['/api/login','/api/claim-admin'].includes(path) && !/^[\w-]{43}$/.test(csrf || ''))
      return json(403, {error:'보안 토큰을 확인하세요.'});
    if (csrf) headers.set('x-csrf-token', csrf);
    const key = request.headers.get('idempotency-key');
    if (key) headers.set('idempotency-key', key);
    const limit = path === '/api/upload-part' ? 2100000 : path === '/api/actions/upload-file' ? 7100000 : 256000;
    body = await readBody(request, limit);
    if (!body) return json(413, {error:'요청 크기를 확인하세요.'});
    if (path === '/api/claim-admin') {
      let ticket;
      try { ticket = JSON.parse(body).token; } catch {}
      const digest = env.STUDIO_ADMIN_CLAIM_SHA256 || '';
      if (typeof ticket !== 'string' || !/^[\w-]{43,128}$/.test(ticket) || !same(createHash('sha256').update(ticket).digest('hex'), digest))
        return json(403, {error:'관리자 등록 링크를 확인하세요.'});
    }
    headers.set('content-type', 'application/json');
    headers.set('origin', canonical);
    headers.set('content-length', String(body.length));
  }
  if (token) headers.set('cookie', 'studio=' + token);
  let stage = 'sandbox.start';
  try {
    const service = await backend({minRemainingMs: 120000});
    stage = 'sandbox.forward';
    headers.set('x-studio-proxy-secret', service.secret);
    const changesWork = /^\/api\/agent-control\/(save|run|retry)$/.test(path);
    if (changesWork) await markActive(cache);
    const upstream = await forward(new URL(path, service.origin), {
      method, headers, body, redirect:'error', signal:request.signal,
    });
    const runway = jobRunway(path);
    if (upstream.ok && changesWork) await markActive(cache);
    if (upstream.ok && runway) {
      // The job is already committed. Preserve its response even if extension
      // fails so a retry does not submit another copy of the same job.
      try { await backend({minRemainingMs:runway}); }
      catch { console.warn('Studio queued job sandbox extension failed'); }
    }
    const output = new Headers(privateHeaders);
    for (const key of ['content-type','content-disposition']) {
      if (upstream.headers.has(key)) output.set(key, upstream.headers.get(key));
    }
    const cookie = upstream.headers.get('set-cookie') || '';
    const login = cookie.match(/^studio=([\w-]{43});/);
    const attributes = '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=';
    if (login) output.set('set-cookie', 'studio=' + login[1] + '.' + signature(login[1],secret) + attributes + '43200');
    else if (cookie.startsWith('studio=;')) output.set('set-cookie','studio=' + attributes + '0');
    return new Response(upstream.body, {status:upstream.status, headers:output});
  } catch (error) {
    const code = ['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'].includes(error?.code) ? error.code : 'unavailable';
    console.error('Studio gateway failed at ' + stage + ' (' + code + ')',error?.studioDiagnostic || '');
    return json(503, {error:'스튜디오 서버에 연결할 수 없습니다. 잠시 후 다시 시도하세요.'});
  }
}

export default { fetch: request => handle(request) };
