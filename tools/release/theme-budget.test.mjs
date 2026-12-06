import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compressedThemeSize, THEME_BUDGET } from './theme-compression.mjs';

const catalog = fileURLToPath(new URL('../../themes/', import.meta.url));
const { themes } = JSON.parse(await readFile(join(catalog, 'index.json'), 'utf8'));

for (const { id } of themes) {
  test(`${id} stays within the compressed theme budget`, async (t) => {
    const bytes = await compressedThemeSize(join(catalog, id));
    t.diagnostic(`${id}: ${bytes} bytes`);
    assert.ok(bytes <= THEME_BUDGET, `${id}: ${bytes} bytes exceeds the ${THEME_BUDGET}-byte budget`);
  });
}
