import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createPool, migrate } from '@riosoma/db';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import { MIGRATIONS } from './index.js';
import { migrationsBefore, migrationsThrough } from './migrations.test-helpers.js';
import { m0151 } from './0151_retire_five_themes.js';
import { m0156 } from './0156_mos_theme_remap.js';

const remapId = '0156_mos_theme_remap';
const throughRemap = migrationsThrough(remapId);
const beforeRemap = migrationsBefore(remapId);
const retirementId = '0151_retire_five_themes';

let kit: TestPostgres;

beforeAll(async () => {
  kit = await startTestPostgres();
}, 120_000);

afterAll(async () => {
  await kit?.stop();
});

it('remaps renamed themes, legacy schemes, modes, crt, and allowed lists across all 0151 locations and stays idempotent', async () => {
  const database = await kit.createDatabase('mos_theme_remap');
  const schemas = { app: 'mos_app', data: 'mos_data', audit: 'mos_audit' };
  const pool = createPool({ ...database.profile, schemas });
  const app = `"${schemas.app}"`;
  const audit = `"${schemas.audit}"`;
  try {
    await migrate(pool, schemas, migrationsBefore(retirementId));

    // 1. Orgs: renamed + legacy scheme, crt, mode-only, valid-in-both, already-new, and allowed lists with old+new.
    await pool.query(`INSERT INTO ${app}.orgs (id, name, settings) VALUES ($1, $2, $3::jsonb)`, [
      'org-crt',
      'Org CRT',
      JSON.stringify({
        defaultTheme: { theme: 'retro-neo-future', scheme: 'spectrum', mode: 'crt' },
        allowedThemes: ['retro-neo-future', 'bauhaus', 'retro-neon-future', 'industrial-retrofuturism'],
        unitPolicy: {
          overridable: ['defaultTheme', 'allowedThemes'],
          values: {
            defaultTheme: 'industrial-retrofuturism',
            allowedThemes: ['industrial', 'industrial-retrofuturism', 'nature'],
          },
        },
        defaultLevel: 'standard',
      }),
    ]);
    await pool.query(`INSERT INTO ${app}.orgs (id, name, settings) VALUES ($1, $2, $3::jsonb)`, [
      'org-mode-only',
      'Org Mode Only',
      JSON.stringify({
        defaultTheme: { theme: 'bubble', mode: 'dark' },
        allowedThemes: ['bubble', 'nature'],
        unitPolicy: {
          values: {
            defaultTheme: 'retro-neo-future',
            allowedThemes: ['retro-neon-future', 'retro-neo-future'],
          },
        },
      }),
    ]);
    await pool.query(`INSERT INTO ${app}.orgs (id, name, settings) VALUES ($1, $2, $3::jsonb)`, [
      'org-kept-new',
      'Org Kept New',
      JSON.stringify({
        defaultTheme: { theme: 'nature', scheme: 'grove' },
        allowedThemes: ['nature', 'system-7'],
        unitPolicy: {
          values: {
            defaultTheme: 'system-7',
            allowedThemes: ['system-7'],
          },
        },
      }),
    ]);

    // 2. Users: renamed, crt, dark mode, mode-only, valid-in-both, already-new mOS palette, unknown theme.
    const users: Array<[string, Record<string, unknown>]> = [
      ['u-ind', { theme: 'industrial-retrofuturism', scheme: 'red', sounds: false }],
      ['u-crt', { theme: 'retro-neo-future', scheme: 'ember', mode: 'crt', sounds: true }],
      ['u-rnf-dark', { theme: 'retro-neo-future', scheme: 'platinum-amber', mode: 'dark' }],
      ['u-mode-crt', { theme: 'retro-neo-future', mode: 'crt' }],
      ['u-mode-dark', { theme: 'retro-neo-future', mode: 'dark' }],
      ['u-mode-bubble', { theme: 'bubble', mode: 'dark' }],
      ['u-mode-nomode', { theme: 'bauhaus', mode: 'dark' }],
      ['u-nature', { theme: 'nature', scheme: 'grove' }],
      ['u-already', { theme: 'system-7', scheme: 'spectrum-light' }],
      ['u-retired-rep', { theme: 'victorian' }],
      ['u-unknown', { theme: 'custom-unknown', scheme: 'x', mode: 'dark' }],
    ];
    for (const [id, prefs] of users) {
      await pool.query(
        `INSERT INTO ${app}.users (id, email, name, password_hash, preferences) VALUES ($1, $2, $3, 'h', $4::jsonb)`,
        [id, `${id}@example.test`, id, JSON.stringify(prefs)],
      );
    }

    // 3. Org units: both old+new in allowedThemes (different orders) + renamed defaultTheme.
    await pool.query(
      `INSERT INTO ${app}.org_units (id, org_id, name, policy) VALUES ($1, $2, $3, $4::jsonb)`,
      [
        'unit-1',
        'org-crt',
        'Unit 1',
        JSON.stringify({
          defaultTheme: 'retro-neo-future',
          allowedThemes: ['retro-neo-future', 'kawaii', 'retro-neon-future', 'industrial-retrofuturism'],
        }),
      ],
    );
    await pool.query(
      `INSERT INTO ${app}.org_units (id, org_id, name, policy) VALUES ($1, $2, $3, $4::jsonb)`,
      [
        'unit-2',
        'org-crt',
        'Unit 2',
        JSON.stringify({
          defaultTheme: 'nature',
          allowedThemes: ['industrial', 'industrial-retrofuturism'],
        }),
      ],
    );

    // 4. Databases, views, shared_views, booking_pages, published_sites, organization_import_review.
    const assetCases: Array<[string, Record<string, unknown>]> = [
      ['ind', { id: 'industrial-retrofuturism', scheme: 'cobalt' }],
      ['crt', { id: 'retro-neo-future', scheme: 'sorbet', mode: 'crt' }],
      ['bauhaus', { id: 'bauhaus', scheme: 'terracotta' }],
      ['missing', { id: 'industrial-retrofuturism' }],
      ['nature', { id: 'nature', scheme: 'night-grove' }],
      ['already', { id: 'system-7', scheme: 'spectrum-light' }],
    ];
    for (const [suffix, theme] of assetCases) {
      const dbId = `db-${suffix}`;
      const tblId = `tbl-${suffix}`;
      const viewId = `view-${suffix}`;
      const ifaceId = `iface-${suffix}`;
      await pool.query(
        `INSERT INTO ${app}.databases (id, org_id, name, settings) VALUES ($1, 'org-crt', $2, $3::jsonb)`,
        [dbId, `DB ${suffix}`, JSON.stringify({ theme, marker: suffix })],
      );
      await pool.query(
        `INSERT INTO ${app}.tables (id, org_id, database_id, name, primary_field_id, position) VALUES ($1, 'org-crt', $2, $3, 'f1', 1)`,
        [tblId, dbId, `Tbl ${suffix}`],
      );
      await pool.query(
        `INSERT INTO ${app}.views (id, org_id, table_id, name, type, config, position) VALUES ($1, 'org-crt', $2, $3, 'form', $4::jsonb, 1)`,
        [viewId, tblId, `View ${suffix}`, JSON.stringify({ form: { title: 'F', theme }, keep: true })],
      );
      await pool.query(
        `INSERT INTO ${app}.shared_views (id, org_id, database_id, view_id, settings) VALUES ($1, 'org-crt', $2, $3, $4::jsonb)`,
        [`share-${suffix}`, dbId, viewId, JSON.stringify({ fieldIds: null, theme })],
      );
      await pool.query(
        `INSERT INTO ${app}.booking_pages (id, org_id, database_id, table_id, settings) VALUES ($1, 'org-crt', $2, $3, $4::jsonb)`,
        [`book-${suffix}`, dbId, tblId, JSON.stringify({ title: 'B', theme })],
      );
      await pool.query(
        `INSERT INTO ${app}.interfaces (id, org_id, database_id, name, position) VALUES ($1, 'org-crt', $2, $3, 1)`,
        [ifaceId, dbId, `Iface ${suffix}`],
      );
      await pool.query(
        `INSERT INTO ${app}.published_sites (slug, org_id, database_id, interface_id, settings, pages) VALUES ($1, 'org-crt', $2, $3, $4::jsonb, '[]'::jsonb)`,
        [`site-${suffix}`, dbId, ifaceId, JSON.stringify({ slug: `site-${suffix}`, title: 'S', theme })],
      );
      await pool.query(
        `INSERT INTO ${app}.organization_import_review (id, org_id, kind, target_id, database_id, name, detail) VALUES ($1, 'org-crt', 'publicLink', $2, $3, $4, $5::jsonb)`,
        [
          `rev-${suffix}`,
          viewId,
          dbId,
          `Rev ${suffix}`,
          JSON.stringify({ needsSecret: false, settings: { fieldIds: null, theme } }),
        ],
      );
    }

    // 5. Audit log event must stay untouched.
    const evt = await pool.query<{ id: string }>(
      `INSERT INTO ${audit}.events (org_id, actor_id, action, metadata) VALUES ('org-crt', 'u-ind', 'data.database.themeChanged', $1::jsonb) RETURNING id`,
      [JSON.stringify({ theme: { id: 'industrial-retrofuturism', scheme: 'red' } })],
    );
    const evtId = evt.rows[0]!.id;

    // These grid views still carry form configs written before theme retirement.
    const retiredForms = [
      ['colorful-minimalist', 'spectrum', 'london', 'signal'],
      ['kicks', 'riot', 'brutalist-neo', 'signal-jade'],
      ['maximalist-lite', 'sunbaked', 'maximalist', 'oi-prime'],
      ['pixel-art-game', 'parchment', 'retro-game-manual', 'booklet'],
      ['shabby-chic', 'heirloom', 'victorian', 'parlour'],
    ] as const;
    for (const [index, [retired, oldScheme]] of retiredForms.entries()) {
      await pool.query(
        `INSERT INTO ${app}.views (id, org_id, table_id, name, type, config, position)
         VALUES ($1, 'org-crt', 'tbl-ind', $1, 'grid', $2::jsonb, $3)`,
        [
          `retired-form-${index}`,
          JSON.stringify({
            form: { title: 'Retained form', theme: { id: retired, scheme: oldScheme, mode: 'dark' } },
          }),
          index + 2,
        ],
      );
    }
    const retainedForms = async () =>
      (
        await pool.query(`SELECT config FROM ${app}.views WHERE id LIKE 'retired-form-%' ORDER BY id`)
      ).rows.map(({ config }) => config);
    const expectedForms = retiredForms.map(([, , replacement, scheme]) => ({
      form: { title: 'Retained form', theme: { id: replacement, scheme } },
    }));
    const retirement = await migrate(pool, schemas, migrationsThrough(retirementId));
    expect(retirement.applied).toContain('0151_retire_five_themes');
    expect(await retainedForms()).toEqual(expectedForms);

    const first = await migrate(pool, schemas, throughRemap);
    expect(first.applied).toContain('0156_mos_theme_remap');
    expect(await retainedForms()).toEqual(expectedForms);

    const snapshot = async () => ({
      orgs: (await pool.query(`SELECT id, settings FROM ${app}.orgs ORDER BY id`)).rows,
      users: (await pool.query(`SELECT id, preferences FROM ${app}.users ORDER BY id`)).rows,
      units: (await pool.query(`SELECT id, policy FROM ${app}.org_units ORDER BY id`)).rows,
      dbs: (await pool.query(`SELECT id, settings FROM ${app}.databases ORDER BY id`)).rows,
      views: (await pool.query(`SELECT id, config FROM ${app}.views ORDER BY id`)).rows,
      shares: (await pool.query(`SELECT id, settings FROM ${app}.shared_views ORDER BY id`)).rows,
      bookings: (await pool.query(`SELECT id, settings FROM ${app}.booking_pages ORDER BY id`)).rows,
      sites: (await pool.query(`SELECT slug, settings FROM ${app}.published_sites ORDER BY slug`)).rows,
      reviews: (await pool.query(`SELECT id, detail FROM ${app}.organization_import_review ORDER BY id`))
        .rows,
      events: (await pool.query(`SELECT id, metadata FROM ${audit}.events ORDER BY id`)).rows,
    });

    const after = await snapshot();

    expect(after.orgs.find((r) => r.id === 'org-crt')!.settings).toEqual({
      defaultTheme: { theme: 'retro-neon-future', scheme: 'phosphor-crt' },
      allowedThemes: ['retro-neon-future', 'bauhaus', 'industrial'],
      unitPolicy: {
        overridable: ['defaultTheme', 'allowedThemes'],
        values: {
          defaultTheme: 'industrial',
          allowedThemes: ['industrial', 'nature'],
        },
      },
      defaultLevel: 'standard',
    });
    expect(after.orgs.find((r) => r.id === 'org-mode-only')!.settings).toEqual({
      defaultTheme: { theme: 'bubble', scheme: 'bubble-dark' },
      allowedThemes: ['bubble', 'nature'],
      unitPolicy: {
        values: {
          defaultTheme: 'retro-neon-future',
          allowedThemes: ['retro-neon-future'],
        },
      },
    });
    expect(after.orgs.find((r) => r.id === 'org-kept-new')!.settings).toEqual({
      defaultTheme: { theme: 'nature', scheme: 'grove' },
      allowedThemes: ['nature', 'system-7'],
      unitPolicy: {
        values: {
          defaultTheme: 'system-7',
          allowedThemes: ['system-7'],
        },
      },
    });

    const userMap = Object.fromEntries(after.users.map((r) => [r.id, r.preferences]));
    expect(userMap['u-ind']).toEqual({ theme: 'industrial', scheme: 'red', sounds: false });
    expect(userMap['u-crt']).toEqual({
      theme: 'retro-neon-future',
      scheme: 'phosphor-crt',
      sounds: true,
    });
    expect(userMap['u-rnf-dark']).toEqual({
      theme: 'retro-neon-future',
      scheme: 'phosphor-crt',
    });
    expect(userMap['u-mode-crt']).toEqual({
      theme: 'retro-neon-future',
      scheme: 'phosphor-crt',
    });
    expect(userMap['u-mode-dark']).toEqual({
      theme: 'retro-neon-future',
      scheme: 'phosphor-crt',
    });
    expect(userMap['u-mode-bubble']).toEqual({ theme: 'bubble', scheme: 'bubble-dark' });
    expect(userMap['u-mode-nomode']).toEqual({ theme: 'bauhaus' });
    expect(userMap['u-nature']).toEqual({ theme: 'nature', scheme: 'grove' });
    expect(userMap['u-already']).toEqual({ theme: 'system-7', scheme: 'spectrum-light' });
    expect(userMap['u-retired-rep']).toEqual({ theme: 'victorian' });
    expect(userMap['u-unknown']).toEqual({ theme: 'custom-unknown', scheme: 'x', mode: 'dark' });

    expect(after.units.find((r) => r.id === 'unit-1')!.policy).toEqual({
      defaultTheme: 'retro-neon-future',
      allowedThemes: ['retro-neon-future', 'kawaii', 'industrial'],
    });
    expect(after.units.find((r) => r.id === 'unit-2')!.policy).toEqual({
      defaultTheme: 'nature',
      allowedThemes: ['industrial'],
    });

    const expectedAssets: Record<string, { id: string; scheme: string }> = {
      ind: { id: 'industrial', scheme: 'cobalt' },
      crt: { id: 'retro-neon-future', scheme: 'phosphor-crt' },
      bauhaus: { id: 'bauhaus', scheme: 'werkbund' },
      missing: { id: 'industrial', scheme: 'red' },
      nature: { id: 'nature', scheme: 'night-grove' },
      already: { id: 'system-7', scheme: 'spectrum-light' },
    };
    for (const [suffix, expectedTheme] of Object.entries(expectedAssets)) {
      expect(after.dbs.find((r) => r.id === `db-${suffix}`)!.settings).toEqual({
        theme: expectedTheme,
        marker: suffix,
      });
      expect(after.views.find((r) => r.id === `view-${suffix}`)!.config).toEqual({
        form: { title: 'F', theme: expectedTheme },
        keep: true,
      });
      expect(after.shares.find((r) => r.id === `share-${suffix}`)!.settings).toEqual({
        fieldIds: null,
        theme: expectedTheme,
      });
      expect(after.bookings.find((r) => r.id === `book-${suffix}`)!.settings).toEqual({
        title: 'B',
        theme: expectedTheme,
      });
      expect(after.sites.find((r) => r.slug === `site-${suffix}`)!.settings).toEqual({
        slug: `site-${suffix}`,
        title: 'S',
        theme: expectedTheme,
      });
      expect(after.reviews.find((r) => r.id === `rev-${suffix}`)!.detail).toEqual({
        needsSecret: false,
        settings: { fieldIds: null, theme: expectedTheme },
      });
    }

    // Audit log stays untouched.
    expect(after.events).toEqual([
      { id: evtId, metadata: { theme: { id: 'industrial-retrofuturism', scheme: 'red' } } },
    ]);

    // Rerunning migration 0156 directly changes nothing (idempotent).
    const m0156 = MIGRATIONS.find((migration) => migration.id === remapId)!;
    const rendered = m0156.sql
      .replaceAll('{{app}}', app)
      .replaceAll('{{data}}', `"${schemas.data}"`)
      .replaceAll('{{audit}}', audit);
    await pool.query(rendered);
    expect(await snapshot()).toEqual(after);
  } finally {
    await pool.end();
    await database.drop();
  }
});

it('handles concurrent updates cleanly while migration 0156 runs', async () => {
  const database = await kit.createDatabase('mos_theme_concurrent');
  const schemas = { app: 'conc_app', data: 'conc_data', audit: 'conc_audit' };
  const pool = createPool({ ...database.profile, schemas });
  const app = `"${schemas.app}"`;
  try {
    await migrate(pool, schemas, beforeRemap);
    await pool.query(`INSERT INTO ${app}.orgs (id, name, settings) VALUES ('org-1', 'Org 1', '{}'::jsonb)`);
    await pool.query(
      `INSERT INTO ${app}.databases (id, org_id, name, settings) VALUES
       ('db-legacy-edit', 'org-1', 'DB 1', '{"theme":{"id":"bauhaus","scheme":"midnight"}}'::jsonb),
       ('db-new-edit', 'org-1', 'DB 2', '{"theme":{"id":"bauhaus","scheme":"midnight"}}'::jsonb)`,
    );

    const client = await pool.connect();
    let released = false;
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE ${app}.databases SET settings = '{"theme":{"id":"industrial-retrofuturism","scheme":"lime"}}'::jsonb WHERE id = 'db-legacy-edit'`,
      );
      await client.query(
        `UPDATE ${app}.databases SET settings = '{"theme":{"id":"retro-neon-future","scheme":"coolant-dark"}}'::jsonb WHERE id = 'db-new-edit'`,
      );

      await client.query(
        `INSERT INTO ${app}.databases (id, org_id, name, settings) VALUES
         ('db-legacy-insert', 'org-1', 'DB 3', '{"theme":{"id":"industrial-retrofuturism","scheme":"lime"}}'::jsonb)`,
      );

      const migrating = migrate(pool, schemas, throughRemap);
      // Wait for the migration to request a table lock while the writes are still uncommitted.
      await vi.waitFor(
        async () => {
          const locks = await pool.query(
            `SELECT 1 FROM pg_locks
           WHERE relation = $1::regclass AND mode = 'ShareRowExclusiveLock' AND NOT granted`,
            [`${app}.databases`],
          );
          expect(locks.rowCount).toBe(1);
        },
        { timeout: 5_000 },
      );
      await client.query('COMMIT');
      released = true;

      const res = await migrating;
      expect(res.applied).toEqual(['0156_mos_theme_remap']);

      const rows = (await pool.query(`SELECT id, settings FROM ${app}.databases ORDER BY id`)).rows;
      expect(rows).toEqual([
        { id: 'db-legacy-edit', settings: { theme: { id: 'industrial', scheme: 'lime' } } },
        { id: 'db-legacy-insert', settings: { theme: { id: 'industrial', scheme: 'lime' } } },
        {
          id: 'db-new-edit',
          settings: { theme: { id: 'retro-neon-future', scheme: 'coolant-dark' } },
        },
      ]);
    } finally {
      if (!released) await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  } finally {
    await pool.end();
    await database.drop();
  }
});

// The stored-row proofs run 0151 and 0156 over temporary tables, so they need no real schema.
// One client keeps the temp tables alive across the seed, the migrations, and the read.
const proofTables: Record<string, string> = {
  users: 'preferences',
  orgs: 'settings',
  org_units: 'policy',
  databases: 'settings',
  views: 'config',
  shared_views: 'settings',
  booking_pages: 'settings',
  published_sites: 'settings',
  organization_import_review: 'detail',
};

async function storedAfterMigrations(seed: string, read: string): Promise<unknown> {
  const database = await kit.createDatabase('mos_theme_proof');
  const pool = createPool({
    ...database.profile,
    schemas: { app: 'proof_app', data: 'proof_data', audit: 'proof_audit' },
  });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const [table, column] of Object.entries(proofTables))
      await client.query(`CREATE TEMP TABLE ${table} (${column} jsonb)`);
    await client.query(seed);
    await client.query(m0151.sql.replaceAll('{{app}}', 'pg_temp'));
    await client.query(m0156.sql.replaceAll('{{app}}', 'pg_temp'));
    const result = await client.query(read);
    await client.query('ROLLBACK');
    return Object.values(result.rows[0] ?? {})[0];
  } finally {
    client.release();
    await pool.end();
    await database.drop();
  }
}

it('a saved Graffiti default keeps its old dark Riot palette', async () => {
  // The shipped manifest freezes the pre-mOS default as legacyDefaultScheme, checked against
  // themes/aliases.json when the remap tables are generated.
  const manifest = JSON.parse(
    readFileSync(new URL('../../../../themes/graffiti/theme.json', import.meta.url), 'utf8'),
  ) as { defaultScheme: string; legacyDefaultScheme: string; schemeAliases?: Record<string, string> };
  const actual = (await storedAfterMigrations(
    `INSERT INTO orgs VALUES ('{"defaultTheme":{"theme":"graffiti"}}');`,
    `SELECT settings->'defaultTheme' FROM orgs;`,
  )) as { theme: string; scheme?: string };
  const canonical = (scheme: string) => manifest.schemeAliases?.[scheme] ?? scheme;
  const oldPalette = canonical(manifest.legacyDefaultScheme);
  const displayed = actual.scheme ? canonical(actual.scheme) : manifest.defaultScheme;
  expect(actual.theme).toBe('graffiti');
  expect(displayed).toBe(oldPalette);
});

it('pins the old palette for theme-only choices in every place 0156 rewrites them', async () => {
  const actual = (await storedAfterMigrations(
    `INSERT INTO orgs VALUES
       ('{"n":1,"defaultTheme":{"theme":"graffiti"}}'),
       ('{"n":2,"defaultTheme":{"theme":"fashion"}}'),
       ('{"n":3,"defaultTheme":{"theme":"groovy"}}'),
       ('{"n":4,"defaultTheme":{"theme":"nature"}}'),
       ('{"n":5,"unitPolicy":{"values":{"defaultTheme":"industrial-retrofuturism"}}}');
     INSERT INTO users VALUES ('{"theme":"graffiti","sounds":true}');
     INSERT INTO org_units VALUES ('{"defaultTheme":"graffiti"}');
     INSERT INTO databases VALUES ('{"theme":{"id":"graffiti"}}');
     INSERT INTO views VALUES ('{"form":{"theme":{"id":"graffiti"}}}');
     INSERT INTO shared_views VALUES ('{"theme":{"id":"graffiti"}}');
     INSERT INTO booking_pages VALUES ('{"theme":{"id":"graffiti"}}');
     INSERT INTO published_sites VALUES ('{"theme":{"id":"graffiti"}}');
     INSERT INTO organization_import_review VALUES ('{"settings":{"theme":{"id":"graffiti"}}}');`,
    `SELECT jsonb_build_object(
       'orgDefaults', (SELECT jsonb_agg((settings - 'n')->'defaultTheme' ORDER BY (settings->>'n')::int) FROM orgs),
       'unitPolicyDefault', (SELECT settings#>'{unitPolicy,values,defaultTheme}' FROM orgs WHERE settings->>'n' = '5'),
       'unitDefault', (SELECT policy->'defaultTheme' FROM org_units),
       'user', (SELECT preferences FROM users),
       'database', (SELECT settings->'theme' FROM databases),
       'form', (SELECT config#>'{form,theme}' FROM views),
       'shared', (SELECT settings->'theme' FROM shared_views),
       'booking', (SELECT settings->'theme' FROM booking_pages),
       'site', (SELECT settings->'theme' FROM published_sites),
       'review', (SELECT detail#>'{settings,theme}' FROM organization_import_review)
     );`,
  )) as Record<string, unknown>;
  const graffiti = { id: 'graffiti', scheme: 'riot' };
  expect(actual).toEqual({
    // Fashion and groovy also default to a different palette now, so they keep their old one.
    // Nature's default did not change, so its choice stays scheme-free.
    orgDefaults: [
      { theme: 'graffiti', scheme: 'riot' },
      { theme: 'fashion', scheme: 'salt' },
      { theme: 'groovy', scheme: 'sunburst' },
      { theme: 'nature' },
      null,
    ],
    // Policy defaults are bare theme ids with no scheme slot.  The renamed themes keep the same
    // default palette, so the id rewrite alone changes nothing there.
    unitPolicyDefault: 'industrial',
    unitDefault: 'graffiti',
    user: { theme: 'graffiti', scheme: 'riot', sounds: true },
    database: graffiti,
    form: graffiti,
    shared: graffiti,
    booking: graffiti,
    site: graffiti,
    review: graffiti,
  });
});

it('renaming an entry leaves other allowedThemes JSON values intact', async () => {
  const mixed = '["industrial-retrofuturism",42,true,{"custom":"theme"}]';
  const actual = (await storedAfterMigrations(
    `INSERT INTO orgs VALUES ('{"allowedThemes":${mixed},"unitPolicy":{"values":{"allowedThemes":${mixed}}}}');
     INSERT INTO org_units VALUES ('{"allowedThemes":${mixed}}');`,
    `SELECT jsonb_build_object(
       'org', (SELECT settings->'allowedThemes' FROM orgs),
       'orgPolicy', (SELECT settings#>'{unitPolicy,values,allowedThemes}' FROM orgs),
       'unit', (SELECT policy->'allowedThemes' FROM org_units)
     );`,
  )) as Record<string, unknown>;
  const expected = ['industrial', 42, true, { custom: 'theme' }];
  expect(actual).toEqual({ org: expected, orgPolicy: expected, unit: expected });
});
