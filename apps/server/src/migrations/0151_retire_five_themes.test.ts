import { afterAll, beforeAll, expect, it } from 'vitest';
import { createPool, migrate } from '@riosoma/db';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import { MIGRATIONS } from './index.js';
import { migrationsBefore, migrationsThrough } from './migrations.test-helpers.js';

let kit: TestPostgres;

beforeAll(async () => {
  kit = await startTestPostgres();
}, 120_000);

afterAll(async () => {
  await kit?.stop();
});

const MOVED = [
  ['colorful-minimalist', 'london', 'spectrum', 'signal'],
  ['kicks', 'brutalist-neo', 'riot', 'signal-jade'],
  ['maximalist-lite', 'maximalist', 'sunbaked', 'oi-prime'],
  ['pixel-art-game', 'retro-game-manual', 'parchment', 'booklet'],
  ['shabby-chic', 'victorian', 'heirloom', 'parlour'],
] as const;

it('moves retired choices to their replacements, sets form schemes, deduplicates allowed lists, and stays idempotent', async () => {
  const database = await kit.createDatabase('retirefivethemes');
  const schemas = { app: 'retire_app', data: 'retire_data', audit: 'retire_audit' };
  const pool = createPool({ ...database.profile, schemas });
  const app = `"${schemas.app}"`;
  try {
    await migrate(pool, schemas, migrationsBefore('0151_retire_five_themes'));

    // Organizations covering all five retired defaultTheme/allowedThemes/unitPolicy variants plus kept org.
    for (const [index, [retired, replacement, scheme]] of MOVED.entries()) {
      await pool.query(`INSERT INTO ${app}.orgs (id, name, settings) VALUES ($1, $2, $3::jsonb)`, [
        `org-${index}`,
        `Org ${index}`,
        JSON.stringify({
          defaultTheme: { theme: retired, scheme, mode: 'dark' },
          allowedThemes: [retired, 'bauhaus', replacement, retired],
          unitPolicy: {
            overridable: ['defaultTheme', 'allowedThemes'],
            values: {
              defaultTheme: retired,
              allowedThemes: [replacement, retired, 'nature'],
            },
          },
          defaultLevel: 'standard',
        }),
      ]);
    }
    await pool.query(`INSERT INTO ${app}.orgs (id, name, settings) VALUES ($1, $2, $3::jsonb)`, [
      'org-kept',
      'Kept Org',
      JSON.stringify({
        defaultTheme: { theme: 'bauhaus', scheme: 'midnight', mode: 'light' },
        allowedThemes: ['bauhaus', 'london'],
        unitPolicy: {
          values: {
            defaultTheme: 'london',
            allowedThemes: ['bauhaus', 'london'],
          },
        },
      }),
    ]);

    // Users covering all five retired preferences plus kept user.
    for (const [index, [retired, , scheme]] of MOVED.entries()) {
      await pool.query(
        `INSERT INTO ${app}.users (id, email, name, password_hash, preferences) VALUES ($1, $2, $3, 'h', $4::jsonb)`,
        [
          `user-${index}`,
          `u${index}@example.test`,
          `User ${index}`,
          JSON.stringify({ theme: retired, scheme, mode: 'dark', sounds: false }),
        ],
      );
    }
    await pool.query(
      `INSERT INTO ${app}.users (id, email, name, password_hash, preferences) VALUES ($1, $2, $3, 'h', $4::jsonb)`,
      [
        'user-kept',
        'kept@example.test',
        'User Kept',
        JSON.stringify({ theme: 'bauhaus', scheme: 'midnight', mode: 'dark', sounds: true }),
      ],
    );

    // Org units covering retired and kept unit policies.
    for (const [index, [retired, replacement]] of MOVED.entries()) {
      await pool.query(
        `INSERT INTO ${app}.org_units (id, org_id, name, policy) VALUES ($1, $2, $3, $4::jsonb)`,
        [
          `unit-${index}`,
          `org-${index}`,
          `Unit ${index}`,
          JSON.stringify({
            defaultTheme: retired,
            allowedThemes: [retired, 'kawaii', replacement],
          }),
        ],
      );
    }
    await pool.query(
      `INSERT INTO ${app}.org_units (id, org_id, name, policy) VALUES ($1, $2, $3, $4::jsonb)`,
      [
        'unit-kept',
        'org-kept',
        'Unit Kept',
        JSON.stringify({ defaultTheme: 'kawaii', allowedThemes: ['kawaii'] }),
      ],
    );

    // Databases, views, shared_views, booking_pages, published_sites, organization_import_review.
    for (const [index, [retired, , scheme]] of MOVED.entries()) {
      const orgId = `org-${index}`;
      const dbId = `db-${index}`;
      const tableId = `tbl-${index}`;
      const viewId = `view-${index}`;
      const ifaceId = `iface-${index}`;
      await pool.query(
        `INSERT INTO ${app}.databases (id, org_id, name, settings) VALUES ($1, $2, $3, $4::jsonb)`,
        [dbId, orgId, `DB ${index}`, JSON.stringify({ theme: { id: retired, scheme }, marker: index })],
      );
      await pool.query(
        `INSERT INTO ${app}.tables (id, org_id, database_id, name, primary_field_id, position) VALUES ($1, $2, $3, $4, 'f1', 1)`,
        [tableId, orgId, dbId, `Table ${index}`],
      );
      await pool.query(
        `INSERT INTO ${app}.views (id, org_id, table_id, name, type, config, position) VALUES ($1, $2, $3, $4, 'form', $5::jsonb, 1)`,
        [
          viewId,
          orgId,
          tableId,
          `Form ${index}`,
          JSON.stringify({ form: { title: 'F', theme: { id: retired, scheme, mode: 'dark' } } }),
        ],
      );
      await pool.query(
        `INSERT INTO ${app}.shared_views (id, org_id, database_id, view_id, settings) VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [
          `share-${index}`,
          orgId,
          dbId,
          viewId,
          JSON.stringify({ fieldIds: null, theme: { id: retired, scheme } }),
        ],
      );
      await pool.query(
        `INSERT INTO ${app}.booking_pages (id, org_id, database_id, table_id, settings) VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [
          `book-${index}`,
          orgId,
          dbId,
          tableId,
          JSON.stringify({ title: 'B', theme: { id: retired, scheme } }),
        ],
      );
      await pool.query(
        `INSERT INTO ${app}.interfaces (id, org_id, database_id, name, position) VALUES ($1, $2, $3, $4, 1)`,
        [ifaceId, orgId, dbId, `Interface ${index}`],
      );
      await pool.query(
        `INSERT INTO ${app}.published_sites (slug, org_id, database_id, interface_id, settings, pages) VALUES ($1, $2, $3, $4, $5::jsonb, '[]'::jsonb)`,
        [
          `site-${index}`,
          orgId,
          dbId,
          ifaceId,
          JSON.stringify({ slug: `site-${index}`, title: 'S', theme: { id: retired, scheme } }),
        ],
      );
      await pool.query(
        `INSERT INTO ${app}.organization_import_review (id, org_id, kind, target_id, database_id, name, detail) VALUES ($1, $2, 'publicLink', $3, $4, $5, $6::jsonb)`,
        [
          `rev-${index}`,
          orgId,
          viewId,
          dbId,
          `Review ${index}`,
          JSON.stringify({
            needsSecret: false,
            settings: { fieldIds: null, theme: { id: retired, scheme } },
          }),
        ],
      );
    }

    // Kept rows across all asset tables.
    await pool.query(
      `INSERT INTO ${app}.databases (id, org_id, name, settings) VALUES ($1, $2, $3, $4::jsonb)`,
      ['db-kept', 'org-kept', 'DB Kept', JSON.stringify({ theme: { id: 'bauhaus', scheme: 'midnight' } })],
    );
    await pool.query(
      `INSERT INTO ${app}.tables (id, org_id, database_id, name, primary_field_id, position) VALUES ($1, $2, $3, $4, 'f1', 1)`,
      ['tbl-kept', 'org-kept', 'db-kept', 'Table Kept'],
    );
    await pool.query(
      `INSERT INTO ${app}.views (id, org_id, table_id, name, type, config, position) VALUES ($1, $2, $3, $4, 'form', $5::jsonb, 1)`,
      [
        'view-kept',
        'org-kept',
        'tbl-kept',
        'Form Kept',
        JSON.stringify({ form: { title: 'F', theme: { id: 'bauhaus', scheme: 'midnight' } } }),
      ],
    );
    await pool.query(
      `INSERT INTO ${app}.shared_views (id, org_id, database_id, view_id, settings) VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [
        'share-kept',
        'org-kept',
        'db-kept',
        'view-kept',
        JSON.stringify({ theme: { id: 'bauhaus', scheme: 'midnight' } }),
      ],
    );
    await pool.query(
      `INSERT INTO ${app}.booking_pages (id, org_id, database_id, table_id, settings) VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [
        'book-kept',
        'org-kept',
        'db-kept',
        'tbl-kept',
        JSON.stringify({ theme: { id: 'bauhaus', scheme: 'midnight' } }),
      ],
    );
    await pool.query(
      `INSERT INTO ${app}.interfaces (id, org_id, database_id, name, position) VALUES ($1, $2, $3, $4, 1)`,
      ['iface-kept', 'org-kept', 'db-kept', 'Interface Kept'],
    );
    await pool.query(
      `INSERT INTO ${app}.published_sites (slug, org_id, database_id, interface_id, settings, pages) VALUES ($1, $2, $3, $4, $5::jsonb, '[]'::jsonb)`,
      [
        'site-kept',
        'org-kept',
        'db-kept',
        'iface-kept',
        JSON.stringify({ theme: { id: 'bauhaus', scheme: 'midnight' } }),
      ],
    );
    await pool.query(
      `INSERT INTO ${app}.organization_import_review (id, org_id, kind, target_id, database_id, name, detail) VALUES ($1, $2, 'publicLink', $3, $4, $5, $6::jsonb)`,
      [
        'rev-kept',
        'org-kept',
        'view-kept',
        'db-kept',
        'Review Kept',
        JSON.stringify({ settings: { theme: { id: 'bauhaus', scheme: 'midnight' } } }),
      ],
    );

    // Stop at 0151 so later migrations can't make this database newer than the second run below.
    const first = await migrate(pool, schemas, migrationsThrough('0151_retire_five_themes'));
    expect(first.applied).toContain('0151_retire_five_themes');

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
    });

    const after = await snapshot();

    for (const [index, [, replacement, , defaultScheme]] of MOVED.entries()) {
      expect(after.orgs.find((r) => r.id === `org-${index}`)!.settings).toEqual({
        defaultTheme: { theme: replacement },
        allowedThemes: [replacement, 'bauhaus'],
        unitPolicy: {
          overridable: ['defaultTheme', 'allowedThemes'],
          values: {
            defaultTheme: replacement,
            allowedThemes: [replacement, 'nature'],
          },
        },
        defaultLevel: 'standard',
      });
      expect(after.users.find((r) => r.id === `user-${index}`)!.preferences).toEqual({
        theme: replacement,
        sounds: false,
      });
      expect(after.units.find((r) => r.id === `unit-${index}`)!.policy).toEqual({
        defaultTheme: replacement,
        allowedThemes: [replacement, 'kawaii'],
      });
      expect(after.dbs.find((r) => r.id === `db-${index}`)!.settings).toEqual({
        theme: { id: replacement },
        marker: index,
      });
      expect(after.views.find((r) => r.id === `view-${index}`)!.config).toEqual({
        form: { title: 'F', theme: { id: replacement, scheme: defaultScheme } },
      });
      expect(after.shares.find((r) => r.id === `share-${index}`)!.settings).toEqual({
        fieldIds: null,
        theme: { id: replacement },
      });
      expect(after.bookings.find((r) => r.id === `book-${index}`)!.settings).toEqual({
        title: 'B',
        theme: { id: replacement },
      });
      expect(after.sites.find((r) => r.slug === `site-${index}`)!.settings).toEqual({
        slug: `site-${index}`,
        title: 'S',
        theme: { id: replacement },
      });
      expect(after.reviews.find((r) => r.id === `rev-${index}`)!.detail).toEqual({
        needsSecret: false,
        settings: { fieldIds: null, theme: { id: replacement } },
      });
    }

    // Kept rows remain untouched (including scheme and mode).
    expect(after.orgs.find((r) => r.id === 'org-kept')!.settings).toEqual({
      defaultTheme: { theme: 'bauhaus', scheme: 'midnight', mode: 'light' },
      allowedThemes: ['bauhaus', 'london'],
      unitPolicy: { values: { defaultTheme: 'london', allowedThemes: ['bauhaus', 'london'] } },
    });
    expect(after.users.find((r) => r.id === 'user-kept')!.preferences).toEqual({
      theme: 'bauhaus',
      scheme: 'midnight',
      mode: 'dark',
      sounds: true,
    });
    expect(after.units.find((r) => r.id === 'unit-kept')!.policy).toEqual({
      defaultTheme: 'kawaii',
      allowedThemes: ['kawaii'],
    });
    expect(after.dbs.find((r) => r.id === 'db-kept')!.settings).toEqual({
      theme: { id: 'bauhaus', scheme: 'midnight' },
    });
    expect(after.views.find((r) => r.id === 'view-kept')!.config).toEqual({
      form: { title: 'F', theme: { id: 'bauhaus', scheme: 'midnight' } },
    });
    expect(after.shares.find((r) => r.id === 'share-kept')!.settings).toEqual({
      theme: { id: 'bauhaus', scheme: 'midnight' },
    });
    expect(after.bookings.find((r) => r.id === 'book-kept')!.settings).toEqual({
      theme: { id: 'bauhaus', scheme: 'midnight' },
    });
    expect(after.sites.find((r) => r.slug === 'site-kept')!.settings).toEqual({
      theme: { id: 'bauhaus', scheme: 'midnight' },
    });
    expect(after.reviews.find((r) => r.id === 'rev-kept')!.detail).toEqual({
      settings: { theme: { id: 'bauhaus', scheme: 'midnight' } },
    });

    // Running migration 0151 again directly changes nothing (idempotent).
    const m0151 = MIGRATIONS.find((migration) => migration.id === '0151_retire_five_themes')!;
    await migrate(pool, schemas, migrationsThrough(m0151.id));
    await pool.query(
      m0151.sql
        .replaceAll('{{app}}', app)
        .replaceAll('{{data}}', `"${schemas.data}"`)
        .replaceAll('{{audit}}', `"${schemas.audit}"`),
    );
    expect(await snapshot()).toEqual(after);
  } finally {
    await pool.end();
  }
});
