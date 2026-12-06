import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RETIRED_THEMES,
  THEME_RENAMES,
  type OrgSettings,
  type Preferences,
} from '@riosoma/contracts';
import { resolveThemeChoice } from '@riosoma/contracts/retired-themes';
import { DEFAULT_THEME, ThemeController } from '@riosoma/tokens';
import { parseDemoPreferences } from '../../demo-preferences';
import { themeFor } from '../../preferences';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const BOOT_JS = readFileSync(resolve(REPO_ROOT, 'apps/web/public/boot.js'), 'utf8');
const RIO_THEME_JS = readFileSync(resolve(REPO_ROOT, 'themes/rio-theme.js'), 'utf8');
const RETIRED_THEMES_TS = readFileSync(
  resolve(REPO_ROOT, 'packages/contracts/src/retired-themes.ts'),
  'utf8',
);

afterEach(() => {
  vi.unstubAllGlobals();
});

function runBoot(savedTheme: unknown) {
  const link: {
    id?: string;
    rel?: string;
    href?: string;
    attributes: Record<string, string>;
    setAttribute(k: string, v: string): void;
  } = {
    attributes: {},
    setAttribute(k, v) {
      this.attributes[k] = v;
    },
  };
  const root = { dataset: {} as Record<string, string> };
  const sandbox = {
    window: {},
    localStorage: {
      getItem: (key: string) =>
        key === 'rio.theme' && savedTheme !== null ? JSON.stringify(savedTheme) : null,
    },
    document: {
      documentElement: root,
      createElement: () => link,
      head: { appendChild: () => undefined },
    },
  };
  vm.runInNewContext(BOOT_JS, sandbox);
  return { root, link };
}

describe('retired theme read paths in web', () => {
  it.each(Object.entries(RETIRED_THEMES))(
    'themeFor moves retired %s to %s and drops scheme and mode',
    (retired, replacement) => {
      expect(
        themeFor({ theme: retired, scheme: 'old-scheme', mode: 'dark' } as Preferences, undefined),
      ).toEqual({ theme: replacement });
      expect(
        themeFor(
          {},
          { defaultTheme: { theme: retired, scheme: 'old-scheme', mode: 'dark' } } as OrgSettings,
        ),
      ).toEqual({ theme: replacement });
    },
  );

  it('themeFor preserves palette and mode until a manifest loads and falls back to DEFAULT_THEME', () => {
    expect(themeFor({ theme: 'bauhaus', scheme: 'midnight', mode: 'light' }, undefined)).toEqual({
      theme: 'bauhaus',
      scheme: 'midnight',
      mode: 'light',
    });
    expect(themeFor({ theme: 'not-a-theme', scheme: 'x' }, undefined)).toEqual({
      theme: 'not-a-theme',
      scheme: 'x',
      mode: undefined,
    });
    expect(themeFor(undefined, undefined)).toEqual(DEFAULT_THEME);
  });

  it('preserves renamed choices for first paint and remaps saved demo preferences', () => {
    expect(themeFor({ theme: 'industrial-retrofuturism', scheme: 'red' }, undefined)).toEqual({
      theme: 'industrial',
      scheme: 'red',
      mode: undefined,
    });
    expect(themeFor({ theme: 'retro-neo-future', scheme: 'spectrum', mode: 'crt' }, undefined)).toEqual({
      theme: 'retro-neon-future',
      scheme: 'spectrum',
      mode: 'crt',
    });
    expect(parseDemoPreferences({ theme: 'bubble', mode: 'dark' })).toEqual({
      theme: 'bubble', scheme: 'bubble-dark',
    });
    expect(parseDemoPreferences({ theme: 'retro-neo-future', mode: 'crt' })).toEqual({
      theme: 'retro-neon-future', scheme: 'phosphor-crt',
    });
    expect(parseDemoPreferences({ theme: 'retro-neo-future', scheme: 'ember', mode: 'crt' })).toEqual({
      theme: 'retro-neon-future', scheme: 'phosphor-crt',
    });
  });

  it.each(Object.entries(RETIRED_THEMES))(
    'boot.js rewrites retired localStorage theme %s to %s without scheme or mode',
    (retired, replacement) => {
      const { root, link } = runBoot({ theme: retired, scheme: 'old-scheme', mode: 'dark' });
      expect(root.dataset.theme).toBe(replacement);
      expect(root.dataset.scheme).toBeUndefined();
      expect(root.dataset.mode).toBeUndefined();
      expect(link.href).toBe(`/themes/${replacement}/theme.css`);
    },
  );

  it('the startup module stays free of zod and schema-building imports', () => {
    // The shell budget depends on this module importing nothing that builds schemas at load time.
    expect(RETIRED_THEMES_TS).not.toMatch(/from 'zod'/);
    expect(RETIRED_THEMES_TS).not.toMatch(/^import .*themes\.js/m);
  });

  it('boot.js carries exactly the RETIRED_THEMES map', () => {
    const match = BOOT_JS.match(/var RETIRED = (\{[\s\S]*?\});/);
    expect(match).not.toBeNull();
    const inline = vm.runInNewContext(`(${match![1]})`) as Record<string, string>;
    expect(inline).toEqual({ ...RETIRED_THEMES });
  });

  it('boot.js applies only ID renames and leaves legacy schemes for CSS aliases', () => {
    const match = BOOT_JS.match(/var THEME_RENAMES = (\{[\s\S]*?\});/);
    expect(vm.runInNewContext(`(${match![1]})`)).toEqual({ ...THEME_RENAMES });
    expect(BOOT_JS).not.toMatch(/(?:SCHEME_REMAP|LEGACY_DEFAULTS|MOS_DEFAULTS)/);

    const renamed = runBoot({ theme: 'retro-neo-future', scheme: 'spectrum', mode: 'crt' });
    expect(renamed.root.dataset).toEqual({ theme: 'retro-neon-future', scheme: 'spectrum', mode: 'crt' });
    expect(renamed.link.href).toBe('/themes/retro-neon-future/theme.css');

    const alias = runBoot({ theme: 'bauhaus', scheme: 'neonmoss' });
    expect(alias.root.dataset).toEqual({ theme: 'bauhaus', scheme: 'neonmoss' });
    const modeOnly = runBoot({ theme: 'bubble', mode: 'dark' });
    expect(modeOnly.root.dataset).toEqual({ theme: 'bubble', mode: 'dark' });
    expect(modeOnly.link.attributes.blocking).toBe('render');

    const validBoth = runBoot({ theme: 'nature', scheme: 'grove' });
    expect(validBoth.root.dataset).toEqual({ theme: 'nature', scheme: 'grove' });
    const unknown = runBoot({ theme: 'unknown-theme', scheme: 's1', mode: 'dark' });
    expect(unknown.root.dataset).toEqual({ theme: 'unknown-theme', scheme: 's1', mode: 'dark' });
    expect(unknown.link.href).toBe('/themes/unknown-theme/theme.css');
  });

  it('keeps rio-theme.js in sync and resolves mOS renames and schemes when catalog is mOS-based', async () => {
    for (const [retired, replacement] of Object.entries(RETIRED_THEMES)) {
      expect(RIO_THEME_JS).toContain(retired);
      expect(RIO_THEME_JS).toContain(replacement);
    }

    const head = { append: () => undefined };
    const link: { id?: string; rel?: string; href?: string; onload?: () => void } = {};
    const root = { dataset: {} as Record<string, string> };
    const fetchMock = vi.fn(async (url: URL) => {
      const path = String(url);
      if (path.endsWith('/retro-neon-future/theme.json')) {
        return {
          ok: true,
          json: async () => JSON.parse(readFileSync(resolve(REPO_ROOT, 'themes/retro-neon-future/theme.json'), 'utf8')),
        };
      }
      throw new Error(`Unexpected fetch ${path}`);
    });
    const sandbox = {
      URL,
      fetch: fetchMock,
      location: { href: 'http://localhost/' },
      window: {} as { RioTheme?: { setTheme(id: string, opts?: Record<string, string>): Promise<unknown> } },
      document: {
        currentScript: { src: 'http://localhost/themes/rio-theme.js' },
        documentElement: root,
        head,
        getElementById: () => null,
        createElement: () => {
          queueMicrotask(() => link.onload?.());
          return link;
        },
      },
    };
    vm.runInNewContext(RIO_THEME_JS, sandbox);
    await sandbox.window.RioTheme!.setTheme('retro-neo-future', { scheme: 'spectrum', mode: 'crt' });
    expect(root.dataset).toEqual({
      theme: 'retro-neon-future',
      scheme: 'phosphor-crt',
      themeSkin: 'mos',
    });
    expect(link.href).toBe('http://localhost/themes/retro-neon-future/theme.css');
  });

  it('drops the standalone switch and its stylesheet when a newer manifest is still pending', async () => {
    let releaseManifest!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => (releaseManifest = resolve));
    class Link {
      id = '';
      href = '';
      media = '';
      onload?: () => void;
      remove() {
        links.delete(this);
      }
    }
    const active = Object.assign(new Link(), { id: 'rio-theme', href: 'http://localhost/themes/nature/theme.css' });
    const links = new Set([active]);
    const root = { dataset: { theme: 'nature' } };
    const read = (theme: string) =>
      new Response(readFileSync(resolve(REPO_ROOT, `themes/${theme}/theme.json`), 'utf8'));
    const window = {} as { RioTheme: { setTheme(id: string, options?: { mode: string }): Promise<unknown> } };
    vm.runInNewContext(RIO_THEME_JS, {
      URL,
      window,
      fetch: (url: URL) => (url.pathname.includes('/bubble/') ? pending : Promise.resolve(read('bauhaus'))),
      location: { href: 'http://localhost/themes/rio-theme.js' },
      document: {
        documentElement: root,
        head: { append: (link: Link) => links.add(link) },
        getElementById: (id: string) => [...links].find((link) => link.id === id),
        createElement: () => new Link(),
      },
    });

    const first = window.RioTheme.setTheme('bauhaus');
    await vi.waitFor(() => expect(links.size).toBe(2));
    const old = [...links][1]!;
    expect(old.media).toBe('not all');
    const latest = window.RioTheme.setTheme('bubble', { mode: 'dark' });
    old.onload?.();
    await first;
    expect([...links]).toEqual([active]);
    expect(root.dataset.theme).toBe('nature');

    releaseManifest(read('bubble'));
    await vi.waitFor(() => expect(links.size).toBe(2));
    [...links][1]!.onload?.();
    await latest;
    expect([...links].map((link) => [link.id, link.media])).toEqual([['rio-theme', 'all']]);
    expect(root.dataset).toMatchObject({ theme: 'bubble', scheme: 'bubble-dark' });
  });

  it('opens a renamed-in-mOS theme listed by a configured pre-mOS catalog', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL) => {
        const path = String(url);
        if (path.endsWith('/themes/index.json')) {
          return Response.json({
            themes: [
              {
                id: 'industrial-retrofuturism',
                name: 'Industrial Retrofuturism',
                css: 'industrial-retrofuturism/theme.css',
                manifest: 'industrial-retrofuturism/theme.json',
                defaultScheme: 'red',
                schemeCount: 1,
                modes: [],
              },
            ],
          });
        }
        if (path.endsWith('/themes/industrial-retrofuturism/theme.json')) {
          return Response.json({
            id: 'industrial-retrofuturism',
            name: 'Industrial Retrofuturism',
            css: 'theme.css',
            defaultScheme: 'red',
            schemes: [{ id: 'red', name: 'Red', appearance: 'light' }],
            modes: [],
            defaultMode: null,
            surfaces: [],
          });
        }
        return new Response(null, { status: 404 });
      }),
    );
    const controller = new ThemeController(
      '/themes/',
      { baseURI: 'http://riosoma.test/' } as Document,
      resolveThemeChoice,
    );
    const choice = (await controller.list()).find((entry) => entry.id === 'industrial-retrofuturism');
    expect(choice).toBeDefined();
    await expect(controller.manifest(choice!.id)).resolves.toMatchObject({ id: 'industrial-retrofuturism' });
  });
});
