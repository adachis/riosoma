import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { compress, THEME_BUDGET, compressedThemeSize } from './theme-compression.mjs';

test('theme compression uses reproducible level 9 gzip with a zero modification time', () => {
  const original = Buffer.from('body { color: rebeccapurple; }\n'.repeat(100));
  const compressed = compress(original);

  assert.deepEqual(compressed, gzipSync(original, { level: 9 }));
  assert.equal(compressed.readUInt32LE(4), 0);
  assert.deepEqual(compress(original), compressed);
  assert.deepEqual(gunzipSync(compressed), original);
});

test('theme size sums the two independently compressed theme files', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'riosoma-theme-size-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const css = Buffer.from('body { color: rebeccapurple; }\n');
  const manifest = Buffer.from('{"name":"Sample"}\n');
  await writeFile(join(directory, 'theme.css'), css);
  await writeFile(join(directory, 'theme.json'), manifest);
  await writeFile(join(directory, 'image.png'), Buffer.alloc(30_000));

  assert.equal(THEME_BUDGET, 24_000);
  assert.equal(await compressedThemeSize(directory), compress(css).length + compress(manifest).length);
});
