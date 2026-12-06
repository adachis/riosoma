import { createPool, migrate, renderSql, type Migration } from '@riosoma/db';
import { startTestPostgres } from '@riosoma/testkit';
import { expect, it } from 'vitest';
import { m0013 } from './0013_sso.js';
import { m0022 } from './0022_saml.js';
import { m0152 } from './0152_github_sso.js';
import { m0154 } from './0154_apple_sign_in.js';

const base: Migration = {
  id: '0001_fixture',
  sql: `
    CREATE TABLE {{app}}.orgs (id text PRIMARY KEY);
    CREATE TABLE {{app}}.users (id text PRIMARY KEY);
    INSERT INTO {{app}}.orgs VALUES ('org');
  `,
};

it.each([
  { scenario: 'with only the original kinds', allowGithub: false, existingGithub: false },
  { scenario: 'allowing GitHub', allowGithub: true, existingGithub: false },
  { scenario: 'with a GitHub provider', allowGithub: true, existingGithub: true },
])('extends the provider allowlist on a database $scenario', async ({ allowGithub, existingGithub }) => {
  const kit = await startTestPostgres();
  const database = await kit.createDatabase('apple_migration');
  const pool = createPool(database.profile);
  const schemas = { ...database.profile.schemas, app: 'apple_app' };
  const providers = `${schemas.app}.sso_providers`;
  const preceding = [base, m0013, m0022, ...(allowGithub ? [m0152] : [])];
  const migrations = [...preceding, m0154];
  const insert = (kind: string) =>
    pool.query(
      `INSERT INTO ${providers} (id, org_id, kind, name, issuer, client_id, sealed_secret, apple_team_id, apple_key_id)
        VALUES ($1, 'org', $1, $1, 'https://example.test', 'client', 'sealed', 'team', 'key')`,
      [kind],
    );
  const kindConstraint = () =>
    pool.query<{ oid: string }>(
      `SELECT oid FROM pg_constraint WHERE conrelid = $1::regclass AND conname = 'sso_providers_kind_check'`,
      [providers],
    );

  try {
    if (allowGithub) await migrate(pool, schemas, preceding);
    if (existingGithub) {
      await pool.query(`INSERT INTO ${providers} (id, org_id, kind, name, issuer, client_id, sealed_secret)
        VALUES ('existing', 'org', 'github', 'GitHub', 'https://github.com', 'client', 'sealed')`);
    }
    await expect(migrate(pool, schemas, migrations)).resolves.toMatchObject({
      applied: allowGithub ? [m0154.id] : migrations.map(({ id }) => id),
    });
    for (const kind of ['google', 'microsoft', 'oidc', 'saml', 'apple']) await insert(kind);
    if (existingGithub) {
      expect((await pool.query(`SELECT kind FROM ${providers} WHERE id = 'existing'`)).rows).toEqual([
        { kind: 'github' },
      ]);
    }
    if (allowGithub) await insert('github');
    await expect(insert('unsupported')).rejects.toMatchObject({
      code: '23514',
      constraint: 'sso_providers_kind_check',
    });

    const before = (await kindConstraint()).rows;
    await expect(migrate(pool, schemas, migrations)).resolves.toEqual({
      applied: [],
      alreadyApplied: migrations.length,
    });
    await pool.query(renderSql(m0154.sql, schemas));
    expect((await kindConstraint()).rows).toEqual(before);
  } finally {
    await pool.end();
    await database.drop();
    await kit.stop();
  }
});
