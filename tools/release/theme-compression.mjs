import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

export const THEME_BUDGET = 24_000;

export function compress(buffer) {
  // The gzip header written by Node has a zero modification time.
  return gzipSync(buffer, { level: 9 });
}

export async function compressedThemeSize(directory) {
  const [css, manifest] = await Promise.all([
    readFile(join(directory, 'theme.css')),
    readFile(join(directory, 'theme.json')),
  ]);
  return compress(css).length + compress(manifest).length;
}
