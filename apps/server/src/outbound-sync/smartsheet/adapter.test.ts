import { describe, expect, it } from 'vitest';
import type {
  DestinationContext,
  MappedColumn,
  OutboundRequest,
  OutsideColumn,
  OutsideTable,
} from '../destination.js';
import { createSmartsheetDestination } from './adapter.js';
import { cellValue } from './columns.js';

const destination = {
  kind: 'smartsheet',
  region: 'eu',
  table: { id: null, name: 'Launches', url: null, created: true },
} as const;

function context(response: (request: OutboundRequest<unknown>) => unknown): DestinationContext {
  return {
    signal: AbortSignal.timeout(1000),
    http: {
      async send<T>(request: OutboundRequest<T>): Promise<T> {
        return request.schema.parse(response(request));
      },
    },
  };
}

describe('the Smartsheet destination', () => {
  it('creates a sheet with one text primary column and maps typed values', async () => {
    const adapter = createSmartsheetDestination();
    const ctx = context((request) => {
      if (request.path === '/workspaces') return { data: [{ id: 90, name: 'Work', accessLevel: 'ADMIN' }] };
      if (request.method === 'GET') {
        expect(request.path).toBe('/workspaces/90/children');
        return { data: [] };
      }
      expect(request.path).toBe('/workspaces/90/sheets');
      expect(request.body).toMatchObject({
        name: 'Launches',
        columns: [
          { title: 'Title', type: 'TEXT_NUMBER', primary: true },
          { title: 'Day', type: 'DATE' },
          { title: 'Tags', type: 'MULTI_PICKLIST', options: ['Red'] },
          { title: 'Email', type: 'CONTACT_LIST' },
          { title: 'Riosoma record ID', type: 'TEXT_NUMBER', description: '[riosoma:sync]' },
        ],
      });
      const body = request.body as { name: string; columns: object[] };
      return {
        resultCode: 0,
        result: {
          id: 100,
          name: body.name,
          columns: body.columns.map((column, index) => ({ id: index + 200, index, ...column })),
        },
      };
    });
    const made = await adapter.createTable(
      ctx,
      { ...destination, container: { kind: 'workspace', id: '90' } },
      [
        { fieldId: 'title', name: 'Title', kind: 'checkbox', primary: true },
        { fieldId: 'date', name: 'Day', kind: 'date', primary: false },
        {
          fieldId: 'tags',
          name: 'Tags',
          kind: 'multipleSelect',
          choices: [{ name: 'Red', color: 'red' }],
          primary: false,
        },
        { fieldId: 'email', name: 'Email', kind: 'email', primary: false },
        { fieldId: null, name: 'Riosoma record ID', kind: 'text', primary: false },
      ],
      { syncId: 'sync', since: null, taken: [] },
    );
    expect(made.id).toBe('100');
    expect(made.columns.map((column) => column.type)).toEqual([
      'TEXT_NUMBER',
      'DATE',
      'MULTI_PICKLIST',
      'CONTACT_LIST',
      'TEXT_NUMBER',
    ]);
  });

  it('writes scalar and object values in Smartsheet formats and clears empty cells', async () => {
    const adapter = createSmartsheetDestination();
    const column = (id: number, type: string): OutsideColumn => ({
      id: String(id),
      name: type,
      type,
      writable: true,
      primary: false,
    });
    const key = column(200, 'TEXT_NUMBER');
    const columns: MappedColumn[] = [
      column(201, 'DATE'),
      column(202, 'MULTI_PICKLIST'),
      column(203, 'CONTACT_LIST'),
      column(204, 'CHECKBOX'),
      column(205, 'DATE'),
      column(206, 'PICKLIST'),
    ].map((column) => ({ column, plan: null, write: 'typed' }));
    const table: OutsideTable = {
      id: '100',
      name: 'Launches',
      url: null,
      columns: [key, ...columns.map(({ column }) => column), column(207, 'TEXT_NUMBER')],
      insertMarkerColumn: column(207, 'TEXT_NUMBER'),
      rows: 0,
    };
    const ctx = context((request) => {
      expect(request).toMatchObject({ method: 'POST', path: '/sheets/100/rows', idempotent: false });
      expect(request.query?.get('allowPartialSuccess')).toBe('true');
      expect(request.body).toEqual([
        {
          toBottom: true,
          cells: [
            { columnId: 200, value: 'rec01' },
            { columnId: 207, value: 'row-insert-marker' },
            { columnId: 201, value: '2026-12-01' },
            { columnId: 202, objectValue: { objectType: 'MULTI_PICKLIST', values: ['Red', 'Blue'] } },
            { columnId: 203, value: 'person@example.com' },
            { columnId: 204, value: false },
            { columnId: 205, value: null },
            { columnId: 206, value: 'New option', strict: false },
          ],
        },
      ]);
      return {
        resultCode: 0,
        result: [
          {
            id: 500,
            cells: [
              { columnId: 200, value: 'rec01' },
              { columnId: 207, value: 'row-insert-marker' },
            ],
          },
        ],
      };
    });
    expect(
      await adapter.apply(ctx, destination, table, key, columns, {
        op: 'create',
        rows: [
          {
            recordId: 'rec01',
            insertMarker: 'row-insert-marker',
            cells: [
              { text: 'Dec 1, 2026', date: '2026-12-01' },
              { text: 'Red, Blue', choices: ['Red', 'Blue'] },
              { text: 'person@example.com' },
              { text: '', boolean: false },
              { text: '' },
              { text: 'New option', choices: ['New option'] },
            ],
          },
        ],
      }),
    ).toEqual([{ recordId: 'rec01', outcome: 'created', externalId: '500' }]);
  });

  it('restarts a paginated key read when the sheet version changes', async () => {
    const adapter = createSmartsheetDestination();
    const key: OutsideColumn = { id: '200', type: 'TEXT_NUMBER', name: 'Key', writable: true, primary: true };
    const table: OutsideTable = { id: '100', name: 'Launches', url: null, columns: [key], rows: 2 };
    const pages = [
      { page: '1', version: 1, id: 500, cells: [{ columnId: 200, value: 'stale' }] },
      { page: '2', version: 2, id: 501, cells: [] },
      { page: '1', version: 2, id: 502, cells: [{ columnId: 200, value: 'rec02' }] },
      { page: '2', version: 2, id: 501, cells: [] },
    ];
    const ctx = context((request) => {
      const { page, version, id, cells } = pages.shift()!;
      expect(request.query?.get('page')).toBe(page);
      expect(request.query?.get('columnIds')).toBe('200');
      return { version, totalRowCount: 2, rows: [{ id, cells }] };
    });

    const result = [];
    for await (const page of adapter.keys(ctx, destination, table, key)) result.push(...page);
    expect(result).toEqual([
      { externalId: '502', key: 'rec02' },
      { externalId: '501', key: '' },
    ]);
    expect(pages).toHaveLength(0);
  });
});

const key: OutsideColumn = {
  id: '10',
  name: 'Riosoma record ID',
  type: 'TEXT_NUMBER',
  primary: false,
  writable: true,
};

it('protects a manual child attached between row discovery and removal', async () => {
  const adapter = createSmartsheetDestination();
  const table: OutsideTable = { id: '20', name: 'Launches', url: null, rows: 1, columns: [key] };
  const rows: Array<{ id: number; parentId?: number; cells: Array<{ columnId: number; value: string }> }> = [
    { id: 21, cells: [{ columnId: 10, value: 'rec01234567890123' }] },
  ];
  const ctx = context((request) => {
    if (request.method === 'GET') return { version: rows.length, totalRowCount: rows.length, rows };
    expect(request.method).toBe('DELETE');
    expect(request.query?.get('ids')).toBe('21');
    rows.splice(0);
    return { resultCode: 0, result: [21] };
  });
  for await (const _page of adapter.keys(ctx, destination, table, key)) {
    rows.push({ id: 22, parentId: 21, cells: [] });
  }

  const result = await adapter.apply(ctx, destination, table, key, [], {
    op: 'remove',
    rows: [{ recordId: 'rec01234567890123', externalId: '21' }],
  });

  expect(rows.map((row) => row.id)).toEqual([21, 22]);
  expect(result).toMatchObject([
    { outcome: 'failed', problem: { messageKey: 'syncOut.smartsheet.manualRemoval' } },
  ]);
});

it.each([
  [10 ** 20, '100000000000000000000'],
  [-1.2345678901234566e25, '-12345678901234566000000000'],
  [2 ** 53 + 2, '9007199254740994'],
  [2 ** 53, 2 ** 53],
])('writes the exact value %s in the supported Smartsheet type', (number, value) => {
  expect(cellValue(key, 'typed', { text: 'Rounded display text', number })).toEqual({ columnId: 10, value });
});

it('adopts a sheet renamed after its create response was lost', async () => {
  const adapter = createSmartsheetDestination();
  const posts: string[] = [];
  const renamed = {
    id: 20,
    name: 'Renamed after creation',
    accessLevel: 'OWNER',
    columns: [{ id: 10, title: key.name, index: 0, type: key.type, description: '[riosoma:sync]' }],
  };
  const ctx = context((request) => {
    if (request.path.endsWith('/children')) return { data: [{ ...renamed, resourceType: 'sheet' }] };
    if (request.method === 'GET') return renamed;
    posts.push(request.path);
    return { resultCode: 0, result: { ...renamed, id: 30 } };
  });
  const recovered = await adapter.createTable(
    ctx,
    { ...destination, container: { kind: 'folder', id: '91' } },
    [{ fieldId: null, name: key.name, kind: 'text', primary: true }],
    { syncId: 'sync', since: null, taken: [], pending: true },
  );

  expect({ id: recovered.id, posts }).toEqual({ id: '20', posts: [] });
});

it('refuses sheet creation without a workspace or folder', async () => {
  const calls: string[] = [];
  const ctx = context((request) => {
    calls.push(request.path);
    return { pageNumber: 0, totalPages: 0, data: [] };
  });
  await expect(
    createSmartsheetDestination().createTable(ctx, destination, [], {
      syncId: 'sync',
      since: null,
      taken: [],
    }),
  ).rejects.toThrow('syncOut.smartsheet.containerRequired');
  expect(calls).toEqual([]);
});

it('refuses ambiguous sheet claims across container pages', async () => {
  const adapter = createSmartsheetDestination();
  const ctx = context((request) => {
    expect(request.method).toBe('GET');
    if (request.path.endsWith('/children')) {
      const second = request.query?.get('lastKey') === 'next';
      return {
        data: [{ id: second ? 22 : 21, name: 'Renamed', resourceType: 'sheet' }],
        lastKey: second ? null : 'next',
      };
    }
    return {
      id: Number(request.path.split('/').at(-1)),
      name: 'Renamed',
      accessLevel: 'OWNER',
      columns: [{ id: 10, title: key.name, index: 0, type: key.type, description: '[riosoma:sync]' }],
    };
  });
  await expect(
    adapter.createTable(ctx, { ...destination, container: { kind: 'folder', id: '91' } }, [], {
      syncId: 'sync',
      since: null,
      taken: [],
      pending: true,
    }),
  ).rejects.toThrow('syncOut.smartsheet.sheetOwnership');
});
