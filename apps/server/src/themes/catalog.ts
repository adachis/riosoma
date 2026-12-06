import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMosCatalogIndex } from '@riosoma/contracts';
import { z } from 'zod';
import type { RuntimeConfig } from '../config.js';

/**
 * The generated themes this server serves at `/themes/`, read from the folder that holds their
 * `index.json`.  Only a theme's manifest is read here, to check that a theme and color scheme
 * someone picks for a database or a public page really exist.
 */
export function themesRoot(config: Pick<RuntimeConfig, 'themesDir'>): string | null {
  const candidates = [
    config.themesDir,
    resolve(dirname(fileURLToPath(import.meta.url)), '../../../../themes'),
    resolve(process.cwd(), 'themes'),
  ].filter((p): p is string => Boolean(p));
  return candidates.find((p) => existsSync(join(p, 'index.json'))) ?? null;
}

const mosFlags = new Map<string, boolean>();

/**
 * Whether the theme catalog at `config.themesDir` marks itself as mOS-based.
 * A server's theme directory is immutable for the lifetime of that build, so each root is checked once.
 */
export function isMosCatalog(config: Pick<RuntimeConfig, 'themesDir'> = { themesDir: undefined }): boolean {
  const root = themesRoot(config);
  if (!root) return false;
  const cached = mosFlags.get(root);
  if (cached !== undefined) return cached;
  let active: boolean;
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8'));
    active = isMosCatalogIndex(parsed);
  } catch {
    active = false;
  }
  mosFlags.set(root, active);
  return active;
}

const Manifest = z.object({
  defaultScheme: z.string(),
  schemes: z.array(z.object({ id: z.string() })),
  schemeAliases: z.record(z.string(), z.string()).optional(),
});
export type ThemeManifest = z.infer<typeof Manifest>;

export function knownScheme(manifest: ThemeManifest, scheme: string | undefined): string | undefined {
  const aliases = manifest.schemeAliases;
  const candidate = scheme && aliases && Object.hasOwn(aliases, scheme) ? aliases[scheme] : scheme;
  return manifest.schemes.find((item) => item.id === candidate)?.id;
}

// Manifests change only with a new build of the themes, which means a new server, so each one found
// is read once.  A theme that isn't there is never remembered, so made-up names can't fill the map.
const manifests = new Map<string, Promise<ThemeManifest | null>>();

/** A theme's manifest, or null when this server has no such theme. */
export function themeManifest(
  config: Pick<RuntimeConfig, 'themesDir'>,
  themeId: string,
): Promise<ThemeManifest | null> {
  const root = themesRoot(config);
  if (!root || !/^[a-z0-9-]{1,64}$/.test(themeId)) return Promise.resolve(null);
  const key = `${root}\n${themeId}`;
  let found = manifests.get(key);
  if (!found) {
    found = readFile(join(root, themeId, 'theme.json'), 'utf8')
      .then((text) => {
        const parsed = Manifest.safeParse(JSON.parse(text));
        return parsed.success ? parsed.data : null;
      })
      .catch(() => null);
    manifests.set(key, found);
    void found.then((manifest) => {
      if (!manifest) manifests.delete(key);
    });
  }
  return found;
}
