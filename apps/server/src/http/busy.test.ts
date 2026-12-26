import { newId, type CommandBatchResult, type PublicFormLink } from '@riosoma/contracts';
import { ident, query, sql } from '@riosoma/db';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { issueTicket } from '../data/public-forms.js';
import { readFixture } from '../data/snapshots.test-helpers.js';
import { dropOnceSaved, failStatements } from '../test/failing-statements.js';
import { startServer, type ServerFixture } from '../test/fixture.js';

/** What each kind of request hears when the database is busy or its connection drops. */

let kit: TestPostgres;
let server: ServerFixture;
beforeAll(async () => {
  kit = await startTestPostgres();
  server = await startServer(kit, 'busy', { publicFormHourlyLimit: 100 });
}, 60_000);
afterAll(async () => {
  await server?.close();
  await kit?.stop();
});

const BUSY = { error: { code: 'unavailable', messageKey: 'errors.unavailable' } };
const UNSURE = { error: { code: 'internal', messageKey: 'errors.mayHaveSaved' } };
const BUG = { error: { code: 'internal', messageKey: 'errors.internal' } };
const locked = () => Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
/** What PostgreSQL says when a query is sent the wrong number of values. */
const miscounted = () =>
  Object.assign(new Error('bind message supplies 2 parameters, but statement requires 1'), { code: '08P01' });

const post = (url: string, payload: object, headers = server.owner.headers) =>
  server.app.inject({ method: 'POST', url, headers, payload });
const during = async <T>(restore: () => void, work: () => Promise<T>): Promise<T> => {
  try {
    return await work();
  } finally {
    restore();
  }
};

it('warns a form’s visitor when their answers were saved and the connection dropped', async () => {
  const read = await readFixture(server, [{ type: 'text' }]);
  const fieldId = read.fields[0]!.id;
  const viewId = newId('view');
  const created = await post(`/api/databases/${read.table.databaseId}/commands`, {
    clientId: newId('client'),
    commands: [
      {
        id: newId('command'),
        groupId: newId('action'),
        kind: 'view.create',
        view: {
          id: viewId,
          name: 'Form',
          tableId: read.table.id,
          type: 'form',
          config: {
            form: {
              title: 'Sign up',
              questions: [{ fieldId }],
              submitLabel: 'Send',
              thankYou: 'Thanks',
              allowAnother: true,
            },
          },
        },
      },
    ],
  });
  expect(created.json<CommandBatchResult>().results[0]!.status, created.body).toBe('applied');
  const shared = await server.app.inject({
    method: 'PUT',
    url: `/api/views/${viewId}/public-form`,
    headers: server.owner.headers,
  });
  expect(shared.statusCode, shared.body).toBe(200);
  const { formId } = shared.json<PublicFormLink>();
  const sent = await during(
    dropOnceSaved(server.pool, (text) => text.includes('INSERT INTO') && text.includes(read.table.id)),
    () =>
      server.app.inject({
        method: 'POST',
        url: `/api/public/forms/${formId}/submissions`,
        payload: {
          ticket: issueTicket(server.config.secretKey, formId, Date.now() - 3_000),
          values: { [fieldId]: 'Saved before the drop' },
        },
      }),
  );
  const saved = await query(
    server.pool,
    sql`SELECT __id FROM ${ident(server.schemas.data, read.table.id)} WHERE ${ident(read.fields[0]!.columnName)} = 'Saved before the drop'`,
  );
  expect(saved.rowCount).toBe(1);
  expect(sent.statusCode, sent.body).toBe(500);
  expect(sent.json()).toMatchObject(UNSURE);
});

it('says to try again when the app’s own command gets busy, since it sends the same ID again', async () => {
  const read = await readFixture(server, [{ type: 'text' }]);
  const payload = {
    clientId: newId('client'),
    commands: [
      {
        id: newId('command'),
        groupId: newId('action'),
        kind: 'record.create',
        tableId: read.table.id,
        records: [{ id: newId('record'), values: {} }],
      },
    ],
  };
  const url = `/api/databases/${read.table.databaseId}/commands`;
  const dropped = await during(
    dropOnceSaved(server.pool, (text) => text.includes('INSERT INTO') && text.includes(read.table.id)),
    () => post(url, payload),
  );
  expect(dropped.statusCode, dropped.body).toBe(503);
  expect(dropped.json()).toMatchObject(BUSY);
  const again = await post(url, payload);
  expect(again.json<CommandBatchResult>().results[0]!.status, again.body).toBe('duplicate');
  const saved = await query(
    server.pool,
    sql`SELECT __id FROM ${ident(server.schemas.data, read.table.id)} WHERE __id = ${payload.commands[0]!.records[0]!.id}`,
  );
  expect(saved.rowCount).toBe(1);
});

it('says to try again when a read that takes a body gets busy', async () => {
  const read = await readFixture(server, [{ type: 'text' }]);
  const records = await during(
    failStatements(server.pool, (text) => (text.includes(`"${read.table.id}"`) ? locked() : undefined)),
    () => post(`/api/tables/${read.table.id}/import/records`, { fieldIds: [read.fields[0]!.id] }),
  );
  expect(records.statusCode, records.body).toBe(503);
  expect(records.json()).toMatchObject(BUSY);
});

it('calls a bug a bug, not a busy server, when a command runs into it', async () => {
  const read = await readFixture(server, [{ type: 'text' }]);
  const schema = await during(
    failStatements(server.pool, (text) =>
      text.includes('SELECT') && text.includes('databases') ? miscounted() : undefined,
    ),
    () =>
      server.app.inject({
        url: `/api/databases/${read.table.databaseId}/schema`,
        headers: server.owner.headers,
      }),
  );
  expect(schema.statusCode, schema.body).toBe(500);
  expect(schema.json()).toMatchObject(BUG);
  const issued = await post('/api/tokens', {
    name: 'Busy',
    scopes: ['data.records:write'],
    databases: 'all',
  });
  const written = await during(
    failStatements(server.pool, (text) =>
      text.includes('INSERT INTO') && text.includes(read.table.id) ? miscounted() : undefined,
    ),
    () =>
      server.app.inject({
        method: 'POST',
        url: `/api/v1/tables/${read.table.id}/records`,
        headers: { authorization: `Bearer ${issued.json<{ token: string }>().token}` },
        payload: { records: [{ fields: { [read.fields[0]!.name]: 'Never saved' } }] },
      }),
  );
  expect(written.statusCode, written.body).toBe(500);
  expect(written.json()).toMatchObject(BUG);
});
