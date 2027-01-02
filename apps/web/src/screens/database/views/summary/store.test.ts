import { afterEach, expect, it, vi } from 'vitest';
import { FieldSpec, newId, type FieldMeta, type ViewAggregate } from '@riosoma/contracts';
import { openDatabase } from '../../../../data/session';
import { FakeServer } from '../../../../data/testing';
import { SUMMARY_REFRESH, SummaryStore } from './store';

const dispose: Array<() => void> = [];
afterEach(() => {
  for (const stop of dispose.splice(0)) stop();
});

it('refreshes chart and pivot summaries when a table read by a cross-table formula changes', async () => {
  const server = new FakeServer();
  const first = server.createDatabase(1);
  const secondTableId = newId('table');
  const secondPrimaryId = newId('field');
  const secondDateId = newId('field');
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
        view: { id: newId('view'), name: 'Grid' },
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

  const prevDelay = SUMMARY_REFRESH.delayMs;
  SUMMARY_REFRESH.delayMs = 0;
  try {
    let aggregateCalls = 0;
    const session = await openDatabase(
      first.databaseId,
      server.deps({
        http: async <T>(path: string, options?: Parameters<typeof server.http>[1]): Promise<T> => {
          if (path.endsWith('/aggregate')) {
            aggregateCalls++;
            const answer: ViewAggregate = {
              kind: 'chart',
              categories: [],
              series: [],
              capped: { categories: false, series: false },
            };
            return answer as T;
          }
          return server.http<T>(path, options);
        },
      }),
    );
    const store = new SummaryStore(session, first.viewId, first.tableId, 'UTC');
    dispose.push(store.retain(), () => session.close());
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
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(aggregateCalls).toBe(2);
  } finally {
    SUMMARY_REFRESH.delayMs = prevDelay;
  }
});
