import { afterEach, describe, expect, it, vi } from 'vitest';
import catalogIndex from '../../../themes/index.json';
import {
  ThemeController,
  isMosCatalogIndex,
  remembered,
  resolveScheme,
  schemeForAppearance,
  type ThemeManifest,
} from './themes';

const manifest = (id: string): ThemeManifest => ({
  id,
  name: id,
  css: 'theme.css',
  defaultScheme: 'base',
  schemes: [{ id: 'base', name: 'Base', appearance: 'light' }],
  modes: [],
  defaultMode: null,
  surfaces: [],
});

/** Just enough of a document for the theme switcher, so the test decides when each stylesheet loads. */
class FakeLink {
  rel = '';
  href = '';
  id = '';
  media = '';
  dataset: Record<string, string> = {};
  sheet: object | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(private readonly head: FakeHead) {}
  remove() {
    this.head.links = this.head.links.filter((l) => l !== this);
  }
  after(next: FakeLink) {
    this.head.links.splice(this.head.links.indexOf(this) + 1, 0, next);
  }
}

class FakeHead {
  links: FakeLink[] = [];
  append(link: FakeLink) {
    this.links.push(link);
  }
}

function fakeDocument() {
  const head = new FakeHead();
  const doc = {
    baseURI: 'http://localhost/',
    head,
    documentElement: { dataset: {} as Record<string, string>, style: {} as Record<string, string> },
    createElement: () => new FakeLink(head),
    getElementById: (id: string) => head.links.find((l) => l.id === id) ?? null,
    querySelectorAll: () => head.links.filter((l) => 'rioTheme' in l.dataset || l.id === 'rio-theme'),
  };
  return { doc: doc as unknown as Document, head, root: doc.documentElement };
}

afterEach(() => vi.unstubAllGlobals());

it('resolves mode-only choices from the legacy default and uses the published appearance defaults', () => {
  const theme: ThemeManifest = {
    ...manifest('sample'),
    schemes: [
      { id: 'base', name: 'Base', appearance: 'light' },
      { id: 'night', name: 'Night', appearance: 'dark' },
      { id: 'coal', name: 'Coal', appearance: 'dark' },
    ],
    defaultSchemes: { light: 'base', dark: 'coal' },
    schemeAliases: { old: 'base' },
    legacyDefaultScheme: 'old',
    legacyModeAliases: { old: { dark: 'night' } },
  };
  expect(resolveScheme(theme, undefined, 'dark')).toBe('night');
  expect(resolveScheme(theme, 'old', 'dark')).toBe('night');
  expect(resolveScheme(theme, 'old', 'unrecognized')).toBe('base');
  expect(resolveScheme(theme, '__proto__', 'dark')).toBe('base');
  expect(schemeForAppearance(theme, 'dark', 'night')?.id).toBe('night');
  expect(schemeForAppearance(theme, 'dark', 'base')?.id).toBe('coal');
  expect(schemeForAppearance(manifest('light-only'), 'dark')).toBeUndefined();
});

describe('ThemeController', () => {
  it('cancels a loading sheet as soon as a newer switch starts, while its manifest is still pending', async () => {
    let releaseThird!: (response: Response) => void;
    const third = new Promise<Response>((resolve) => (releaseThird = resolve));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL) => {
        const id = String(url).split('/').at(-2)!;
        return id === 'third' ? third : Response.json(manifest(id));
      }),
    );
    const { doc, head, root } = fakeDocument();
    const themes = new ThemeController('/themes/', doc);
    const options = { remember: false };
    const first = themes.apply({ theme: 'first' }, options);
    await vi.waitFor(() => expect(head.links).toHaveLength(1));
    head.links[0]!.onload?.();
    await first;

    const second = themes.apply({ theme: 'second' }, options);
    await vi.waitFor(() => expect(head.links).toHaveLength(2));
    const canceled = head.links[1]!;
    expect(canceled.media).toBe('not all');
    const latest = themes.apply({ theme: 'third' }, options);
    canceled.onload?.();
    await second;
    expect(head.links.map((link) => link.href)).toEqual(['http://localhost/themes/first/theme.css']);
    expect(root.dataset.theme).toBe('first');

    releaseThird(Response.json(manifest('third')));
    await vi.waitFor(() => expect(head.links).toHaveLength(2));
    head.links[1]!.onload?.();
    await latest;
    expect(head.links.map((link) => [link.href, link.media])).toEqual([
      ['http://localhost/themes/third/theme.css', 'all'],
    ]);
    expect(root.dataset.theme).toBe('third');
  });

  it('tries the catalog again after an offline failure', async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(Response.json({ themes: [] }));
    vi.stubGlobal('fetch', fetch);
    const themes = new ThemeController('/themes/', fakeDocument().doc);
    await expect(themes.list()).rejects.toThrow('offline');
    await expect(themes.list()).resolves.toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('applies a saved scheme alias and clears the skin when returning to a legacy theme', async () => {
    const mos: ThemeManifest = {
      ...manifest('bauhaus'),
      skin: 'mos',
      schemes: [
        { id: 'base', name: 'Base', appearance: 'light' },
        { id: 'midnight', name: 'Midnight', appearance: 'dark' },
      ],
      schemeAliases: { neonmoss: 'midnight' },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL) => {
        const id = String(url).split('/').at(-2)!;
        return new Response(JSON.stringify(id === 'bauhaus' ? mos : manifest(id)));
      }),
    );
    const { doc, head, root } = fakeDocument();
    const themes = new ThemeController('/themes/', doc);
    const applied = themes.apply({ theme: 'bauhaus', scheme: 'neonmoss' }, { remember: false });
    await vi.waitFor(() => expect(head.links).toHaveLength(1));
    head.links[0]!.onload?.();
    await expect(applied).resolves.toEqual({ theme: 'bauhaus', scheme: 'midnight' });
    expect(root.dataset.themeSkin).toBe('mos');
    expect(root.style.colorScheme).toBe('dark');

    const legacy = themes.apply({ theme: 'nature' }, { remember: false });
    await vi.waitFor(() => expect(head.links).toHaveLength(2));
    head.links[1]!.onload?.();
    await legacy;
    expect(root.dataset.themeSkin).toBeUndefined();
    expect(root.dataset.scheme).toBe('base');
  });

  it('waits for shared skin styles before applying a theme that is still current', async () => {
    const mos: ThemeManifest = { ...manifest('bauhaus'), skin: 'mos' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL) => {
        const id = String(url).split('/').at(-2)!;
        return new Response(JSON.stringify(id === 'bauhaus' ? mos : manifest(id)));
      }),
    );
    let finishSkin!: () => void;
    const skin = new Promise<void>((resolve) => {
      finishSkin = resolve;
    });
    const prepare = vi.fn((theme: ThemeManifest) => (theme.skin === 'mos' ? skin : undefined));
    const { doc, head, root } = fakeDocument();
    const themes = new ThemeController('/themes/', doc, undefined, {}, prepare);
    const delayed = themes.apply({ theme: 'bauhaus' }, { remember: false });
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledWith(mos));
    expect(head.links).toHaveLength(0);
    expect(root.dataset.themeSkin).toBeUndefined();

    const legacy = themes.apply({ theme: 'nature' }, { remember: false });
    await vi.waitFor(() => expect(head.links).toHaveLength(1));
    head.links[0]!.onload?.();
    await legacy;
    finishSkin();
    await delayed;
    expect(head.links.map((link) => link.href)).toEqual(['http://localhost/themes/nature/theme.css']);
    expect(root.dataset.theme).toBe('nature');
    expect(root.dataset.themeSkin).toBeUndefined();
  });

  it('keeps the personal stylesheet when a forced manifest finishes after leaving the database', async () => {
    let releaseForced!: (response: Response) => void;
    const delayed = new Promise<Response>((resolve) => {
      releaseForced = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL) => {
        const id = String(url).split('/').at(-2)!;
        return id === 'beta' ? delayed : new Response(JSON.stringify(manifest(id)));
      }),
    );
    const stored = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    });
    const { doc, head, root } = fakeDocument();
    const controller = new ThemeController('/themes/', doc);
    const personal = controller.apply({ theme: 'alpha' });
    await vi.waitFor(() => expect(head.links).toHaveLength(1));
    head.links[0]!.onload?.();
    await personal;

    const forced = controller.apply({ theme: 'beta' }, { remember: false });
    let forcedSettled = false;
    void forced.then(() => {
      forcedSettled = true;
    });
    await controller.apply({ theme: 'alpha' });
    releaseForced(new Response(JSON.stringify(manifest('beta'))));
    // If a stale request inserts a stylesheet, finish loading it before checking the page.
    await vi.waitFor(() => {
      head.links.find((link) => link.href.includes('/beta/'))?.onload?.();
      expect(forcedSettled).toBe(true);
    });
    await forced;
    expect(root.dataset.theme).toBe('alpha');
    expect(root.dataset.scheme).toBe('base');
    expect(head.links.map((link) => link.href)).toEqual([
      new URL('themes/alpha/theme.css', doc.baseURI).href,
    ]);
    expect(JSON.parse(stored.get('rio.theme')!)).toEqual({ theme: 'alpha', scheme: 'base' });
  });

  it('leaves exactly one theme stylesheet when changes overlap and finish out of order', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL) => new Response(JSON.stringify(manifest(String(url).split('/').at(-2)!)))),
    );
    const { doc, head, root } = fakeDocument();
    const controller = new ThemeController('/themes/', doc);
    const first = controller.apply({ theme: 'alpha' });
    const second = controller.apply({ theme: 'beta' });
    await vi.waitFor(() => expect(head.links.some((l) => l.href.includes('/beta/'))).toBe(true));
    // The newer choice already removed the older link that was still loading.
    expect(head.links.map((l) => l.href)).toEqual(['http://localhost/themes/beta/theme.css']);
    for (const link of [...head.links].reverse()) link.onload?.();
    await Promise.all([first, second]);
    expect(head.links).toHaveLength(1);
    expect(head.links[0]!.id).toBe('rio-theme');
    expect(root.dataset.theme).toBe('beta');
  });

  it('replaces the stylesheet the page started with', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(manifest('gamma')))),
    );
    const { doc, head, root } = fakeDocument();
    const boot = new FakeLink(head);
    boot.id = 'rio-theme';
    boot.href = 'http://localhost/themes/nature/theme.css';
    head.append(boot);
    const applied = new ThemeController('/themes/', doc).apply({ theme: 'gamma' });
    await vi.waitFor(() => expect(head.links).toHaveLength(2));
    head.links[1]!.onload?.();
    await applied;
    expect(head.links.map((l) => l.href)).toEqual(['http://localhost/themes/gamma/theme.css']);
    expect(root.dataset.theme).toBe('gamma');
  });

  it('remembers a theme for the next visit only when asked to, so a forced one never sticks', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL) => new Response(JSON.stringify(manifest(String(url).split('/').at(-2)!)))),
    );
    const stored = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    });
    const { doc, head } = fakeDocument();
    const controller = new ThemeController('/themes/', doc);
    const own = controller.apply({ theme: 'alpha' });
    await vi.waitFor(() => expect(head.links).toHaveLength(1));
    head.links[0]!.onload?.();
    await own;
    expect(JSON.parse(stored.get('rio.theme')!)).toEqual({ theme: 'alpha', scheme: 'base' });
    const forced = controller.apply({ theme: 'beta' }, { remember: false });
    await vi.waitFor(() => expect(head.links.some((l) => l.href.includes('/beta/'))).toBe(true));
    head.links.find((l) => l.href.includes('/beta/'))!.onload?.();
    await forced;
    expect(JSON.parse(stored.get('rio.theme')!)).toEqual({ theme: 'alpha', scheme: 'base' });
  });

  it('resolves retired choices via resolver in remembered(), manifest(), and apply()', async () => {
    const retired: Record<string, string> = { kicks: 'brutalist-neo', 'pixel-art-game': 'retro-game-manual' };
    const resolve = (choice: { theme: string; scheme?: string; mode?: string }) =>
      retired[choice.theme] ? { theme: retired[choice.theme]! } : choice;

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (url: URL) =>
          new Response(
            JSON.stringify({
              ...manifest(String(url).split('/').at(-2)!),
              modes: ['light', 'dark'],
              defaultMode: 'light',
            }),
          ),
      ),
    );
    const stored = new Map<string, string>([
      ['rio.theme', JSON.stringify({ theme: 'kicks', scheme: 'riot', mode: 'dark' })],
    ]);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    });

    expect(remembered(resolve)).toEqual({ theme: 'brutalist-neo' });

    const { doc, head, root } = fakeDocument();
    const controller = new ThemeController('/themes/', doc, resolve);
    expect((await controller.manifest('pixel-art-game')).id).toBe('retro-game-manual');

    const pending = controller.apply({ theme: 'kicks', scheme: 'riot', mode: 'dark' });
    await vi.waitFor(() => expect(head.links.some((l) => l.href.includes('/brutalist-neo/'))).toBe(true));
    head.links[0]!.onload?.();
    const applied = await pending;

    expect(applied).toEqual({ theme: 'brutalist-neo', scheme: 'base', mode: 'light' });
    expect(root.dataset.theme).toBe('brutalist-neo');
    expect(root.dataset.scheme).toBe('base');
    expect(root.dataset.mode).toBe('light');
    expect(JSON.parse(stored.get('rio.theme')!)).toEqual({
      theme: 'brutalist-neo',
      scheme: 'base',
      mode: 'light',
    });

    stored.set('rio.theme', JSON.stringify({ theme: 'unknown-theme', scheme: 'x' }));
    expect(remembered(resolve)).toEqual({ theme: 'unknown-theme', scheme: 'x' });
  });

  it('notifies catalog hooks and re-resolves when an mOS manifest loads mid-apply', async () => {
    let mos = false;
    const resolve = (choice: { theme: string; scheme?: string; mode?: string }) =>
      mos && choice.theme === 'retro-neo-future'
        ? { theme: 'retro-neon-future', scheme: 'retro-neon-future-platinum-amber' }
        : choice;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL) => {
        const path = String(url);
        if (path.endsWith('/index.json')) {
          return new Response(JSON.stringify({ mos: true, themes: [{ id: 'retro-neon-future' }] }));
        }
        const id = path.split('/').at(-2)!;
        return new Response(
          JSON.stringify({
            ...manifest(id),
            id,
            mos: true,
            defaultScheme: 'retro-neon-future-platinum-amber',
            schemes: [
              { id: 'retro-neon-future-platinum-amber', name: 'Platinum Amber', appearance: 'light' },
            ],
          }),
        );
      }),
    );

    const { doc, head, root } = fakeDocument();
    const controller = new ThemeController('/themes/', doc, resolve, {
      onIndex: (raw) => {
        if ((raw as { mos?: boolean }).mos) mos = true;
      },
      onManifest: (raw) => {
        if ((raw as { mos?: boolean }).mos) mos = true;
      },
    });
    const pending = controller.apply({ theme: 'retro-neo-future', scheme: 'spectrum', mode: 'crt' });
    await vi.waitFor(() => expect(head.links.some((l) => l.href.includes('/retro-neon-future/'))).toBe(true));
    head.links[0]!.onload?.();
    const applied = await pending;

    expect(applied).toEqual({
      theme: 'retro-neon-future',
      scheme: 'retro-neon-future-platinum-amber',
    });
    expect(root.dataset.theme).toBe('retro-neon-future');
    expect(root.dataset.scheme).toBe('retro-neon-future-platinum-amber');
    await controller.list();
    expect(mos).toBe(true);
  });

  it('does not apply mOS renames after listing a pre-mOS catalog', async () => {
    const resolve = (
      choice: { theme: string; scheme?: string; mode?: string },
      options?: { mos?: boolean },
    ) =>
      options?.mos !== false && choice.theme === 'industrial-retrofuturism'
        ? { ...choice, theme: 'industrial' }
        : choice;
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
          return Response.json(manifest('industrial-retrofuturism'));
        }
        return new Response(null, { status: 404 });
      }),
    );
    const themes = new ThemeController('/themes/', fakeDocument().doc, resolve);
    const choice = (await themes.list()).find((entry) => entry.id === 'industrial-retrofuturism');
    expect(choice).toBeDefined();
    await expect(themes.manifest(choice!.id)).resolves.toMatchObject({ id: 'industrial-retrofuturism' });
  });

  it('requires an explicit marker to treat a catalog index as mOS', () => {
    expect(isMosCatalogIndex({})).toBe(false);
    expect(isMosCatalogIndex({ themes: [{ id: 'industrial' }] })).toBe(false);
    expect(isMosCatalogIndex({ themes: [{ id: 'retro-neon-future' }] })).toBe(false);
    expect(isMosCatalogIndex({ mos: true, themes: [] })).toBe(true);
    expect(isMosCatalogIndex({ system: 'mos', themes: [] })).toBe(true);
    expect(isMosCatalogIndex({ mos: false, system: 'mos', themes: [] })).toBe(false);

    expect(catalogIndex.system).toBe('mos');
    expect(isMosCatalogIndex(catalogIndex)).toBe(true);
  });
});
