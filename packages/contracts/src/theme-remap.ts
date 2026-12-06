import { isRetiredTheme, resolveThemeChoice, resolveThemeId } from './retired-themes.js';
import {
  LEGACY_SCHEME_MODE_REMAP,
  LEGACY_SCHEME_REMAP,
  LEGACY_THEME_DEFAULTS,
  MOS_THEME_DEFAULTS,
} from './theme-remap.generated.js';

function own<T>(entries: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return entries && Object.hasOwn(entries, key) ? entries[key] : undefined;
}

/** Returns the scheme migration 0156 pins for a theme-only choice when its default palette changed. */
export function legacyDefaultSchemePin(theme: string): string | undefined {
  const legacyDefault = own(LEGACY_THEME_DEFAULTS, theme);
  if (legacyDefault === undefined) return undefined;
  const scheme = own(own(LEGACY_SCHEME_REMAP, theme), legacyDefault) ?? legacyDefault;
  return scheme === own(MOS_THEME_DEFAULTS, theme)?.default ? undefined : scheme;
}

export function resolveLegacyTuple(themeId: string, scheme?: string, mode?: string) {
  const theme = resolveThemeId(themeId);
  const legacyDefault = own(LEGACY_THEME_DEFAULTS, theme);
  const mapped =
    (mode && legacyDefault
      ? own(own(LEGACY_SCHEME_MODE_REMAP, theme), `${scheme ?? legacyDefault}|${mode}`)
      : undefined) ??
    (scheme ? own(own(LEGACY_SCHEME_REMAP, theme), scheme) : undefined) ??
    scheme;
  return {
    theme,
    scheme: mapped,
    remapped: theme !== themeId || mapped !== scheme || (legacyDefault !== undefined && mode !== undefined),
  };
}

/** Resolves a stored preference against the mOS palette catalog. */
export function resolveMosThemeChoice<T extends { theme: string; scheme?: string; mode?: string }>(
  choice: T,
): T {
  if (isRetiredTheme(choice.theme)) return resolveThemeChoice(choice);
  const resolved = resolveLegacyTuple(choice.theme, choice.scheme, choice.mode);
  if (!resolved.remapped) return choice;
  const next = { ...choice, theme: resolved.theme };
  if (resolved.scheme === undefined) delete next.scheme;
  else next.scheme = resolved.scheme;
  delete next.mode;
  return next;
}
