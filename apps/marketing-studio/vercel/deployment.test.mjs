import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from './build.mjs';
import { handle } from '../api/gateway.js';
import { config, agentFiles, cronPath } from '../vercel.mjs';
import { output } from './output.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const canonical = 'https://studio.example.org';
const env = {STUDIO_ORIGIN:canonical, STUDIO_PROXY_SECRET:'a'.repeat(43)};
const [loginToken, csrfToken] = JSON.parse(execFileSync('python', ['-c', [
  'from tempfile import TemporaryDirectory',
  'from platform_store import Store',
  'import json',
  'with TemporaryDirectory() as temp:',
  ' store = Store(temp)',
  ' with store.db(True) as db:',
  '  token,csrf,_ = store.authenticate(db,"fixture","sample-password",True)',
  '  print(json.dumps([token,csrf]))',
].join('\n')], {cwd:root}));
function request(path, payload, headers = {}, origin = canonical) {
  return new Request(origin + path, payload === undefined ? {headers} : {
    method:'POST', headers:{origin, 'content-type':'application/json', ...headers}, body:JSON.stringify(payload),
  });
}
test('static output contains only UI assets', async t => {
  const out = await mkdtemp(join(tmpdir(), 'studio-build-'));
  t.after(() => rm(out, {recursive:true, force:true}));
  await build(root, out);
  assert.deepEqual((await readdir(out)).sort(), ['index.html','static']);
  assert.deepEqual((await readdir(join(out,'static'))).sort(), ['control-center.js','studio.css','studio.js']);
  await assert.rejects(build(root,out));
});
test('prebuilt contains private control sources and limits the public files', async t => {
  const out = await mkdtemp(join(tmpdir(), 'studio-prebuilt-'));
  t.after(() => rm(out,{recursive:true,force:true}));
  await output(root,out);
  const func = join(out,'functions','api','gateway.func');
  assert.deepEqual((await readdir(join(func,'agent_control'))).sort(),agentFiles.map(p=>p.split('/')[1]).sort());
  assert.deepEqual((await readdir(join(out,'static'))).sort(),['index.html','static']);
  assert.deepEqual((await readdir(join(out,'static','static'))).sort(),['control-center.js','studio.css','studio.js']);
  const manifest = JSON.parse(await readFile(join(out,'config.json'),'utf8'));
  assert.deepEqual(manifest.crons,config.crons);
});
test('cron wakes only the worker using a separate bearer credential', async () => {
  let wakes = 0;
  const backend = async () => { wakes++; };
  const secret = 'z'.repeat(48);
  const enabled = {...env,STUDIO_AGENT_CRON_ENABLED:'1',CRON_SECRET:secret,STUDIO_AGENT_DATABASE_URL:'test'};
  let checks = 0;
  const due = async () => { checks++; return {due:true,occupied:true}; };
  const hints = new Map();
  const cache = () => ({get:k=>hints.get(k),set:(k,v)=>hints.set(k,v),delete:k=>hints.delete(k)});
  const call = (path, token, settings, check = due, store = cache) => handle(request(path,undefined,{authorization:'Bearer '+token}),settings,backend,fetch,check,store);
  assert.equal((await call(cronPath,secret,env)).status,404);
  assert.equal((await call(cronPath,'wrong',enabled)).status,401);
  assert.equal((await call('/api/agent-control',secret,enabled)).status,401);
  assert.equal(checks,0);
  assert.equal((await call(cronPath,secret,enabled,async () => ({due:false,occupied:false}))).status,204);
  assert.equal(hints.get('idle'),true);
  assert.equal((await call(cronPath,secret,enabled)).status,204);
  assert.equal(checks,0);
  hints.set('active',true);
  assert.equal((await call(cronPath,secret,enabled,async () => ({due:false,occupied:true}))).status,204);
  assert.equal(hints.has('idle'),false);
  for (const code of ['42P01','ETIMEDOUT']) {
    const response = await call(cronPath,secret,enabled,async () => { throw Object.assign(Error('private fixture'),{code}); });
    assert.equal(response.status,503);
    const body = await response.json();
    assert.equal(body.error.includes('초기화'),code === '42P01');
    assert.equal(body.error.includes('private fixture'),false);
  }
  assert.equal(wakes,0);
  assert.equal((await call('/api/gateway?studio_path=api%2Fagent-control-wake',secret,enabled)).status,204);
  assert.equal(wakes,1);
  assert.equal((await call(cronPath,secret,enabled,due,()=>{throw Error('cache offline');})).status,204);
  assert.equal(wakes,2);
  const deployed = {...enabled,VERCEL_ENV:'production',VERCEL_URL:'deployment.example.org'};
  const deploymentRequest = (path,token,settings) => handle(request(path,undefined,{authorization:'Bearer '+token},'https://deployment.example.org'),settings,backend,fetch,due,cache);
  assert.equal((await deploymentRequest(cronPath,secret,deployed)).status,204);
  assert.equal((await deploymentRequest(cronPath,'wrong',deployed)).status,401);
  assert.equal((await deploymentRequest('/api/session',secret,deployed)).status,404);
  assert.equal((await deploymentRequest(cronPath,secret,{...deployed,VERCEL_ENV:'preview'})).status,404);
});
test('anonymous and malformed requests do not start a sandbox', async () => {
  const unopened = () => { throw Error('unexpected wake'); };
  const responses = await Promise.all([
    request('/api/session'), request('/api/setup',{}), request('/api/state',undefined,{cookie:'studio=' + loginToken}),
    request('/files/a.png'), request('/backups/a.zip'), request('/api/login',{}, {origin:'https://bad.example'}),
    request('/api/claim-admin',{token:'wrong'}), request('/api/session',undefined,{},'https://other.example'),
    request('/api/actions/unknown',{}), request('/api/actions/review.decide'),request('/api/agent-control'),request('/api/agent-control/run',{}),
  ].map(req => handle(req,env,unopened)));
  assert.deepEqual(responses.map(resp => resp.status), [200,403,401,401,401,403,403,404,404,404,401,401]);
  assert.equal((await responses[0].json()).needsSetup,false);
});
test('Web Fetch handler authenticates, forwards exact allowed actions, streams downloads and clears sessions', async t => {
  const received = [];
  const file = Buffer.alloc(5*1024*1024,77);
  const server = createServer(async (req,res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    received.push({path:req.url,headers:req.headers,body});
    if (req.url === '/api/login' || req.url === '/api/claim-admin') res.setHeader('set-cookie','studio=' + loginToken + '; HttpOnly');
    if (req.url === '/api/logout') res.setHeader('set-cookie','studio=; Max-Age=0');
    if (req.url.startsWith('/backups/')) {
      res.setHeader('content-type','application/zip');
      res.setHeader('content-disposition','attachment; filename="a.zip"');
      return res.end(file);
    }
    res.end('{}');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const backend = async () => ({origin:'http://127.0.0.1:' + server.address().port, secret:'upstream-secret'});
  const login = await handle(request('/api/gateway.js?studio_path=api%2Flogin',{name:'owner',password:'sample'}),env,backend);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.match(login.headers.get('set-cookie'),/Secure; HttpOnly; SameSite=Strict/);
  const headers = {cookie, 'x-csrf-token':csrfToken, 'x-studio-proxy-secret':'forged', 'x-real-ip':'forged'};
  const actions = JSON.parse(execFileSync('python',['-c','import json,server; print(json.dumps(sorted(server.ACTIONS)))'],{cwd:root}));
  const control = ['run','cancel','retry','save','history'].map(a=>'/api/agent-control/'+a);
  assert.equal((await handle(request('/api/agent-control',undefined,headers),env,backend)).status,200);
  assert.equal((await handle(request(control[0],{},{cookie}),env,backend)).status,403);
  for (const path of [...actions.map(a => '/api/actions/' + a),...control,'/api/upload-part','/api/upload-finish']) {
    const response = await handle(request(path,{value:'가'},headers),env,backend);
    assert.equal(response.status,200,path);
    await response.text();
    const seen = received.at(-1);
    assert.equal(seen.path,path);
    assert.equal(seen.headers.cookie,'studio=' + loginToken);
    assert.equal(seen.headers['x-csrf-token'],csrfToken);
    assert.equal(seen.headers['x-studio-proxy-secret'],'upstream-secret');
    assert.equal(seen.headers['x-real-ip'],undefined);
    assert.equal(Number(seen.headers['content-length']),Buffer.byteLength(seen.body));
  }
  const download = await handle(request('/backups/a.zip',undefined,headers),env,backend);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()),file);
  assert.match(download.headers.get('content-disposition'),/attachment/);
  const ticket = 'c'.repeat(43);
  const claim = await handle(request('/api/claim-admin',{token:ticket}),{
    ...env, STUDIO_ADMIN_CLAIM_SHA256:createHash('sha256').update(ticket).digest('hex'),
  },backend);
  assert.equal(claim.status,200);
  const logout = await handle(request('/api/logout',{},headers),env,backend);
  assert.match(logout.headers.get('set-cookie'),/Max-Age=0/);
  assert.equal(config.routes[0].dest,'/api/gateway?studio_path=$1');
  assert.equal(config.routes[1].dest,'/index.html');
  assert.deepEqual(config.builds.map(b => b.use),['@vercel/static-build','@vercel/node']);
});
