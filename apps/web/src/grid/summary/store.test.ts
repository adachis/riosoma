import { afterEach, expect, it, vi } from 'vitest';
import { FieldSpec, newId, type FieldMeta, type ViewAggregate } from '@riosoma/contracts';
import { ApiError } from '../../api';
import { openDatabase } from '../../data/session';
import { FakeServer } from '../../data/testing';
import { GRID_SUMMARY_REFRESH, GridSummaryStore } from './store';

const dispose: Array<() => void> = [];
afterEach(() => {
  for (const stop of dispose.splice(0)) stop();
});

function pendingAggregate() {
  let resolve!: (answer: ViewAggregate) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<ViewAggregate>((answer, fail) => {
    resolve = answer;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function setup() {
  const server = new FakeServer();
  const fixture = server.createDatabase(1);
  const requests: Array<ReturnType<typeof pendingAggregate> & { signal: AbortSignal }> = [];
  const session = await openDatabase(
    fixture.databaseId,
    server.deps({
      http: <T>(path: string, options?: Parameters<typeof server.http>[1]): Promise<T> => {
        if (!path.endsWith('/aggregate')) return server.http<T>(path, options);
        const request = { ...pendingAggregate(), signal: options!.signal! };
        requests.push(request);
        return request.promise as Promise<T>;
      },
    }),
  );
  const store = new GridSummaryStore(session, fixture.viewId, fixture.tableId, 'UTC');
  const stop = store.start();
  dispose.push(stop, () => session.close());
  store.setKey('first');
  const ready: ViewAggregate = { kind: 'summary', records: 1, values: {} };
  requests[0]!.resolve(ready);
  await settle();
  expect(store.getSnapshot()).toEqual({ status: 'ready', data: ready, refreshing: false });
  return { store, requests, stop, ready };
}

/** Rejection handlers and the unhandled-rejection event both run before the next turn. */
async function settle() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

const aborts = [
  { browser: 'standard', error: () => new DOMException('The operation was aborted.', 'AbortError') },
  {
    browser: 'WebKit',
    error: () => new TypeError('Fetch API cannot load /aggregate due to access control checks.'),
  },
  { browser: 'Firefox', error: () => new TypeError('NetworkError when attempting to fetch resource.') },
];

it.each(aborts)('handles a pending refresh rejected during cleanup in $browser', async ({ error }) => {
  const { store, requests, stop } = await setup();
  store.setKey('refresh');
  const pending = requests[1]!;
  const before = store.getSnapshot();
  const unhandled: unknown[] = [];
  const capture = (error: unknown) => unhandled.push(error);
  process.on('unhandledRejection', capture);
  dispose.push(() => process.off('unhandledRejection', capture));
  stop();
  expect(pending.signal.aborted).toBe(true);
  pending.reject(error());
  await settle();
  expect(unhandled).toEqual([]);
  expect(store.getSnapshot()).toBe(before);
});

it.each(aborts)('keeps a superseded $browser rejection out of the current summary', async ({ error }) => {
  const { store, requests } = await setup();
  store.setKey('old refresh');
  store.setKey('new refresh');
  const old = requests[1]!;
  const current = requests[2]!;
  expect(old.signal.aborted).toBe(true);
  expect(current.signal.aborted).toBe(false);
  current.resolve({ kind: 'summary', records: 2, values: {} });
  await settle();
  const before = store.getSnapshot();
  old.reject(error());
  await settle();
  expect(store.getSnapshot()).toBe(before);
  expect(before).toEqual({
    status: 'ready',
    data: { kind: 'summary', records: 2, values: {} },
    refreshing: false,
  });
});

it.each([
  {
    error: new ApiError(503, { code: 'unavailable', messageKey: 'errors.offline', userFault: false }),
    messageKey: 'errors.offline',
  },
  { error: new TypeError('NetworkError when attempting to fetch resource.'), messageKey: 'errors.internal' },
])('reports a current request failure as $messageKey', async ({ error, messageKey }) => {
  const { store, requests } = await setup();
  store.setKey('refresh');
  expect(requests[1]!.signal.aborted).toBe(false);
  requests[1]!.reject(error);
  await settle();
  expect(store.getSnapshot()).toEqual({ status: 'error', messageKey });
});

it('refreshes grid totals when a field option changes in a table read by a cross-table formula', async () => {
  const server = new FakeServer();
  const first = server.createDatabase(1);
  const secondTableId = newId('table');
  const secondPrimaryId = newId('field');
  const secondDateId = newId('field');
  const secondViewId = newId('view');
  const thirdTableId = newId('table');
  const formulaId = newId('field');
  server.remote(first.databaseId, [
    {
      kind: 'table.create',
      table: {
        id: secondTableId,
        name: 'Events',
        fields: [
          { id: secondPrimaryId, name: 'Name', type: 'text' },
          {
            id: secondDateId,
            name: 'EventDate',
            type: 'date',
            options: { includeTime: true, timeZone: 'Asia/Tokyo' },
          },
        ],
        view: { id: secondViewId, name: 'Grid' },
      },
    },
    {
      kind: 'table.create',
      table: {
        id: thirdTableId,
        name: 'Unrelated',
        fields: [{ id: newId('field'), name: 'Name', type: 'text' }],
        view: { id: newId('view'), name: 'Grid' },
      },
    },
    {
      kind: 'field.create',
      tableId: first.tableId,
      field: {
        id: formulaId,
        name: 'CrossDay',
        ...FieldSpec.parse({
          type: 'formula',
          options: {
            expression: `XLOOKUP("x", ${secondTableId}[${secondPrimaryId}], ${secondTableId}[${secondDateId}])`,
            resultType: 'datetime',
          },
        }),
      },
    },
  ]);

  const prevDelay = GRID_SUMMARY_REFRESH.delayMs;
  GRID_SUMMARY_REFRESH.delayMs = 0;
  try {
    let aggregateCalls = 0;
    const session = await openDatabase(
      first.databaseId,
      server.deps({
        http: async <T>(path: string, options?: Parameters<typeof server.http>[1]): Promise<T> => {
          if (path.endsWith('/aggregate')) {
            aggregateCalls++;
            return { kind: 'summary', records: 0, values: {} } as T;
          }
          return server.http<T>(path, options);
        },
      }),
    );
    const store = new GridSummaryStore(session, first.viewId, first.tableId, 'UTC');
    dispose.push(store.start(), () => session.close());
    store.setKey('k1');
    await vi.waitFor(() => expect(aggregateCalls).toBe(1));

    const dateMeta = session.getSchema().fieldById.get(secondDateId)! as Extract<FieldMeta, { type: 'date' }>;
    server.remoteChange(first.databaseId, {
      kind: 'field.updated',
      field: {
        ...dateMeta,
        updatedAt: new Date(Date.now() + 1000).toISOString(),
        options: { ...dateMeta.options, timeZone: 'America/Los_Angeles' },
      },
      removedChoiceIds: [],
    });
    await vi.waitFor(() => expect(aggregateCalls).toBe(2));

    // A change on an unrelated table does not refresh this summary row.
    const unrelatedField = session.getSchema().fields.get(thirdTableId)![0]!;
    server.remoteChange(first.databaseId, {
      kind: 'field.updated',
      field: {
        ...unrelatedField,
        updatedAt: new Date(Date.now() + 2000).toISOString(),
        name: 'StillUnrelated',
      },
      removedChoiceIds: [],
    });
    await settle();
    expect(aggregateCalls).toBe(2);
  } finally {
    GRID_SUMMARY_REFRESH.delayMs = prevDelay;
  }
});
