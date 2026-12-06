import { THEME_RENAMES } from './theme-renames.generated.js';

/**
 * Retired-theme resolution without zod, so the web startup shell can import it without pulling
 * schema construction into the first load.  `themes.ts` and the package index re-export everything
 * here; startup-path code imports this module directly through `@riosoma/contracts/retired-themes`.
 */

/**
 * Retired theme ids paired with the replacement theme each moved to.
 * Replaced themes drop their color scheme and mode because scheme ids differ across themes.
 * Keep in sync with the inline copy in apps/web/public/boot.js.
 */
export const RETIRED_THEMES: Readonly<Record<string, string>> = {
  'colorful-minimalist': 'london',
  kicks: 'brutalist-neo',
  'maximalist-lite': 'maximalist',
  'pixel-art-game': 'retro-game-manual',
  'shabby-chic': 'victorian',
};

/** Default color scheme id for each replacement theme when a stored choice had its scheme dropped. */
export const RETIRED_THEME_DEFAULT_SCHEMES: Readonly<Record<string, string>> = {
  london: 'signal',
  'brutalist-neo': 'signal-jade',
  maximalist: 'oi-prime',
  'retro-game-manual': 'booklet',
  victorian: 'parlour',
};

export { THEME_RENAMES };

/** Resolves retired IDs and the two mOS renames without loading palette data. */
export function resolveThemeId(themeId: string, { mos = true }: { mos?: boolean } = {}): string {
  if (isRetiredTheme(themeId)) return RETIRED_THEMES[themeId]!;
  return mos && Object.hasOwn(THEME_RENAMES, themeId) ? THEME_RENAMES[themeId]! : themeId;
}

/** Whether a theme id is one of the retired themes. */
export function isRetiredTheme(themeId: string): boolean {
  return Object.hasOwn(RETIRED_THEMES, themeId);
}

/** Normalizes a `{ theme, scheme?, mode? }` preference or org default object when it names a retired theme. */
export function resolveThemeChoice<T extends { theme: string; scheme?: string; mode?: string }>(
  choice: T,
  options?: { mos?: boolean },
): T {
  const theme = resolveThemeId(choice.theme, options);
  if (theme === choice.theme) return choice;
  const next = { ...choice, theme };
  if (isRetiredTheme(choice.theme)) {
    delete next.scheme;
    delete next.mode;
  }
  return next;
}

/** Maps retired ids in an allowed-theme list to their replacements without introducing duplicates. */
export function dedupeAllowedThemes(allowed: readonly string[], options?: { mos?: boolean }): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of allowed) {
    const resolved = resolveThemeId(id, options);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}
