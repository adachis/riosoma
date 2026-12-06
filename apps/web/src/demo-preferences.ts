import { Preferences, resolveThemeChoice } from '@riosoma/contracts';

/** Validation loads only for a visitor with stored choices, keeping ordinary startup small. */
export function parseDemoPreferences(value: unknown): Preferences {
  const parsed = Preferences.parse(value);
  return parsed.theme ? resolveThemeChoice(parsed as Preferences & { theme: string }) : parsed;
}
