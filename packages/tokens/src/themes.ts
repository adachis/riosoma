/**
 * Theme switching, following the contract in themes/README.md: one stylesheet per theme, plus
 * `data-scheme`, `data-mode`, and `data-surface` attributes.  The new stylesheet loads before the
 * old one is removed, so the page never renders unstyled.
 */
export interface SchemeInfo {
  id: string;
  name: string;
  appearance: 'light' | 'dark';
  palette?: string;
}

export interface ThemeManifest {
  id: string;
  name: string;
  css: string;
  defaultScheme: string;
  schemes: SchemeInfo[];
  modes: string[];
  defaultMode: string | null;
  surfaces: string[];
  skin?: 'mos';
  defaultSchemes?: Partial<Record<SchemeInfo['appearance'], string>>;
  schemeAliases?: Record<string, string>;
  legacyDefaultScheme?: string;
  legacyModeAliases?: Record<string, Record<string, string>>;
}

export interface ThemeIndexEntry {
  id: string;
  name: string;
  css: string;
  manifest: string;
  defaultScheme: string;
  schemeCount: number;
  modes: string[];
}

export interface ThemeChoice {
  theme: string;
  scheme?: string | undefined;
  mode?: string | undefined;
}

export const DEFAULT_THEME: ThemeChoice = { theme: 'nature', scheme: 'grove' };

const LINK_ID = 'rio-theme';
const STORAGE_KEY = 'rio.theme';
const THEME_SLUG = /^[a-z0-9-]{1,64}$/;

export function resolveScheme(manifest: ThemeManifest, scheme?: string, mode?: string): string {
  const legacyScheme = scheme ?? manifest.legacyDefaultScheme;
  const modes = manifest.legacyModeAliases;
  const byMode =
    legacyScheme && modes && Object.hasOwn(modes, legacyScheme) ? modes[legacyScheme] : undefined;
  const aliases = manifest.schemeAliases;
  const candidate =
    mode && byMode && Object.hasOwn(byMode, mode)
      ? byMode[mode]
      : scheme && aliases && Object.hasOwn(aliases, scheme)
        ? aliases[scheme]
        : scheme;
  return manifest.schemes.find((item) => item.id === candidate)?.id ?? manifest.defaultScheme;
}

/** Use the selected palette in its own appearance and the style's default in the other. */
export function schemeForAppearance(
  manifest: ThemeManifest,
  appearance: SchemeInfo['appearance'],
  scheme?: string,
  mode?: string,
): SchemeInfo | undefined {
  const selected = resolveScheme(manifest, scheme, mode);
  return (
    manifest.schemes.find((item) => item.appearance === appearance && item.id === selected) ??
    manifest.schemes.find(
      (item) => item.appearance === appearance && item.id === manifest.defaultSchemes?.[appearance],
    ) ??
    manifest.schemes.find((item) => item.appearance === appearance)
  );
}

export interface ThemeControllerHooks {
  onIndex?: (rawIndex: unknown) => void;
  onManifest?: (rawManifest: unknown) => void;
}

export function isMosCatalogIndex(index: unknown): boolean {
  if (!index || typeof index !== 'object' || Array.isArray(index)) return false;
  const obj = index as { mos?: unknown; system?: unknown };
  if (obj.mos === false) return false;
  return obj.mos === true || obj.system === 'mos';
}

export class ThemeController {
  private readonly manifests = new Map<string, Promise<ThemeManifest>>();
  private index: Promise<ThemeIndexEntry[]> | null = null;
  private mosCatalog: boolean | undefined;

  constructor(
    private readonly base = '/themes/',
    private readonly doc: Document = document,
    private readonly resolve: (choice: ThemeChoice, options?: { mos?: boolean }) => ThemeChoice = (choice) =>
      choice,
    private readonly hooks: ThemeControllerHooks = {},
    private readonly prepare?: (manifest: ThemeManifest) => Promise<unknown> | void,
  ) {}

  list(): Promise<ThemeIndexEntry[]> {
    if (!this.index) {
      this.index = this.getJson<{ themes: ThemeIndexEntry[] }>('index.json').then((r) => {
        this.mosCatalog = isMosCatalogIndex(r);
        this.hooks.onIndex?.(r);
        return r.themes;
      });
      void this.index.catch(() => (this.index = null));
    }
    return this.index;
  }

  manifest(themeId: string): Promise<ThemeManifest> {
    const resolved = this.resolveChoice({ theme: themeId }).theme;
    let m = this.manifests.get(resolved);
    if (!m) {
      m = this.getJson<ThemeManifest>(`${resolved}/theme.json`).then((manifest) => {
        this.hooks.onManifest?.(manifest);
        return manifest;
      });
      m.catch(() => this.manifests.delete(resolved));
      this.manifests.set(resolved, m);
    }
    return m;
  }

  /**
   * Applies a theme to the whole page and returns what was actually applied after fallbacks.  The
   * browser remembers it for the next visit's first paint, unless `remember` is false, as it is for
   * a theme a database forces while it's open.
   */
  async apply(
    choice: ThemeChoice,
    options: { remember?: boolean } = {},
  ): Promise<Required<Pick<ThemeChoice, 'theme' | 'scheme'>> & { mode?: string }> {
    let resolved = this.resolveChoice(choice);
    const generation = ++this.generation;
    this.cancelPending();
    let m = await this.manifest(resolved.theme);
    if (generation === this.generation) await this.prepare?.(m);
    // Catalog metadata and preparation can make palette remapping available.
    const nextResolved = this.resolveChoice(choice);
    if (
      nextResolved.theme !== resolved.theme ||
      nextResolved.scheme !== resolved.scheme ||
      nextResolved.mode !== resolved.mode
    ) {
      resolved = nextResolved;
      if (resolved.theme !== m.id) m = await this.manifest(resolved.theme);
    }
    const scheme = resolveScheme(m, resolved.scheme, resolved.mode);
    const mode = m.modes.length
      ? resolved.mode && m.modes.includes(resolved.mode)
        ? resolved.mode
        : (m.defaultMode ?? undefined)
      : undefined;
    const superseded = {
      theme: resolved.theme,
      scheme,
      ...(mode ? { mode } : {}),
    };
    // A delayed manifest or skin must not replace the stylesheet for a newer choice.
    if (generation !== this.generation) return superseded;
    const link = await this.loadStylesheet(new URL(`${resolved.theme}/${m.css}`, this.baseUrl()).href);
    // Check again after loading so a superseded choice never updates attributes or storage.
    if (generation !== this.generation) return superseded;
    if (link) {
      this.pending = null;
      this.settlePending = null;
      for (const current of this.doc.querySelectorAll<HTMLLinkElement>(
        'link[data-rio-theme], link#rio-theme',
      )) {
        if (current !== link) current.remove();
      }
      link.id = LINK_ID;
      link.media = 'all';
    }
    const root = this.doc.documentElement;
    root.dataset.theme = resolved.theme;
    if (m.skin === 'mos') root.dataset.themeSkin = m.skin;
    else delete root.dataset.themeSkin;
    setScheme(scheme, root);
    setMode(mode, root);
    const appearance = m.schemes.find((s) => s.id === scheme)?.appearance ?? 'light';
    root.style.colorScheme = mode === 'dark' ? 'dark' : mode === 'light' ? 'light' : appearance;
    const applied = { theme: resolved.theme, scheme, ...(mode ? { mode } : {}) };
    if (options.remember !== false) remember(applied);
    return applied;
  }

  private resolveChoice(choice: ThemeChoice): ThemeChoice {
    return this.resolve(choice, this.mosCatalog === undefined ? undefined : { mos: this.mosCatalog });
  }

  private baseUrl(): string {
    return new URL(this.base, this.doc.baseURI).href;
  }

  private async getJson<T>(path: string): Promise<T> {
    const res = await fetch(new URL(path, this.baseUrl()));
    if (!res.ok) throw new Error(`Couldn't load ${path} (${res.status})`);
    return (await res.json()) as T;
  }

  private pending: HTMLLinkElement | null = null;
  private settlePending: (() => void) | null = null;
  private generation = 0;

  private cancelPending(): void {
    this.pending?.remove();
    this.pending = null;
    this.settlePending?.();
    this.settlePending = null;
  }

  private loadStylesheet(href: string): Promise<HTMLLinkElement | null> {
    const current = this.doc.getElementById(LINK_ID) as HTMLLinkElement | null;
    if (current?.href === href && (!current.dataset.rioThemeBoot || current.sheet))
      return Promise.resolve(null);
    const next = this.doc.createElement('link');
    next.rel = 'stylesheet';
    next.media = 'not all';
    next.href = href;
    next.dataset.rioTheme = '';
    this.pending = next;
    return new Promise((resolve, reject) => {
      this.settlePending = () => resolve(null);
      const done = () => {
        resolve(this.pending === next ? next : null);
      };
      next.onload = done;
      // An @import inside the sheet failing (a font server while offline) still fires error, but
      // the theme applies; only a sheet that never loaded counts as a failure.
      next.onerror = () => {
        if (next.sheet) return done();
        next.remove();
        if (this.pending === next) {
          this.pending = null;
          this.settlePending = null;
        }
        reject(new Error(`Couldn't load ${href}`));
      };
      // Insert right after the current theme so the cascade order stays put.
      if (current) current.after(next);
      else this.doc.head.append(next);
    });
  }
}

export function setScheme(schemeId: string | undefined, el: HTMLElement): void {
  if (schemeId) el.dataset.scheme = schemeId;
  else delete el.dataset.scheme;
}

export function setMode(mode: string | undefined, el: HTMLElement): void {
  if (mode) el.dataset.mode = mode;
  else delete el.dataset.mode;
}

/** The last theme this browser used, so the next visit paints in it before anything loads. */
export function remembered(
  resolve: (choice: ThemeChoice) => ThemeChoice = (choice) => choice,
): ThemeChoice | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ThemeChoice> | null;
    if (!parsed || typeof parsed.theme !== 'string' || !THEME_SLUG.test(parsed.theme)) return null;
    return resolve({
      theme: parsed.theme,
      ...(typeof parsed.scheme === 'string' && THEME_SLUG.test(parsed.scheme)
        ? { scheme: parsed.scheme }
        : {}),
      ...(typeof parsed.mode === 'string' && THEME_SLUG.test(parsed.mode) ? { mode: parsed.mode } : {}),
    });
  } catch {
    return null;
  }
}

function remember(choice: ThemeChoice): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(choice));
  } catch {
    // Private browsing or storage turned off: the theme still applies, it just isn't remembered.
  }
}
