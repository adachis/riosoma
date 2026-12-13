import { SourceConnection, type SourceSelect } from '@riosoma/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db2Connector } from '../db2.js';
import { informixConnector } from '../informix.js';
import { teradataConnector } from '../teradata.js';
import type { ConnectorContext } from '../types.js';
import { driverProcess, type DriverColumn } from './process.js';
import type { InstalledKind } from './sql-connector.js';

vi.mock('./process.js', () => ({ driverProcess: vi.fn() }));

const id: DriverColumn = { name: 'id', type: 'INTEGER', nullable: false };
const name: DriverColumn = { name: 'name', type: 'VARCHAR', nullable: false };
const executed: string[] = [];
let metadata: DriverColumn[];

beforeEach(() => {
  executed.length = 0;
  metadata = [id];
  vi.mocked(driverProcess).mockResolvedValue({
    call: async <T>(action: string, data: Record<string, unknown> = {}) => {
      if (action === 'execute') executed.push(String(data.sql));
      return (action === 'execute' ? metadata : []) as T;
    },
    close: async () => undefined,
  });
});

function context(kind: InstalledKind = 'teradata'): ConnectorContext {
  return {
    connection: SourceConnection.parse({ kind, host: 'localhost', database: 'sample', user: 'reader' }),
    secrets: {},
  };
}

function query(sql: string): SourceSelect {
  return { kind: 'query', sql };
}

async function read(sql: string, names = ['id']) {
  for await (const _batch of teradataConnector.read(context(), query(sql), {
    columns: names,
    types: {},
    keyColumns: [],
    batchSize: 2,
  })) {
    // Drain the read so it sends its SELECT after describing the query.
  }
}

describe('Teradata query sorts', () => {
  it.each([
    { body: 'SELECT id FROM t', sort: 'id DESC', column: id, order: 'q.id DESC' },
    { body: 'SELECT id FROM t', sort: '1 DESC', column: id, order: '1 DESC' },
    { body: 'SELECT id * 2 AS x FROM t', sort: 'x DESC', column: { ...id, name: 'x' }, order: 'q.x DESC' },
    {
      body: 'SELECT id AS "item ""number""" FROM t',
      sort: '"item ""number""" DESC',
      column: { ...id, name: 'item "number"' },
      order: 'q."item ""number""" DESC',
    },
    {
      body: 'SELECT id FROM t -- comment ending the inner query',
      sort: '/* sort key */ id DESC -- tail',
      column: id,
      order: 'q.id DESC',
    },
    {
      body: 'SELECT id FROM t UNION ALL SELECT id FROM u',
      sort: 'id DESC',
      column: id,
      order: 'q.id DESC',
    },
  ])('previews $body sorted by $sort', async ({ body, sort, column, order }) => {
    metadata = [column];
    await teradataConnector.preview(context(), query(`${body}\nORDER BY ${sort}`), 2);
    const projection = `"${column.name.replaceAll('"', '""')}"`;
    expect(executed).toEqual([
      `SELECT * FROM (${body}\n) AS q WHERE 1=0`,
      `SELECT TOP 2 ${projection} FROM (${body}\n) AS q ORDER BY ${order}`,
    ]);
  });

  it('orders an unbounded read by a selected column even when the sync omits it', async () => {
    metadata = [id, name];
    await read('SELECT id, name FROM t ORDER BY id DESC, name ASC', ['name']);
    expect(executed).toEqual([
      'SELECT * FROM (SELECT id, name FROM t\n) AS q WHERE 1=0',
      'SELECT "name" FROM (SELECT id, name FROM t\n) AS q ORDER BY q.id DESC, q.name ASC',
    ]);
  });

  it('binds the ordinal to the saved query when the sync reorders its projection', async () => {
    metadata = [id, name];
    await read('SELECT id, name FROM t ORDER BY 2 DESC', ['name', 'id']);
    expect(executed.at(-1)).toBe(
      'SELECT "name", "id" FROM (SELECT id, name FROM t\n) AS q ORDER BY q."name" DESC',
    );
  });

  it('sorts an ordinal on its original numeric value before the text cast', async () => {
    metadata = [{ ...id, type: 'BIGINT' }];
    await teradataConnector.preview(context(), query('SELECT id FROM t ORDER BY 1 DESC'), 2);
    expect(executed.at(-1)).toBe(
      'SELECT TOP 2 CAST("id" AS VARCHAR(128)) AS "id" FROM (SELECT id FROM t\n) AS q ORDER BY q."id" DESC',
    );
  });

  it('preserves the row selection of an existing TOP and orders the outer preview', async () => {
    const sql = 'SELECT /* native limit */ TOP 3 id FROM t ORDER BY id DESC';
    await teradataConnector.preview(context(), query(sql), 2);
    expect(executed).toEqual([
      `SELECT * FROM (${sql}\n) AS q WHERE 1=0`,
      `SELECT TOP 2 "id" FROM (${sql}\n) AS q ORDER BY q.id DESC`,
    ]);
  });

  it('pairs arithmetic sorts with a bounded inner TOP for previews', async () => {
    await teradataConnector.preview(
      context(),
      query('/* header */ SELECT id FROM t ORDER BY id + 1 DESC'),
      2,
    );
    expect(executed).toEqual([
      'SELECT * FROM (/* header */ SELECT id FROM t\n) AS q WHERE 1=0',
      'SELECT "id" FROM (/* header */ SELECT TOP 2 id FROM t ORDER BY id + 1 DESC\n) AS q',
    ]);
  });

  it('keeps every row of an unbounded read with an arithmetic sort', async () => {
    await read('SELECT id FROM t ORDER BY id + 1 DESC');
    expect(executed).toEqual([
      'SELECT * FROM (SELECT id FROM t\n) AS q WHERE 1=0',
      'SELECT "id" FROM (SELECT TOP 100 PERCENT id FROM t ORDER BY id + 1 DESC\n) AS q',
    ]);
  });

  it('keeps a sort by an unselected column inside the bounded query', async () => {
    await teradataConnector.preview(context(), query('SELECT id FROM t ORDER BY name DESC'), 2);
    expect(executed.at(-1)).toBe('SELECT "id" FROM (SELECT TOP 2 id FROM t ORDER BY name DESC\n) AS q');
  });

  it.each([
    'SELECT DISTINCT id FROM t ORDER BY id + 1',
    'SELECT id FROM t ORDER BY ROW_NUMBER() OVER (ORDER BY id)',
    'SELECT id FROM t MINUS SELECT id FROM u ORDER BY id + 1',
    'SELECT id FROM t ORDER BY id DESC FETCH FIRST 3 ROWS ONLY',
    'SELECT TOP 3 id FROM t ORDER BY id + 1',
    'SELECT id FROM t ORDER BY 2 DESC',
  ])('refuses a preview whose sort cannot be preserved safely: %s', async (sql) => {
    await expect(teradataConnector.preview(context(), query(sql), 2)).rejects.toMatchObject({
      messageKey: 'sources.sync.teradataOrder',
    });
    expect(executed.every((statement) => statement.endsWith('WHERE 1=0'))).toBe(true);
  });

  it.each([
    '  SELECT id FROM t  ',
    'SELECT id FROM (SELECT TOP 3 id FROM t ORDER BY id DESC) AS nested',
    "SELECT 'it''s ORDER BY id' AS id FROM t",
    'SELECT id FROM t -- ORDER BY id DESC',
    'SELECT id FROM t /* ORDER BY id DESC */',
  ])('leaves the original query byte for byte when it has no top-level sort: %s', async (sql) => {
    await teradataConnector.preview(context(), query(sql), 2);
    expect(executed).toEqual([
      `SELECT * FROM (${sql}\n) AS q WHERE 1=0`,
      `SELECT TOP 2 "id" FROM (${sql}\n) AS q`,
    ]);
  });

  it.each(['SELECT id FROM t ORDER BY id; SELECT 1', 'SELECT id FROM t ORDER BY id;'])(
    'applies the existing statement guard before rewriting: %s',
    async (sql) => {
      await expect(teradataConnector.preview(context(), query(sql), 2)).rejects.toMatchObject({
        messageKey: 'sources.sync.read',
      });
      expect(executed).toEqual([]);
    },
  );

  it('leaves object previews unchanged', async () => {
    await teradataConnector.preview(
      context(),
      { kind: 'object', object: { schema: 'sample', name: 't' } },
      2,
    );
    expect(executed.slice(0, 2)).toEqual([
      'SELECT * FROM "sample"."t" WHERE 1=0',
      'SELECT TOP 2 "id" FROM "sample"."t"',
    ]);
  });
});

it('leaves Db2 query previews unchanged', async () => {
  const sql = 'SELECT id FROM t ORDER BY id DESC';
  await db2Connector.preview(context('db2'), query(sql), 2);
  expect(executed).toEqual([
    `SELECT * FROM (${sql}\n) AS q WHERE 1=0 FOR READ ONLY`,
    `SELECT "id" FROM (${sql}\n) AS q FETCH FIRST 2 ROWS ONLY FOR READ ONLY`,
  ]);
});

it('leaves Informix query previews unchanged', async () => {
  const sql = 'SELECT id FROM t ORDER BY id DESC';
  await informixConnector.preview(context('informix'), query(sql), 2);
  expect(executed).toEqual([
    'SET TRANSACTION READ ONLY',
    `SELECT * FROM (${sql}\n) AS q WHERE 1=0`,
    `SELECT FIRST 2 "id" FROM (${sql}\n) AS q`,
  ]);
});
