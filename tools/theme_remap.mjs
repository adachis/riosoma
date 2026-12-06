// Generate the shared mOS rollout remap from the published catalog.
import { deepStrictEqual } from 'node:assert';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { format, resolveConfig } from 'prettier';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (path) => readFileSync(resolve(ROOT, path), 'utf8');
const catalog = JSON.parse(read('themes/index.json')).themes;
const { themes: renames, schemes, modes, legacyDefaults } = JSON.parse(read('themes/aliases.json'));
const ids = new Set(catalog.map((theme) => theme.id));
for (const id of [...Object.values(renames), ...Object.keys(schemes), ...Object.keys(modes)]) {
  if (!ids.has(id)) throw new Error(`Remap targets unknown theme ${id}`);
}
const defaults = {};
for (const entry of catalog) {
  const { id, defaultScheme, defaultSchemes } = entry;
  const manifest = JSON.parse(read(`themes/${entry.manifest}`));
  const schemesInManifest = new Set(manifest.schemes.map((scheme) => scheme.id));
  if (manifest.legacyDefaultScheme !== legacyDefaults[id] || !legacyDefaults[id]) {
    throw new Error(`${id}: legacy defaults disagree`);
  }
  deepStrictEqual(manifest.schemeAliases ?? {}, schemes[id] ?? {}, `${id}: scheme aliases disagree`);
  deepStrictEqual(manifest.legacyModeAliases ?? {}, modes[id] ?? {}, `${id}: mode aliases disagree`);
  defaults[id] = { default: defaultScheme, ...defaultSchemes };
  for (const scheme of [
    ...Object.values(defaults[id]),
    ...Object.values(schemes[id] ?? {}),
    ...Object.values(modes[id] ?? {}).flatMap(Object.values),
  ]) {
    if (!schemesInManifest.has(scheme)) throw new Error(`${id}: remap targets unknown scheme ${scheme}`);
  }
}
const modesByTuple = Object.fromEntries(
  Object.entries(modes).map(([id, byScheme]) => [
    id,
    Object.fromEntries(
      Object.entries(byScheme).flatMap(([scheme, byMode]) =>
        Object.entries(byMode).map(([mode, target]) => [`${scheme}|${mode}`, target]),
      ),
    ),
  ]),
);
const generated = '// Generated from themes/aliases.json and the catalog by tools/theme_remap.mjs.\n';
const strings = 'Readonly<Record<string, string>>';
const lookups = `Readonly<Record<string, ${strings}>>`;

async function publish(path, source, parser) {
  const output = parser ? await format(source, { ...(await resolveConfig(path)), parser }) : source;
  if (process.argv.includes('--check')) {
    if (read(path) !== output) throw new Error(`${path} is out of date. Run node tools/theme_remap.mjs.`);
  } else {
    writeFileSync(resolve(ROOT, path), output);
  }
}

await publish(
  'packages/contracts/src/theme-renames.generated.ts',
  generated + `export const THEME_RENAMES: ${strings} = ${JSON.stringify(renames)};\n`,
  'typescript',
);
const remap =
  `export const LEGACY_THEME_DEFAULTS: ${strings} = ${JSON.stringify(legacyDefaults)};\n` +
  `export const LEGACY_SCHEME_REMAP: ${lookups} = ${JSON.stringify(schemes)};\n` +
  `export const LEGACY_SCHEME_MODE_REMAP: ${lookups} = ${JSON.stringify(modesByTuple)};\n`;
const themeDefaults =
  `export const MOS_THEME_DEFAULTS: Readonly<Record<string, { readonly default: string; readonly light?: string; readonly dark?: string }>> = ${JSON.stringify(defaults)};\n`;

await publish('packages/contracts/src/theme-remap.generated.ts', generated + remap + themeDefaults, 'typescript');
await publish(
  'apps/server/src/migrations/mos-theme-remap-0156.generated.ts',
  generated +
    '// Frozen input for migration 0156.  Future catalog changes use a new migration snapshot.\n' +
    `export const THEME_RENAMES: ${strings} = ${JSON.stringify(renames)};\n` +
    remap + themeDefaults,
  'typescript',
);

for (const [path, parser] of [
  ['apps/web/public/boot.js', 'babel'],
  ['themes/rio-theme.js', undefined],
]) {
  const marker = /\/\* BEGIN GENERATED THEME RENAMES \*\/[\s\S]*?\/\* END GENERATED THEME RENAMES \*\//;
  const source = read(path);
  if (!marker.test(source)) throw new Error(`${path} is missing the generated rename markers.`);
  const block =
    '/* BEGIN GENERATED THEME RENAMES */\n' +
    `  var THEME_RENAMES = ${JSON.stringify(renames)};\n` +
    '  /* END GENERATED THEME RENAMES */';
  await publish(path, source.replace(marker, block), parser);
}
