import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const script = fileURLToPath(new URL('./stage-themes.mjs', import.meta.url));

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'riosoma-stage-themes-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, 'source');
  const destination = join(directory, 'staged');
  const css = 'sample/theme.css';
  const manifest = 'sample/theme.json';
  const font = 'assets/fonts/sample.woff2';
  const image = 'assets/images/sample.png';
  const originals = {
    'index.json': JSON.stringify({ themes: [{ id: 'sample', css, manifest }] }) + '\n'.repeat(200),
    'aliases.json': '{}',
    'FONT-LICENSES.md': 'Sample font license.\n'.repeat(30),
    'rio-theme.js': '/* Sample theme script. */\n'.repeat(30),
    [css]: 'body { color: rebeccapurple; }\n'.repeat(30),
    [manifest]:
      JSON.stringify({ assets: [{ path: image }], remoteFonts: [{ path: font }] }) + '\n'.repeat(200),
    [`sample/${font}`]: Buffer.alloc(512),
    [`sample/${image}`]: Buffer.alloc(512),
  };
  for (const [relative, content] of Object.entries(originals)) {
    const path = join(source, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  const stage = () => execFileSync(process.execPath, [script, source, destination]);
  return { css, destination, originals, source, stage };
}

test('staged compressible theme text has reproducible, byte-exact gzip siblings', async (t) => {
  const { destination, originals, stage } = await fixture(t);
  stage();

  const compressed = new Map();
  for (const relative of ['index.json', 'rio-theme.js', 'sample/theme.css', 'sample/theme.json']) {
    const path = join(destination, relative);
    const original = await readFile(path);
    const gzip = await readFile(`${path}.gz`);
    assert.deepEqual(original, Buffer.from(originals[relative]), relative);
    assert.ok(gzip.length < original.length, relative);
    assert.deepEqual(gunzipSync(gzip), original, relative);
    compressed.set(path, gzip);
  }

  stage();
  for (const [path, gzip] of compressed) {
    assert.deepEqual(await readFile(`${path}.gz`), gzip, path);
  }
});

test('staging skips small text, licenses, fonts, and images and removes obsolete gzip siblings', async (t) => {
  const { css, destination, originals, source, stage } = await fixture(t);
  stage();

  for (const relative of [
    'aliases.json',
    'FONT-LICENSES.md',
    'sample/assets/fonts/sample.woff2',
    'sample/assets/images/sample.png',
  ]) {
    const path = join(destination, relative);
    assert.deepEqual(await readFile(path), Buffer.from(originals[relative]), relative);
    await assert.rejects(readFile(`${path}.gz`), { code: 'ENOENT' });
  }

  const stagedCss = join(destination, css);
  await readFile(`${stagedCss}.gz`);
  await writeFile(join(source, css), 'a{}');
  stage();
  assert.equal(await readFile(stagedCss, 'utf8'), 'a{}');
  await assert.rejects(readFile(`${stagedCss}.gz`), { code: 'ENOENT' });
});

test('the source install guide shows how to stage and serve a theme catalog', async () => {
  const guide = await readFile(new URL('../../docs/install/from-source.md', import.meta.url), 'utf8');
  assert.ok(
    guide.includes('`node tools/release/stage-themes.mjs themes <folder>`'),
    'The source install guide should show the theme staging command',
  );
  assert.match(guide, /`RIOSOMA_THEMES_DIR`/);
});
