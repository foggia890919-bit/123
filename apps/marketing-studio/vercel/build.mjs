import { copyFile, lstat, mkdir, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function build(root, output) {
  if (!(await lstat(join(root, 'static'))).isDirectory()) throw new Error('Expected a regular static directory.');
  await mkdir(output, { recursive: true });
  if (!(await lstat(output)).isDirectory()) throw new Error('Expected a regular output directory.');
  if ((await readdir(output)).length) throw new Error('Studio output must be empty.');
  await mkdir(join(output, 'static'));
  for (const name of ['index.html', 'studio.js', 'studio.css','control-center.js']) {
    const source = join(root, 'static', name);
    if (!(await lstat(source)).isFile()) throw new Error('Expected regular static asset.');
    await copyFile(source, join(output, name === 'index.html' ? name : 'static/' + name));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await build(process.cwd(), resolve('studio-dist'), process.env);
}
