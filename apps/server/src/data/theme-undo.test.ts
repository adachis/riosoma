import { newId, type CommandBatchResult, type UndoResult } from '@riosoma/contracts';
import { ident, query, sql } from '@riosoma/db';
import { startTestPostgres } from '@riosoma/testkit';
import { expect, it } from 'vitest';
import { LEGACY_SCHEME_REMAP, LEGACY_THEME_DEFAULTS } from '../migrations/mos-theme-remap-0156.generated.js';
import { startServer, type ServerFixture } from '../test/fixture.js';

/** The exact pick a pre-0156 release stored, and the theme it became after the mOS rename. */
const legacyTheme = { id: 'industrial-retrofuturism', scheme: 'red' };
const renamedTheme = { id: 'industrial', scheme: 'red' };
const currentTheme = { id: 'nature', scheme: 'grove' };

interface Prepared {
  databaseId: string;
  clientId: string;
  groupId: string;
  /** Reads the theme the object stores once the undo has run. */
  storedTheme(): Promise<unknown>;
}

interface ThemeUndoCase {
  label: string;
  /** Path of the theme pick inside the change's stored prev. */
  prevPath: string;
  /** Creates the object through the API and applies a current theme through a command. */
  prepare(server: ServerFixture): Promise<Prepared>;
}

async function createDatabase(server: ServerFixture) {
  const databaseId = newId('database');
  const tableId = newId('table');
  const created = await server.app.inject({
    method: 'POST',
    url: '/api/databases',
    headers: server.owner.headers,
    payload: {
      id: databaseId,
      name: 'Design library',
      table: {
        id: tableId,
        name: 'Designs',
        fields: [{ id: newId('field'), name: 'Name', type: 'text' }],
        view: { id: newId('view'), name: 'Grid' },
        records: [],
      },
    },
  });
  expect(created.statusCode, created.body).toBe(200);
  return { databaseId, tableId };
}

async function send(server: ServerFixture, databaseId: string, clientId: string, commands: unknown[]) {
  const response = await server.app.inject({
    method: 'POST',
    url: `/api/databases/${databaseId}/commands`,
    headers: server.owner.headers,
    payload: { clientId, commands },
  });
  for (const result of response.json<CommandBatchResult>().results)
    expect(result, response.body).toMatchObject({ status: 'applied' });
}

const cases = {
  database: {
    label: 'database',
    prevPath: '{database,theme}',
    async prepare(server) {
      const { databaseId } = await createDatabase(server);
      const clientId = newId('client');
      const groupId = newId('action');
      await send(server, databaseId, clientId, [
        { id: newId('command'), groupId, kind: 'database.update', theme: currentTheme },
      ]);
      return {
        databaseId,
        clientId,
        groupId,
        storedTheme: async () =>
          (
            await query(
              server.pool,
              sql`
              SELECT settings->'theme' AS theme FROM ${ident(server.schemas.app, 'databases')}
              WHERE id = ${databaseId}
            `,
            )
          ).rows[0]?.theme,
      };
    },
  },
  form: {
    label: 'form view',
    prevPath: '{view,config,form,theme}',
    async prepare(server) {
      const { databaseId, tableId } = await createDatabase(server);
      const clientId = newId('client');
      const viewId = newId('view');
      await send(server, databaseId, clientId, [
        {
          id: newId('command'),
          groupId: newId('action'),
          kind: 'view.create',
          view: { id: viewId, tableId, name: 'Design intake', type: 'form' },
        },
      ]);
      const groupId = newId('action');
      await send(server, databaseId, clientId, [
        {
          id: newId('command'),
          groupId,
          kind: 'view.update',
          viewId,
          config: { form: { theme: currentTheme } },
        },
      ]);
      return {
        databaseId,
        clientId,
        groupId,
        storedTheme: async () =>
          (
            await query(
              server.pool,
              sql`
              SELECT config->'form'->'theme' AS theme FROM ${ident(server.schemas.app, 'views')}
              WHERE id = ${viewId}
            `,
            )
          ).rows[0]?.theme,
      };
    },
  },
} satisfies Record<string, ThemeUndoCase>;

async function undoStoredTheme(
  themeCase: ThemeUndoCase,
  previousTheme: { id: string; scheme?: string },
  expectedTheme: { id: string; scheme: string },
) {
  const kit = await startTestPostgres();
  const server = await startServer(kit, `legacy_theme_undo_${themeCase.label.replace(' ', '_')}`);
  try {
    const { databaseId, clientId, groupId, storedTheme } = await themeCase.prepare(server);

    // The object already changed to Nature when it upgraded.  Only the undo record still has
    // the exact previous theme value written by the old release.
    const change = await query(
      server.pool,
      sql`
      UPDATE ${ident(server.schemas.app, 'changes')}
      SET prev = jsonb_set(prev, ${themeCase.prevPath}::text[], ${JSON.stringify(previousTheme)}::jsonb)
      WHERE database_id = ${databaseId} AND group_id = ${groupId}
    `,
    );
    expect(change.rowCount).toBe(1);

    const undone = await server.app.inject({
      method: 'POST',
      url: `/api/databases/${databaseId}/undo`,
      headers: server.owner.headers,
      payload: { clientId, groupId, commandId: newId('command') },
    });
    expect(undone.statusCode, undone.body).toBe(200);
    expect(undone.json<UndoResult>(), undone.body).toMatchObject({ status: 'applied' });

    expect(await storedTheme()).toEqual(expectedTheme);
  } finally {
    await server.close();
    await kit.stop();
  }
}

for (const themeCase of Object.values(cases)) {
  it(`undoes a pre-0156 ${themeCase.label} theme change that stored a renamed theme`, async () => {
    await undoStoredTheme(themeCase, legacyTheme, renamedTheme);
  });
}

it.each(['graffiti', 'fashion', 'groovy'])('pins the pre-0156 form default for %s on undo', async (id) => {
  const legacyDefault = LEGACY_THEME_DEFAULTS[id]!;
  const scheme = LEGACY_SCHEME_REMAP[id]?.[legacyDefault] ?? legacyDefault;
  await undoStoredTheme(cases.form, { id }, { id, scheme });
});

it('pins the pre-0156 database default on undo', async () => {
  const id = 'graffiti';
  const legacyDefault = LEGACY_THEME_DEFAULTS[id]!;
  const scheme = LEGACY_SCHEME_REMAP[id]?.[legacyDefault] ?? legacyDefault;
  await undoStoredTheme(cases.database, { id }, { id, scheme });
});

it('restores an explicit form scheme on undo', async () => {
  const pick = { id: 'graffiti', scheme: 'riot-light' };
  await undoStoredTheme(cases.form, pick, pick);
});
