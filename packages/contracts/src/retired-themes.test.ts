import { describe, expect, it } from 'vitest';
import {
  RETIRED_THEMES,
  RETIRED_THEME_DEFAULT_SCHEMES,
  dedupeAllowedThemes,
  isRetiredTheme,
  resolveThemeChoice,
  resolveThemeId,
} from './retired-themes.js';
import * as themes from './themes.js';
import * as index from './index.js';

describe('retired-themes module', () => {
  it('shares its retirement data with themes and the package index', () => {
    expect(themes.RETIRED_THEMES).toBe(RETIRED_THEMES);
    expect(themes.RETIRED_THEME_DEFAULT_SCHEMES).toBe(RETIRED_THEME_DEFAULT_SCHEMES);
    expect(themes.isRetiredTheme).toBe(isRetiredTheme);
    expect(index.RETIRED_THEMES).toBe(RETIRED_THEMES);
  });

  it('resolves retired ids and leaves every other id alone', () => {
    for (const [retired, replacement] of Object.entries(RETIRED_THEMES)) {
      expect(resolveThemeId(retired)).toBe(replacement);
      expect(isRetiredTheme(retired)).toBe(true);
      expect(isRetiredTheme(replacement)).toBe(false);
      expect(RETIRED_THEME_DEFAULT_SCHEMES[replacement]).toBeDefined();
    }
    expect(resolveThemeId('bauhaus')).toBe('bauhaus');
    expect(resolveThemeId('not-a-theme')).toBe('not-a-theme');
    // Inherited object keys are not retired themes.
    expect(resolveThemeId('toString')).toBe('toString');
    expect(resolveThemeId('__proto__')).toBe('__proto__');
    expect(isRetiredTheme('constructor')).toBe(false);
  });

  it('drops scheme and mode only for retired choices and keeps the same object otherwise', () => {
    const kept = { theme: 'bauhaus', scheme: 'midnight', mode: 'dark' } as const;
    expect(resolveThemeChoice(kept)).toBe(kept);
    expect(resolveThemeChoice({ theme: 'kicks', scheme: 'riot', mode: 'dark' })).toEqual({
      theme: 'brutalist-neo',
    });
    expect(resolveThemeChoice({ theme: 'shabby-chic' })).toEqual({ theme: 'victorian' });
    expect(resolveThemeChoice({ theme: 'retro-neo-future', scheme: 'spectrum', mode: 'crt' })).toEqual({
      theme: 'retro-neon-future',
      scheme: 'spectrum',
      mode: 'crt',
    });
    expect(
      resolveThemeChoice({ theme: 'retro-neo-future', scheme: 'spectrum', mode: 'crt' }, { mos: false }),
    ).toEqual({
      theme: 'retro-neo-future',
      scheme: 'spectrum',
      mode: 'crt',
    });
  });

  it('deduplicates allowed lists in first-seen order', () => {
    expect(dedupeAllowedThemes(['kicks', 'kicks', 'brutalist-neo', 'bauhaus'])).toEqual([
      'brutalist-neo',
      'bauhaus',
    ]);
    expect(dedupeAllowedThemes([])).toEqual([]);
    expect(dedupeAllowedThemes(['bauhaus', 'kicks', 'brutalist-neo'])).toEqual(['bauhaus', 'brutalist-neo']);
  });
});
