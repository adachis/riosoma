import { createPool, migrate } from '@riosoma/db';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { MIGRATIONS } from '../migrations/index.js';
import { migrationsBefore } from '../migrations/migrations.test-helpers.js';
import { loadLiveShare } from './shared-view-reads.js';

let kit: TestPostgres;

beforeAll(async () => {
  kit = await startTestPostgres();
});

afterAll(async () => {
  await kit?.stop();
});

it('keeps a public grid view readable when it retains a retired form theme', async () => {
  const database = await kit.createDatabase('retiredtheme_share');
  const schemas = { app: 'share_app', data: 'share_data', audit: 'share_audit' };
  const pool = createPool({ ...database.profile, schemas });
  try {
    await migrate(pool, schemas, migrationsBefore('0151_retire_five_themes'));
    await pool.query(`
      INSERT INTO share_app.orgs (id, name) VALUES ('org', 'Example');
      INSERT INTO share_app.databases (id, org_id, name) VALUES ('db', 'org', 'Example');
      INSERT INTO share_app.tables (id, org_id, database_id, name, primary_field_id, position)
        VALUES ('table', 'org', 'db', 'Example', 'field', 1);
      INSERT INTO share_app.views (id, org_id, table_id, name, type, config, position)
        VALUES ('view', 'org', 'table', 'Example', 'grid',
                '{"form":{"title":"Example form","theme":{"id":"kicks","scheme":"riot"}}}', 1);
      INSERT INTO share_app.shared_views (id, org_id, database_id, view_id, settings)
        VALUES ('share', 'org', 'db', 'view', '{}');
    `);
    await expect(loadLiveShare(pool, schemas, 'share')).resolves.toMatchObject({ id: 'share' });

    await migrate(pool, schemas, MIGRATIONS);
    const view = {
      type: 'grid',
      config: { form: { title: 'Example form', theme: { id: 'brutalist-neo', scheme: 'signal-jade' } } },
    };
    await expect(loadLiveShare(pool, schemas, 'share')).resolves.toMatchObject({ view });

    // Older configs can still reach the reader with a retired ID or a missing replacement scheme.
    for (const theme of [{ id: 'kicks', scheme: 'riot' }, { id: 'kicks' }, { id: 'brutalist-neo' }]) {
      await pool.query(
        `UPDATE share_app.views SET config = jsonb_set(config, '{form,theme}', $1::jsonb) WHERE id = 'view'`,
        [JSON.stringify(theme)],
      );
      await expect(loadLiveShare(pool, schemas, 'share'), JSON.stringify(theme)).resolves.toMatchObject({
        view,
      });
    }
  } finally {
    await pool.end();
    await database.drop();
  }
});
