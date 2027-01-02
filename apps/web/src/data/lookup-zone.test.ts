import { afterEach, expect, it } from 'vitest';
import { openDatabase } from './session';
import { FakeServer } from './testing';
import { relationalFixture, settle } from './testing/relational';
import type { DatabaseSession } from './types';
import { newId, type DatabaseSchema, type FieldMeta, type TableMeta } from '@riosoma/contracts';
import { SchemaModel } from './state';

const databaseId = newId('database');
const field = (name: string, spec: { type: string; options: Record<string, unknown> }) =>
  ({
    id: newId('field'),
    tableId: newId('table'),
    name,
    description: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...spec,
  }) as unknown as FieldMeta;
const date = (timeZone: string) => ({
  type: 'date',
  options: { format: 'iso', includeTime: true, timeFormat: '24h', timeZone },
});
const lookup = (name: string, targetFieldId: string, resultTimeZone?: string) =>
  field(name, {
    type: 'lookup',
    options: { linkFieldId: newId('field'), targetFieldId, resultType: 'datetime', resultTimeZone },
  });

it('gives a lookup the time zone its original field has now', () => {
  const start = field('Start', date('Asia/Tokyo'));
  const starts = lookup('Starts', start.id, 'Asia/Tokyo');
  const again = lookup('Again', starts.id, 'Asia/Tokyo');
  const hidden = lookup('Hidden', newId('field'), 'Europe/Paris');
  // The last lookup comes first, so the order they load in doesn't matter.
  const fields = [again, starts, hidden, start];
  const model = new SchemaModel({
    database: { id: databaseId },
    seq: 1,
    tables: [],
    fields,
    views: [],
    dashboards: [],
    automations: [],
    collaborators: [],
  } as unknown as DatabaseSchema);
  const zones = () =>
    [starts, again, hidden].map((item) => {
      const now = model.fields.get(item.id)!;
      return now.type === 'lookup' ? now.options.resultTimeZone : null;
    });
  const change = (timeZone: string) =>
    model.apply({
      kind: 'field.updated',
      field: { ...start, ...date(timeZone) } as FieldMeta,
      removedChoiceIds: [],
    });

  change('client');
  expect(zones()).toEqual([undefined, undefined, 'Europe/Paris']);
  change('America/New_York');
  expect(zones()).toEqual(['America/New_York', 'America/New_York', 'Europe/Paris']);
  // A lookup nothing changed for stays the same object, so nothing that reads it draws again.
  const before = model.fields.get(starts.id);
  change('America/New_York');
  expect(model.fields.get(starts.id)).toBe(before);

  // A table comes back from the trash with its fields as they are now.
  model.apply({
    kind: 'table.restored',
    table: { id: start.tableId } as TableMeta,
    fields: [{ ...start, ...date('Europe/Paris') } as FieldMeta],
    views: [],
  });
  expect(zones()).toEqual(['Europe/Paris', 'Europe/Paris', 'Europe/Paris']);
});

const sessions: DatabaseSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
});

it('reads rows again, here and in linked tables, when a date’s time zone changes', async () => {
  const server = new FakeServer();
  const f = relationalFixture(server);
  const [startId, startsId] = [newId('field'), newId('field')];
  server.remote(f.source.databaseId, [
    {
      kind: 'field.create',
      tableId: f.tableId,
      field: { id: startId, name: 'Start', type: 'date', options: { includeTime: true } },
    },
    {
      kind: 'field.create',
      tableId: f.source.tableId,
      field: {
        id: startsId,
        name: 'Starts',
        type: 'lookup',
        options: { linkFieldId: f.link.id, targetFieldId: startId },
      },
    },
  ]);
  const own = server.database(f.source.databaseId).schema.views.find((view) => view.tableId === f.tableId)!;
  server.remote(f.source.databaseId, [
    {
      kind: 'view.update',
      viewId: own.id,
      config: {
        filter: {
          conjunction: 'and',
          conditions: [{ id: 'c1', fieldId: startId, operator: 'isNotEmpty' }],
        },
      },
    },
  ]);
  const session = await openDatabase(f.source.databaseId, server.deps());
  sessions.push(session);
  session.openView(f.source.viewId);
  session.openView(own.id);
  await settle();
  const reads = (viewId: string) =>
    server.requests.filter(({ path }) => path.includes(`/api/views/${viewId}/rows`)).length;
  const change = async (more: { name?: string; timeZone?: string }) => {
    const before = [reads(f.source.viewId), reads(own.id)];
    const now = session.getSchema().fieldById.get(startId)! as Extract<FieldMeta, { type: 'date' }>;
    server.remoteChange(f.source.databaseId, {
      kind: 'field.updated',
      field: {
        ...now,
        name: more.name ?? now.name,
        options: { ...now.options, timeZone: more.timeZone ?? now.options.timeZone },
      },
      removedChoiceIds: [],
    });
    await settle();
    return [reads(f.source.viewId) > before[0]!, reads(own.id) > before[1]!];
  };
  expect(await change({ timeZone: 'Asia/Tokyo' })).toEqual([true, true]);
  // A new name changes nothing that was read.
  expect(await change({ name: 'Begins' })).toEqual([false, false]);
});
