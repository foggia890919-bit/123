import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from './build.mjs';
import { config, agentFiles } from '../vercel.mjs';
import { build as compile } from 'esbuild';

// Build Output API v3: static/ is public. Python, the bootstrap, the sandbox
// SDK and the Node handler live solely in the function's private filesystem.
export async function output(root, outputRoot) {
  await build(root, join(outputRoot,'static'));
  const func = join(outputRoot, 'functions', 'api', 'gateway.func');
  await mkdir(func, {recursive:true});
  const copy = async (path, destination = path) => {
    await mkdir(dirname(join(func,destination)),{recursive:true});
    await cp(join(root,path),join(func,destination),{recursive:true});
  };
  for (const path of [
    'api/gateway.js', 'cloud/sandbox.mjs', 'cloud/bootstrap.sh', 'package.json', 'requirements.txt',
    'server.py','platform_store.py','adops.py','engine.py','media_provider.py','production.py','provider.py','security.py','taxonomy.py',
    'vercel.mjs',...agentFiles,'static/index.html','static/studio.js','static/studio.css','static/control-center.js',
  ]) await copy(path);
  await copy('vercel/serve.cjs','serve.cjs');
  const {packages} = JSON.parse(await readFile(join(root,'package-lock.json'),'utf8'));
  for (const [name, pkg] of Object.entries(packages)) {
    if (name.startsWith('node_modules/') && !pkg.dev) await copy(name);
  }
  // Vercel's launcher disables synchronous require(ESM). The Drives SDK
  // requires this ES-only dependency. Preserve its import entry and compile
  // the same upstream code for the CommonJS consumer in the private artifact.
  const serde = join(func,'node_modules','@workflow','serde');
  const manifest = JSON.parse(await readFile(join(serde,'package.json'),'utf8'));
  const entry = manifest.exports['.'].default;
  await compile({entryPoints:[join(serde,entry)],outfile:join(serde,'dist','index.cjs'),
    platform:'node',target:'node24',format:'cjs',bundle:true});
  manifest.exports['.'] = {types:manifest.exports['.'].types,require:'./dist/index.cjs',default:entry};
  await writeFile(join(serde,'package.json'),JSON.stringify(manifest));
  await writeFile(join(func,'.vc-config.json'),JSON.stringify({
    runtime:'nodejs24.x', launcherType:'Nodejs', handler:'serve.cjs', maxDuration:300,
    regions:['icn1'], supportsResponseStreaming:true, shouldAddHelpers:false,
  }));
  await writeFile(join(outputRoot,'config.json'),JSON.stringify({version:3,routes:config.routes,crons:config.crons}));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await output(process.cwd(), resolve('.vercel/output'));
}
