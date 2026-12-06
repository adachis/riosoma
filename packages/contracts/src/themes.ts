import { z } from 'zod';
import {
  dedupeAllowedThemes as dedupeThemeIds,
  RETIRED_THEMES,
  isRetiredTheme,
  resolveThemeId as resolveId,
  THEME_RENAMES,
} from './retired-themes.js';
import { legacyDefaultSchemePin, resolveLegacyTuple, resolveMosThemeChoice } from './theme-remap.js';
import { LEGACY_THEME_DEFAULTS, MOS_THEME_DEFAULTS } from './theme-remap.generated.js';

export {
  RETIRED_THEMES,
  RETIRED_THEME_DEFAULT_SCHEMES,
  THEME_RENAMES,
  isRetiredTheme,
} from './retired-themes.js';
export {
  LEGACY_SCHEME_MODE_REMAP,
  LEGACY_SCHEME_REMAP,
  LEGACY_THEME_DEFAULTS,
  MOS_THEME_DEFAULTS,
} from './theme-remap.generated.js';

/**
 * A theme picked for something other than one person: a database that forces its theme, or a
 * public form, view link, or booking page that picks its own.  Themes are chosen per person, with
 * an organization default.  Admins can limit the list people choose from, and a database's owner
 * can force one theme and color scheme on everyone who opens it.  A public page's own theme wins
 * over its database's.
 *
 * Wherever a theme applies, it has to be on the list allowed there.  One that isn't falls back:
 * inside the app to the person's own theme, and on a public page to the organization's default.
 * The stored choice stays as it was, so it comes back if the list grows again.
 *
 * A database keeps its theme in its settings as `theme`, set with `database.update`, which only
 * its owner may change.  Archives, copies, and templates carry it along.  A form keeps its own in
 * its view's `form.theme`, a view link in its settings, and a booking page in its settings.
 */
export const ThemeSlug = z.string().regex(/^[a-z0-9-]{1,64}$/);

export const ThemePick = z.object({ id: ThemeSlug, scheme: ThemeSlug });
export type ThemePick = z.infer<typeof ThemePick>;

export interface ThemeResolutionOptions {
  /** Override whether mOS renames and scheme remapping apply.  Defaults to true. */
  mos?: boolean;
  /** Preserve a scheme-less pick's pre-0156 palette during replay. */
  pinLegacyDefault?: boolean;
}

const RETIRED_REPLACEMENTS = new Set(Object.values(RETIRED_THEMES));

const StoredThemePick = z.object({
  id: ThemeSlug,
  scheme: ThemeSlug.optional(),
  mode: ThemeSlug.optional(),
});

/**
 * Whether a parsed `themes/index.json` payload marks itself as mOS-based via an explicit
 * marker (`mos: true` or `system: 'mos'`).
 */
export function isMosCatalogIndex(index: unknown): boolean {
  if (!index || typeof index !== 'object' || Array.isArray(index)) return false;
  const obj = index as { mos?: unknown; system?: unknown };
  if (obj.mos === false) return false;
  return obj.mos === true || obj.system === 'mos';
}

/** Whether a parsed `theme.json` manifest marks itself as mOS-based. */
export function isMosManifest(manifest: unknown): boolean {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return false;
  const obj = manifest as { id?: unknown; mos?: unknown; system?: unknown; schemes?: unknown };
  if (obj.mos === false) return false;
  if (obj.mos === true || obj.system === 'mos') return true;
  if (obj.id === 'industrial' || obj.id === 'retro-neon-future') return true;
  if (Array.isArray(obj.schemes)) {
    return obj.schemes.some(
      (scheme) =>
        scheme && typeof scheme === 'object' && typeof (scheme as { palette?: unknown }).palette === 'string',
    );
  }
  return false;
}

function mosEnabled(options?: ThemeResolutionOptions): boolean {
  return options?.mos ?? true;
}

/** Maps a retired or renamed theme id to its current id. */
export function resolveThemeId(themeId: string, options?: ThemeResolutionOptions): string {
  return resolveId(themeId, { mos: mosEnabled(options) });
}

/** Whether a theme id is one of the mOS-renamed legacy themes. */
export function isRenamedTheme(themeId: string): boolean {
  return Object.hasOwn(THEME_RENAMES, themeId);
}

/** Default color scheme id for a known theme from the generated catalog data. */
export function defaultSchemeForTheme(themeId: string, options?: ThemeResolutionOptions): string | undefined {
  const mos = mosEnabled(options);
  const resolved = resolveThemeId(themeId, { mos });
  if (mos) {
    return Object.hasOwn(MOS_THEME_DEFAULTS, resolved) ? MOS_THEME_DEFAULTS[resolved]!.default : undefined;
  }
  const key = resolveId(resolved);
  return Object.hasOwn(LEGACY_THEME_DEFAULTS, key) ? LEGACY_THEME_DEFAULTS[key] : undefined;
}

/**
 * Normalizes a stored `{ id, scheme?, mode? }` pick.  Retired themes move to their replacement with
 * its default scheme; when mOS is active, renamed themes and legacy `(theme, scheme, mode)` tuples
 * resolve to their mOS palette.  Replay can also pin a changed legacy default palette.
 * Returns null if the input is invalid or no scheme resolves.
 */
export function resolveThemePick(value: unknown, options?: ThemeResolutionOptions): ThemePick | null {
  const parsed = StoredThemePick.safeParse(value);
  if (!parsed.success) return null;
  const mos = mosEnabled(options);
  const { id, scheme, mode } = parsed.data;
  if (isRetiredTheme(id)) {
    const replacement = RETIRED_THEMES[id]!;
    const fallback = defaultSchemeForTheme(replacement, { mos });
    return fallback ? { id: replacement, scheme: fallback } : null;
  }
  const resolved = mos
    ? resolveLegacyTuple(id, scheme, mode)
    : { theme: id, ...(scheme ? { scheme } : {}), remapped: false };
  if (resolved.scheme) return { id: resolved.theme, scheme: resolved.scheme };
  if (RETIRED_REPLACEMENTS.has(resolved.theme) || (mos && isRenamedTheme(id))) {
    const fallback = defaultSchemeForTheme(resolved.theme, { mos });
    return fallback ? { id: resolved.theme, scheme: fallback } : null;
  }
  if (mos && options?.pinLegacyDefault) {
    const pin = legacyDefaultSchemePin(resolved.theme);
    if (pin) return { id: resolved.theme, scheme: pin };
  }
  return null;
}

/** Normalizes a stored settings record's `theme` field (or nested `form.theme` / custom key) in place for parsing. */
export function normalizeThemeInRecord(
  record: unknown,
  key = 'theme',
  options?: ThemeResolutionOptions,
): Record<string, unknown> | unknown {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return record;
  const obj = record as Record<string, unknown>;
  if (!Object.hasOwn(obj, key) || obj[key] === undefined || obj[key] === null) return obj;
  const resolved = resolveThemePick(obj[key], options);
  return resolved ? { ...obj, [key]: resolved } : obj;
}

/** Normalizes a stored view config record's nested `form.theme` for parsing. */
export function normalizeViewConfigTheme(config: unknown, options?: ThemeResolutionOptions): unknown {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return config;
  const obj = config as Record<string, unknown>;
  if (!obj.form || typeof obj.form !== 'object' || Array.isArray(obj.form)) return config;
  const form = normalizeThemeInRecord(obj.form, 'theme', options);
  return form === obj.form ? config : { ...obj, form };
}

/** Normalizes `defaultTheme` and `allowedThemes` in a unit policy object. */
export function normalizeUnitPolicyThemes(policy: unknown, options?: ThemeResolutionOptions): unknown {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return policy;
  const obj = policy as Record<string, unknown>;
  let next: Record<string, unknown> | null = null;
  if (typeof obj.defaultTheme === 'string') {
    const resolved = resolveThemeId(obj.defaultTheme, options);
    if (resolved !== obj.defaultTheme) {
      next = { ...obj, defaultTheme: resolved };
    }
  }
  if (Array.isArray(obj.allowedThemes) && obj.allowedThemes.every((item) => typeof item === 'string')) {
    const allowed: string[] = obj.allowedThemes;
    const deduped = dedupeAllowedThemes(allowed, options);
    if (deduped.length !== allowed.length || deduped.some((id, index) => id !== allowed[index])) {
      next ??= { ...obj };
      next.allowedThemes = deduped;
    }
  }
  return next ?? policy;
}

/** Normalizes organization settings (`defaultTheme`, `allowedThemes`, and embedded `unitPolicy.values`). */
export function normalizeOrgSettingsThemes(settings: unknown, options?: ThemeResolutionOptions): unknown {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return settings;
  const obj = settings as Record<string, unknown>;
  let next: Record<string, unknown> | null = null;
  if (
    obj.defaultTheme &&
    typeof obj.defaultTheme === 'object' &&
    !Array.isArray(obj.defaultTheme) &&
    typeof (obj.defaultTheme as { theme?: unknown }).theme === 'string'
  ) {
    const current = obj.defaultTheme as { theme: string; scheme?: string; mode?: string };
    const resolved = resolveThemeChoice(current, options);
    if (resolved !== current) {
      next = { ...obj, defaultTheme: resolved };
    }
  }
  if (Array.isArray(obj.allowedThemes) && obj.allowedThemes.every((item) => typeof item === 'string')) {
    const allowed: string[] = obj.allowedThemes;
    const deduped = dedupeAllowedThemes(allowed, options);
    if (deduped.length !== allowed.length || deduped.some((id, index) => id !== allowed[index])) {
      next ??= { ...obj };
      next.allowedThemes = deduped;
    }
  }
  if (obj.unitPolicy && typeof obj.unitPolicy === 'object' && !Array.isArray(obj.unitPolicy)) {
    const unitPolicy = obj.unitPolicy as Record<string, unknown>;
    const values = normalizeUnitPolicyThemes(unitPolicy.values, options);
    if (values !== unitPolicy.values) {
      next ??= { ...obj };
      next.unitPolicy = { ...unitPolicy, values };
    }
  }
  return next ?? settings;
}

/** Normalizes retired, renamed, or legacy themes in a raw `DatabaseArchive` payload before parsing/restore. */
export function normalizeDatabaseArchiveThemes(raw: unknown, options?: ThemeResolutionOptions): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  let next: Record<string, unknown> | null = null;
  if (obj.database && typeof obj.database === 'object' && !Array.isArray(obj.database)) {
    const database = obj.database as Record<string, unknown>;
    const settings = normalizeThemeInRecord(database.settings, 'theme', options);
    if (settings !== database.settings) {
      next = { ...obj, database: { ...database, settings } };
    }
  }
  if (Array.isArray(obj.tables)) {
    let tablesChanged = false;
    const tables = obj.tables.map((table) => {
      if (!table || typeof table !== 'object' || Array.isArray(table)) return table;
      const t = table as Record<string, unknown>;
      if (!Array.isArray(t.views)) return table;
      let viewsChanged = false;
      const views = t.views.map((view) => {
        if (!view || typeof view !== 'object' || Array.isArray(view)) return view;
        const v = view as Record<string, unknown>;
        const config = normalizeViewConfigTheme(v.config, options);
        if (config === v.config) return view;
        viewsChanged = true;
        return { ...v, config };
      });
      if (!viewsChanged) return table;
      tablesChanged = true;
      return { ...t, views };
    });
    if (tablesChanged) {
      next ??= { ...obj };
      next.tables = tables;
    }
  }
  return next ?? raw;
}

/** Normalizes a `{ theme, scheme?, mode? }` preference or org default object. */
export function resolveThemeChoice<T extends { theme: string; scheme?: string; mode?: string }>(
  choice: T,
  options?: ThemeResolutionOptions,
): T {
  if (mosEnabled(options)) return resolveMosThemeChoice(choice);
  if (!isRetiredTheme(choice.theme)) return choice;
  const next = { ...choice, theme: RETIRED_THEMES[choice.theme]! };
  delete next.scheme;
  delete next.mode;
  return next;
}

/** Maps retired or renamed ids in an allowed-theme list to their current ids without introducing duplicates. */
export function dedupeAllowedThemes(allowed: readonly string[], options?: ThemeResolutionOptions): string[] {
  return dedupeThemeIds(allowed, { mos: mosEnabled(options) });
}

/** Whether two picks are the same theme and scheme.  No pick at all equals only no pick. */
export function sameTheme(a: ThemePick | null | undefined, b: ThemePick | null | undefined): boolean {
  return (a ?? null) === (b ?? null) || (!!a && !!b && a.id === b.id && a.scheme === b.scheme);
}

/** Whether a theme is on a list of allowed themes.  No list allows every theme. */
export function themeAllowed(
  themeId: string,
  allowed: readonly string[] | null | undefined,
  options?: ThemeResolutionOptions,
): boolean {
  if (!allowed?.length) return true;
  const target = resolveThemeId(themeId, options);
  return allowed.some((entry) => resolveThemeId(entry, options) === target);
}

/** A database's forced theme, read from its stored settings, or null when it has none. */
export function forcedThemeOf(settings: unknown, options?: ThemeResolutionOptions): ThemePick | null {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return null;
  return resolveThemePick((settings as { theme?: unknown }).theme, options);
}
