import { describe, expect, it } from 'vitest';
import {
  LEGACY_SCHEME_MODE_REMAP,
  LEGACY_SCHEME_REMAP,
  LEGACY_THEME_DEFAULTS,
  MOS_THEME_DEFAULTS,
  RETIRED_THEMES,
  THEME_RENAMES,
  dedupeAllowedThemes,
  defaultSchemeForTheme,
  forcedThemeOf,
  isMosCatalogIndex,
  isMosManifest,
  isRetiredTheme,
  normalizeDatabaseArchiveThemes,
  normalizeOrgSettingsThemes,
  normalizeThemeInRecord,
  normalizeUnitPolicyThemes,
  normalizeViewConfigTheme,
  resolveThemeChoice,
  resolveThemeId,
  resolveThemePick,
  themeAllowed,
} from './themes.js';

describe('retired theme resolution', () => {
  it.each([
    ['colorful-minimalist', 'london', 'signal', 'signal'],
    ['kicks', 'brutalist-neo', 'signal-jade', 'signal-jade'],
    ['maximalist-lite', 'maximalist', 'oi-prime', 'oi-prime'],
    ['pixel-art-game', 'retro-game-manual', 'booklet', 'booklet'],
    ['shabby-chic', 'victorian', 'parlour', 'parlour'],
  ])(
    'maps %s to %s with catalog defaults (%s legacy, %s mOS)',
    (retired, replacement, legacyScheme, mosScheme) => {
      expect(RETIRED_THEMES[retired]).toBe(replacement);
      expect(defaultSchemeForTheme(replacement, { mos: false })).toBe(legacyScheme);
      expect(defaultSchemeForTheme(replacement, { mos: true })).toBe(mosScheme);
      expect(isRetiredTheme(retired)).toBe(true);
      expect(isRetiredTheme(replacement)).toBe(false);
      expect(resolveThemeId(retired, { mos: false })).toBe(replacement);
      expect(resolveThemePick({ id: retired, scheme: 'old-scheme' }, { mos: false })).toEqual({
        id: replacement,
        scheme: legacyScheme,
      });
      expect(resolveThemePick({ id: retired, scheme: 'old-scheme' }, { mos: true })).toEqual({
        id: replacement,
        scheme: mosScheme,
      });
      expect(resolveThemePick({ id: replacement }, { mos: false })).toEqual({
        id: replacement,
        scheme: legacyScheme,
      });
      expect(resolveThemePick({ id: replacement }, { mos: true })).toEqual({
        id: replacement,
        scheme: mosScheme,
      });
      expect(forcedThemeOf({ theme: { id: retired, scheme: 'old-scheme' } }, { mos: false })).toEqual({
        id: replacement,
        scheme: legacyScheme,
      });
      expect(forcedThemeOf({ theme: { id: replacement } }, { mos: true })).toEqual({
        id: replacement,
        scheme: mosScheme,
      });
      expect(resolveThemeChoice({ theme: retired, scheme: 'old-scheme', mode: 'dark' })).toEqual({
        theme: replacement,
      });
    },
  );

  it('leaves kept and unknown ids alone when mOS is inactive', () => {
    expect(resolveThemeId('bauhaus', { mos: false })).toBe('bauhaus');
    expect(resolveThemeId('industrial-retrofuturism', { mos: false })).toBe('industrial-retrofuturism');
    expect(resolveThemeId('not-a-theme', { mos: false })).toBe('not-a-theme');
    expect(resolveThemePick({ id: 'bauhaus', scheme: 'midnight' }, { mos: false })).toEqual({
      id: 'bauhaus',
      scheme: 'midnight',
    });
    expect(resolveThemePick({ id: 'not-a-theme', scheme: 'grove' }, { mos: false })).toEqual({
      id: 'not-a-theme',
      scheme: 'grove',
    });
    expect(resolveThemePick({ id: 'bauhaus' }, { mos: false })).toBeNull();
    expect(resolveThemePick({ id: 'Bad!', scheme: 'x' }, { mos: false })).toBeNull();
    expect(
      resolveThemeChoice({ theme: 'bauhaus', scheme: 'midnight', mode: 'dark' }, { mos: false }),
    ).toEqual({
      theme: 'bauhaus',
      scheme: 'midnight',
      mode: 'dark',
    });
  });

  it('deduplicates allowed-theme lists and checks membership through retired and renamed ids', () => {
    expect(
      dedupeAllowedThemes(
        ['kicks', 'bauhaus', 'brutalist-neo', 'shabby-chic', 'victorian', 'colorful-minimalist'],
        { mos: false },
      ),
    ).toEqual(['brutalist-neo', 'bauhaus', 'victorian', 'london']);
    expect(
      dedupeAllowedThemes(
        ['industrial-retrofuturism', 'bauhaus', 'industrial', 'retro-neon-future', 'retro-neo-future'],
        { mos: true },
      ),
    ).toEqual(['industrial', 'bauhaus', 'retro-neon-future']);
    expect(themeAllowed('kicks', ['brutalist-neo'], { mos: false })).toBe(true);
    expect(themeAllowed('brutalist-neo', ['kicks'], { mos: false })).toBe(true);
    expect(themeAllowed('kawaii', ['kicks'], { mos: false })).toBe(false);
    expect(themeAllowed('industrial-retrofuturism', ['industrial'], { mos: true })).toBe(true);
    expect(themeAllowed('retro-neon-future', ['retro-neo-future'], { mos: true })).toBe(true);
    expect(themeAllowed('industrial-retrofuturism', ['industrial'], { mos: false })).toBe(false);
  });

  it('normalizes stored settings objects under both legacy and mOS catalogs', () => {
    expect(
      normalizeThemeInRecord({ theme: { id: 'kicks', scheme: 'riot' }, title: 'Site' }, 'theme', {
        mos: false,
      }),
    ).toEqual({
      theme: { id: 'brutalist-neo', scheme: 'signal-jade' },
      title: 'Site',
    });
    expect(
      normalizeThemeInRecord({ theme: { id: 'kicks', scheme: 'riot' }, title: 'Site' }, 'theme', {
        mos: true,
      }),
    ).toEqual({
      theme: { id: 'brutalist-neo', scheme: 'signal-jade' },
      title: 'Site',
    });
    expect(
      normalizeThemeInRecord({ theme: { id: 'bauhaus', scheme: 'neonmoss' } }, 'theme', { mos: false }),
    ).toEqual({
      theme: { id: 'bauhaus', scheme: 'neonmoss' },
    });
    expect(
      normalizeThemeInRecord({ theme: { id: 'bauhaus', scheme: 'neonmoss' } }, 'theme', { mos: true }),
    ).toEqual({
      theme: { id: 'bauhaus', scheme: 'midnight' },
    });
    expect(
      normalizeViewConfigTheme(
        { form: { title: 'F', theme: { id: 'retro-neo-future', scheme: 'spectrum', mode: 'crt' } } },
        { mos: true },
      ),
    ).toEqual({
      form: {
        title: 'F',
        theme: { id: 'retro-neon-future', scheme: 'phosphor-crt' },
      },
    });
    expect(
      normalizeUnitPolicyThemes(
        {
          defaultTheme: 'shabby-chic',
          allowedThemes: ['shabby-chic', 'victorian', 'industrial-retrofuturism', 'industrial'],
        },
        { mos: true },
      ),
    ).toEqual({
      defaultTheme: 'victorian',
      allowedThemes: ['victorian', 'industrial'],
    });
    expect(
      normalizeOrgSettingsThemes(
        {
          defaultTheme: { theme: 'retro-neo-future', scheme: 'ember', mode: 'crt' },
          allowedThemes: ['retro-neo-future', 'retro-neon-future'],
          unitPolicy: {
            values: {
              defaultTheme: 'industrial-retrofuturism',
              allowedThemes: ['industrial', 'industrial-retrofuturism'],
            },
          },
        },
        { mos: true },
      ),
    ).toEqual({
      defaultTheme: { theme: 'retro-neon-future', scheme: 'phosphor-crt' },
      allowedThemes: ['retro-neon-future'],
      unitPolicy: {
        values: {
          defaultTheme: 'industrial',
          allowedThemes: ['industrial'],
        },
      },
    });
    expect(
      normalizeDatabaseArchiveThemes(
        {
          database: { settings: { theme: { id: 'maximalist-lite', scheme: 'sunbaked' } } },
          tables: [
            {
              views: [{ config: { form: { theme: { id: 'industrial-retrofuturism', scheme: 'red' } } } }],
            },
          ],
        },
        { mos: true },
      ),
    ).toEqual({
      database: { settings: { theme: { id: 'maximalist', scheme: 'oi-prime' } } },
      tables: [{ views: [{ config: { form: { theme: { id: 'industrial', scheme: 'red' } } } }] }],
    });
  });
});

describe('mOS theme renames, scheme remap, mode-only choices, and catalog detection', () => {
  it('covers all 47 kept themes, 247 scheme aliases, and 220 scheme-mode entries', () => {
    expect(Object.keys(LEGACY_THEME_DEFAULTS)).toHaveLength(47);
    expect(Object.keys(MOS_THEME_DEFAULTS)).toHaveLength(47);
    expect(THEME_RENAMES).toEqual({
      'industrial-retrofuturism': 'industrial',
      'retro-neo-future': 'retro-neon-future',
    });
    const totalSchemes = Object.values(LEGACY_SCHEME_REMAP).reduce(
      (sum, entry) => sum + Object.keys(entry).length,
      0,
    );
    const totalModes = Object.values(LEGACY_SCHEME_MODE_REMAP).reduce(
      (sum, entry) => sum + Object.keys(entry).length,
      0,
    );
    expect(totalSchemes).toBe(247);
    expect(totalModes).toBe(220);

    for (const [theme, schemes] of Object.entries(LEGACY_SCHEME_REMAP)) {
      for (const [legacyScheme, scheme] of Object.entries(schemes)) {
        expect(resolveThemePick({ id: theme, scheme: legacyScheme }, { mos: true })).toEqual({
          id: theme,
          scheme,
        });
        expect(resolveThemePick({ id: theme, scheme }, { mos: true })).toEqual({ id: theme, scheme });
      }
    }
  });

  it('handles valid-in-both schemes, already-new mOS palettes, mode-only choices, and crt', () => {
    // Valid in both old and new catalogs
    expect(resolveThemeChoice({ theme: 'nature', scheme: 'grove' }, { mos: true })).toEqual({
      theme: 'nature',
      scheme: 'grove',
    });
    expect(resolveThemeChoice({ theme: 'destiny', scheme: 'destiny' }, { mos: true })).toEqual({
      theme: 'destiny',
      scheme: 'destiny',
    });
    // Already-new mOS palettes (including ones not present in scheme-map.tsv) stay intact (idempotent)
    expect(resolveThemeChoice({ theme: 'system-7', scheme: 'spectrum-light' }, { mos: true })).toEqual({
      theme: 'system-7',
      scheme: 'spectrum-light',
    });
    expect(resolveThemePick({ id: 'bauhaus', scheme: 'midnight' }, { mos: true })).toEqual({
      id: 'bauhaus',
      scheme: 'midnight',
    });
    // Mode-only choices
    expect(resolveThemeChoice({ theme: 'bubble', mode: 'dark' }, { mos: true })).toEqual({
      theme: 'bubble',
      scheme: 'bubble-dark',
    });
    expect(resolveThemeChoice({ theme: 'retro-neo-future', mode: 'crt' }, { mos: true })).toEqual({
      theme: 'retro-neon-future',
      scheme: 'phosphor-crt',
    });
    expect(resolveThemeChoice({ theme: 'retro-neo-future', mode: 'dark' }, { mos: true })).toEqual({
      theme: 'retro-neon-future',
      scheme: 'phosphor-crt',
    });
    expect(resolveThemeChoice({ theme: 'bauhaus', mode: 'dark' }, { mos: true })).toEqual({
      theme: 'bauhaus',
    });
    // Mode-only picks in resolveThemePick
    expect(resolveThemePick({ id: 'bubble', mode: 'dark' }, { mos: true })).toEqual({
      id: 'bubble',
      scheme: 'bubble-dark',
    });
    expect(resolveThemePick({ id: 'retro-neo-future', mode: 'crt' }, { mos: true })).toEqual({
      id: 'retro-neon-future',
      scheme: 'phosphor-crt',
    });
  });

  it('detects mOS-based catalog index and manifests without false positives on legacy or mocks', () => {
    expect(isMosCatalogIndex({})).toBe(false);
    expect(isMosCatalogIndex({ themes: [{ id: 'nature' }, { id: 'industrial-retrofuturism' }] })).toBe(false);
    expect(isMosCatalogIndex({ mos: true, themes: [] })).toBe(true);
    expect(isMosCatalogIndex({ system: 'mos', themes: [] })).toBe(true);
    expect(isMosCatalogIndex({ themes: [{ id: 'industrial' }] })).toBe(false);
    expect(isMosCatalogIndex({ themes: [{ id: 'retro-neon-future' }] })).toBe(false);
    expect(isMosCatalogIndex({ mos: false, system: 'mos', themes: [{ id: 'industrial' }] })).toBe(false);

    expect(isMosManifest({ id: 'bauhaus', schemes: [{ id: 'midnight' }] })).toBe(false);
    expect(isMosManifest({ id: 'bauhaus', mos: true, schemes: [] })).toBe(true);
    expect(isMosManifest({ id: 'bauhaus', system: 'mos', schemes: [] })).toBe(true);
    expect(isMosManifest({ id: 'retro-neon-future', schemes: [] })).toBe(true);
    expect(
      isMosManifest({ id: 'art-deco', schemes: [{ id: 'art-deco-lacquer', palette: 'art-deco-lacquer' }] }),
    ).toBe(true);
  });
});
