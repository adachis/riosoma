import { copyFile, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { assetPath } from './theme-assets.mjs';
import { compress } from './theme-compression.mjs';

const [sourceArg, destinationArg] = process.argv.slice(2);
if (!sourceArg || !destinationArg) throw new Error('Expected a theme source and staging directory');
const source = resolve(sourceArg);
const destination = resolve(destinationArg);
const read = async (relative) => JSON.parse(await readFile(join(source, relative), 'utf8'));
const files = new Set(['index.json', 'aliases.json', 'FONT-LICENSES.md', 'rio-theme.js']);
for (const entry of (await read('index.json')).themes) {
  if (!/^[a-z0-9-]+$/.test(entry.id) || entry.css !== `${entry.id}/theme.css` ||
      entry.manifest !== `${entry.id}/theme.json`) {
    throw new Error(`Invalid theme catalog entry: ${entry.id}`);
  }
  files.add(entry.css).add(entry.manifest);
  const manifest = await read(entry.manifest);
  for (const asset of [...manifest.assets, ...manifest.remoteFonts]) {
    const relative = `${entry.id}/${asset.path}`;
    if (!assetPath(relative)) throw new Error(`Invalid theme asset: ${relative}`);
    files.add(relative);
  }
}
for (const relative of files) {
  const input = join(source, relative);
  if (!(await lstat(input)).isFile()) throw new Error(`Unsupported theme file: ${relative}`);
  const output = join(destination, relative);
  await mkdir(dirname(output), { recursive: true });
  await copyFile(input, output);
  if (['.css', '.json', '.js'].includes(extname(relative))) {
    const original = await readFile(output);
    const compressed = compress(original);
    const sibling = `${output}.gz`;
    if (compressed.length < original.length) await writeFile(sibling, compressed);
    else await rm(sibling, { force: true });
  }
}
