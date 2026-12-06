import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { PDFDocument } from 'pdf-lib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RETIRED_THEMES,
  defaultSchemeForTheme,
  resolveThemeChoice,
  resolveThemePick,
} from '@riosoma/contracts';
import type { Queryable } from '../auth/database.js';
import { settingsOf } from '../bookings/pages.js';
import { decompress } from '../data/archives/store.js';
import { shareSettings } from '../data/shared-views.js';
import { inheritPolicy } from '../org-units/policy.js';
import { renderReportPdf } from '../reports/pdf.js';
import { siteView } from '../sites/store.js';
import { publicTheme } from './choices.js';

const THEMES_DIR = resolve(import.meta.dirname, '../../../../themes');

afterEach(() => vi.unstubAllGlobals());

function fakeQuery(settings: Record<string, unknown>): Queryable {
  return {
    query: async () => ({ rows: [{ settings }], command: 'SELECT', rowCount: 1, oid: 0, fields: [] }),
  } as unknown as Queryable;
}

describe('retired theme read paths in server', () => {
  it.each(Object.entries(RETIRED_THEMES))(
    'publicTheme resolves retired own pick %s to %s with its catalog default scheme',
    async (retired, replacement) => {
      const picked = await publicTheme(
        fakeQuery({}),
        '"app"',
        { orgId: 'o1', sharerId: null, hasUnits: false },
        { id: retired, scheme: 'old-scheme' },
        {},
        { themesDir: THEMES_DIR },
      );
      expect(picked).toEqual({
        id: replacement,
        scheme: defaultSchemeForTheme(replacement),
      });
    },
  );

  it('publicTheme resolves retired database forced theme and retired policy defaults', async () => {
    const db = fakeQuery({
      defaultTheme: { theme: 'pixel-art-game', scheme: 'parchment', mode: 'dark' },
      allowedThemes: ['pixel-art-game', 'london'],
    });
    expect(
      await publicTheme(
        db,
        '"app"',
        { orgId: 'o1', sharerId: null, hasUnits: false },
        null,
        { theme: { id: 'colorful-minimalist', scheme: 'spectrum' } },
        { themesDir: THEMES_DIR },
      ),
    ).toEqual({ id: 'london', scheme: defaultSchemeForTheme('london') });

    expect(
      await publicTheme(
        db,
        '"app"',
        { orgId: 'o1', sharerId: null, hasUnits: false },
        null,
        { theme: { id: 'bauhaus', scheme: 'midnight' } },
        { themesDir: THEMES_DIR },
      ),
    ).toEqual({ id: 'retro-game-manual', scheme: defaultSchemeForTheme('retro-game-manual') });
  });

  it('normalizes shared view, booking page, site, unit policy, report PDF, and compressed archive themes', async () => {
    expect(
      shareSettings({ theme: { id: 'kicks', scheme: 'riot' }, fieldIds: ['fld00000000000001'] }),
    ).toMatchObject({
      theme: { id: 'brutalist-neo', scheme: defaultSchemeForTheme('brutalist-neo') },
      fieldIds: ['fld00000000000001'],
    });
    expect(shareSettings({ theme: { id: 'brutalist-neo' } })).toMatchObject({
      theme: { id: 'brutalist-neo', scheme: defaultSchemeForTheme('brutalist-neo') },
    });

    const booking = settingsOf({
      title: 'Consultation',
      timeFieldId: 'fld00000000000001',
      lengthMinutes: 30,
      timeZone: 'UTC',
      hours: Array.from({ length: 7 }, () => []),
      nameFieldId: 'fld00000000000002',
      emailFieldId: 'fld00000000000003',
      theme: { id: 'shabby-chic', scheme: 'heirloom' },
    });
    expect(booking?.theme).toEqual({ id: 'victorian', scheme: defaultSchemeForTheme('victorian') });

    const site = siteView({
      slug: 'my-site',
      org_id: 'org1',
      database_id: 'db1',
      interface_id: 'if1',
      publisher_id: null,
      domain_id: null,
      settings: {
        slug: 'my-site',
        title: 'Site',
        pages: [{ pageId: 'page01', slug: 'home', title: 'Home' }],
        theme: { id: 'maximalist-lite', scheme: 'sunbaked' },
      },
      pages: [],
      published: true,
      updated_at: new Date(),
    });
    expect(site.settings.theme).toEqual({ id: 'maximalist', scheme: defaultSchemeForTheme('maximalist') });

    const inherited = inheritPolicy(
      {
        auditRetentionDays: 365,
        passwordMinLength: 10,
        requireMfa: false,
        requireSso: false,
        sessionMaxDays: 30,
        sessionIdleDays: 7,
        publicLinks: true,
        guestInvitations: true,
        externalSharing: true,
        syncOut: true,
        newPeopleSharing: true,
        newPeopleAdministratorsOnly: false,
        newPeopleRole: 'guest',
        allowedEmailDomains: null,
        calendarFeeds: true,
        reportOutsideRecipients: true,
        automationSms: false,
        feedbackPublishing: false,
        aiEnabled: false,
        aiFields: false,
        aiDiagnose: false,
        automationAi: false,
        aiRoutines: false,
        defaultTheme: 'kicks',
        allowedThemes: ['kicks', 'brutalist-neo', 'london'],
        guestLevel: 'advanced',
        defaultLevel: 'standard',
        defaultLocale: null,
      },
      [
        {
          id: 'u1',
          name: 'Engineering',
          parentId: null,
          policy: { defaultTheme: 'colorful-minimalist', allowedThemes: ['colorful-minimalist', 'london'] },
          levels: { defaultTheme: 'u1', allowedThemes: 'u1' },
        },
      ],
      ['defaultTheme', 'allowedThemes'],
      'Acme',
    );
    expect(inherited.values.allowedThemes).toEqual(['london']);
    expect(inherited.values.defaultTheme).toBe('london');

    const samplePdf = Buffer.from(await (await PDFDocument.create()).save());
    let renderedHtml = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = init?.body as FormData;
        renderedHtml = await (body.get('files') as File).text();
        return new Response(samplePdf, { headers: { 'content-type': 'application/pdf' } });
      }),
    );
    const pdf = await renderReportPdf(
      {
        title: 'Sales',
        subtitle: '',
        locale: 'en-US',
        count: 0,
        columns: [{ text: 'Name' }],
        rows: [],
        charts: [],
        landscape: false,
        notes: [],
      },
      { pdfRendererUrl: 'http://pdf.local', themesDir: THEMES_DIR },
      10_000_000,
      { id: 'kicks', scheme: 'riot' },
    );
    expect(pdf.bytes).not.toBeNull();
    expect(renderedHtml).toContain(
      `data-theme="brutalist-neo" data-scheme="${defaultSchemeForTheme('brutalist-neo')}"`,
    );
    expect(renderedHtml).not.toContain('reports.pdf.themeAssetsUnavailable');

    const packed = gzipSync(
      Buffer.from(
        JSON.stringify({
          format: 'riosoma.database',
          version: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
          changeSeq: 0,
          records: 'none',
          database: {
            id: 'db00000000000001',
            name: 'Archive',
            description: '',
            icon: 'table',
            color: 'gray',
            settings: { theme: { id: 'pixel-art-game', scheme: 'parchment' } },
          },
          tables: [
            {
              id: 'tbl00000000000001',
              name: 'Main',
              description: '',
              position: 1,
              primaryFieldId: 'fld00000000000001',
              fields: [
                {
                  id: 'fld00000000000001',
                  name: 'Name',
                  description: '',
                  type: 'text',
                  position: 1,
                  source: null,
                  options: {},
                },
              ],
              views: [
                {
                  id: 'viw00000000000001',
                  name: 'Form',
                  type: 'form',
                  position: 1,
                  config: {
                    form: {
                      title: 'Form',
                      description: '',
                      questions: [],
                      submitLabel: 'Submit',
                      thankYou: 'Thanks',
                      allowAnother: true,
                      theme: { id: 'colorful-minimalist', scheme: 'spectrum' },
                    },
                  },
                  positions: [],
                },
              ],
              records: [],
              permissions: { fields: [], records: [] },
              comments: [],
            },
          ],
          dashboards: [],
          automations: [],
          interfaces: [],
          attachments: [],
        }),
      ),
    );
    const unpacked = await decompress(packed);
    expect(unpacked.database.settings.theme).toEqual({
      id: 'retro-game-manual',
      scheme: defaultSchemeForTheme('retro-game-manual'),
    });
    expect(unpacked.tables[0]!.views[0]!.config.form.theme).toEqual({
      id: 'london',
      scheme: defaultSchemeForTheme('london'),
    });
  });

  it('resolves renamed themes, crt, mode-only defaults, and legacy schemes when catalog is mOS-based', async () => {
    const dbWithDefault = fakeQuery({
      defaultTheme: { theme: 'retro-neo-future', scheme: 'platinum-amber', mode: 'crt' },
      allowedThemes: ['retro-neo-future', 'industrial-retrofuturism'],
    });
    expect(
      await publicTheme(
        dbWithDefault,
        '"app"',
        { orgId: 'o1', sharerId: null, hasUnits: false },
        { id: 'industrial-retrofuturism', scheme: 'cobalt' },
        {},
        { themesDir: THEMES_DIR },
      ),
    ).toEqual({ id: 'industrial', scheme: 'cobalt' });

    expect(
      await publicTheme(
        dbWithDefault,
        '"app"',
        { orgId: 'o1', sharerId: null, hasUnits: false },
        { id: 'bauhaus', scheme: 'midnight' },
        {},
        { themesDir: THEMES_DIR },
      ),
    ).toEqual({ id: 'retro-neon-future', scheme: 'phosphor-crt' });

    const dbModeOnly = fakeQuery({
      defaultTheme: { theme: 'retro-neo-future', mode: 'dark' },
      allowedThemes: ['retro-neon-future'],
    });
    expect(
      await publicTheme(
        dbModeOnly,
        '"app"',
        { orgId: 'o1', sharerId: null, hasUnits: false },
        null,
        {},
        { themesDir: THEMES_DIR },
      ),
    ).toEqual({ id: 'retro-neon-future', scheme: 'phosphor-crt' });

    const samplePdf = Buffer.from(await (await PDFDocument.create()).save());
    let renderedHtml = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = init?.body as FormData;
        renderedHtml = await (body.get('files') as File).text();
        return new Response(samplePdf, { headers: { 'content-type': 'application/pdf' } });
      }),
    );
    await renderReportPdf(
      {
        title: 'Sales',
        subtitle: '',
        locale: 'en-US',
        count: 0,
        columns: [{ text: 'Name' }],
        rows: [],
        charts: [],
        landscape: false,
        notes: [],
      },
      { pdfRendererUrl: 'http://pdf.local', themesDir: THEMES_DIR },
      10_000_000,
      { id: 'industrial-retrofuturism', scheme: 'red' },
    );
    expect(renderedHtml).toContain('data-theme="industrial" data-scheme="red"');

    expect(
      siteView({
        slug: 'legacy-default-site',
        org_id: 'org1',
        database_id: 'db1',
        interface_id: 'if1',
        publisher_id: null,
        domain_id: null,
        settings: {
          slug: 'legacy-default-site',
          title: 'Site',
          pages: [{ pageId: 'page01', slug: 'home', title: 'Home' }],
        },
        pages: [],
        published: true,
        updated_at: new Date(),
      }).settings.theme,
    ).toEqual({ id: 'palette', scheme: 'spectrum-light' });
  });

  it('resolves every reviewed mapping to the scheme ID served by the catalog', () => {
    const tsvPath = resolve(import.meta.dirname, '../../../../tools/mos-scheme-map.tsv');
    const lines = readFileSync(tsvPath, 'utf8').trimEnd().split(/\r?\n/).slice(1);
    expect(lines).toHaveLength(792);
    const catalog = JSON.parse(readFileSync(resolve(THEMES_DIR, 'index.json'), 'utf8')) as {
      themes: { id: string; manifest: string }[];
    };
    const manifests = new Map(
      catalog.themes.map(({ id, manifest }) => [
        id,
        JSON.parse(readFileSync(resolve(THEMES_DIR, manifest), 'utf8')) as {
          schemes: { id: string; palette: string }[];
        },
      ]),
    );
    const legacyIds: Record<string, string> = { industrial: 'industrial-retrofuturism', 'retro-neon-future': 'retro-neo-future' };
    for (const line of lines) {
      const [theme, oldScheme, oldMode, , palette] = line.split('\t');
      const legacyTheme = legacyIds[theme!] ?? theme!;
      const scheme = manifests.get(theme!)?.schemes.find((entry) => entry.palette === palette)?.id;
      expect(scheme, line).toBeDefined();
      const mode = oldMode === 'default' ? {} : { mode: oldMode };
      expect(resolveThemeChoice({ theme: legacyTheme, scheme: oldScheme, ...mode }), line).toEqual({ theme, scheme });
      expect(resolveThemePick({ id: legacyTheme, scheme: oldScheme, ...mode }), line).toEqual({ id: theme, scheme });
    }
  });
});
