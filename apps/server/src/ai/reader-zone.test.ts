import {
  colorRuleMatches,
  databaseTimeZone,
  newId,
  type CommandBatchResult,
  type DatabaseSchema,
  type LinkChoicesPage,
  type RioEvent,
  type RowsPage,
  type TokenCreated,
} from '@riosoma/contracts';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import {
  REGISTRY,
  registerProvider,
  type ChatRequest,
  type RegistryModel,
  type StreamPart,
} from '@riosoma/ai';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { demoSchema } from '../demo/metadata.js';
import { startServer, type ServerFixture } from '../test/fixture.js';

let postgres: TestPostgres;
let server: ServerFixture;
let calls: StreamPart[][];
let requests: ChatRequest[];
const model: RegistryModel = {
  providerId: 'reader-zone',
  model: 'reader-zone',
  name: 'Reader zone',
  tiers: ['everyday'],
  price: { input: 2, output: 4 },
  contextTokens: 32_000,
  tools: true,
};

beforeAll(async () => {
  registerProvider({
    id: model.providerId,
    name: model.name,
    local: false,
    async listModels() {
      return [{ model: model.model, name: model.name }];
    },
    async *stream(_config, request) {
      requests.push(structuredClone({ ...request, signal: undefined }));
      yield* (
        calls.shift() ?? [
          { type: 'text', delta: 'Finished.' },
          { type: 'done', stop: 'end' },
        ]
      );
    },
  });
  (REGISTRY as RegistryModel[]).push(model);
  postgres = await startTestPostgres();
  server = await startServer(postgres, 'rio_reader_zone', { routinesPollMs: 0 });
  await send('PUT', '/api/ai/keys/reader-zone', { key: 'fixture-value' });
  await send('PUT', '/api/ai/settings', {
    enabled: true,
    providers: [{ providerId: model.providerId }],
    models: { everyday: { providerId: model.providerId, model: model.model }, power: null },
    autonomy: 'previewBig',
    monthlyBudgetUsd: null,
    routines: true,
    routineRunLimitUsd: 1,
  });
}, 60_000);

beforeEach(() => {
  calls = [];
  requests = [];
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  (REGISTRY as RegistryModel[]).splice(REGISTRY.indexOf(model), 1);
  await server?.close();
  await postgres?.stop();
});

async function send(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH',
  url: string,
  payload?: Record<string, unknown>,
) {
  const result = await server.app.inject({ method, url, payload, headers: server.owner.headers });
  expect(result.statusCode, result.body).toBeLessThan(300);
  return result;
}

const field = (name: string, type: string, options?: Record<string, unknown>) => ({
  id: newId('field'),
  name,
  type,
  options,
});
const table = (name: string, fields: ReturnType<typeof field>[]) => ({
  id: newId('table'),
  name,
  fields,
  view: { id: newId('view'), name: 'Grid' },
});

async function database(target: ReturnType<typeof table>) {
  const id = newId('database');
  await send('POST', '/api/databases', { id, name: 'Review DB', table: target });
  return id;
}

async function command(databaseId: string, input: Record<string, unknown>) {
  const result = await send('POST', `/api/databases/${databaseId}/commands`, {
    clientId: newId('client'),
    commands: [{ id: newId('command'), groupId: newId('action'), ...input }],
  });
  expect(result.json<CommandBatchResult>().results[0]?.status, result.body).toBe('applied');
}

async function rows(databaseId: string, tableId: string, values: Record<string, unknown>[]) {
  const records = values.map((value) => ({ id: newId('record'), values: value }));
  await command(databaseId, { kind: 'record.create', tableId, records });
  return records.map((record) => record.id);
}

const tool = (name: string, args: Record<string, unknown>): StreamPart => ({
  type: 'toolCall',
  call: { id: randomUUID(), name, arguments: args },
});

async function rio(
  databaseId: string,
  tableId: string,
  name: string,
  args: Record<string, unknown>,
  zone?: string,
) {
  calls.push([tool(name, { tableId, ...args }), { type: 'done', stop: 'toolCalls' }]);
  const id = (await send('POST', '/api/rio/conversations')).json<{ id: string }>().id;
  const response = await send('POST', `/api/rio/conversations/${id}/messages`, {
    text: 'Look it up',
    context: { databaseId, tableId },
    locale: 'en-US',
    ...(zone ? { timeZone: zone } : {}),
  });
  const events = response.body
    .split('\n\n')
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice(6)) as RioEvent);
  expect(events.at(-1), response.body).toEqual({ type: 'done' });
  const message = requests.at(-1)?.messages.find((entry) => entry.role === 'tool' && entry.name === name);
  expect(message).toBeDefined();
  return JSON.parse(message!.content).data;
}

describe('the reader’s time zone', () => {
  it('reads every zone as JavaScript does', async () => {
    const names = [
      ...Intl.supportedValuesOf('timeZone'),
      ...['US/Pacific', 'GB', 'Japan', 'EST5EDT', 'PST', 'Europe/Kyiv', 'America/Nuuk', 'Etc/GMT+5'],
      ...['+05:30', '-03:00', 'Etc/UTC', 'america/new_york'],
    ];
    const moments = ['2023-01-15T12:00:00Z', '2023-07-15T12:00:00Z'];
    const { rows: read } = await server.pool.query<{ zone: string; at: string; wall: string }>(
      `SELECT zone.name AS zone, moment.at, to_char(moment.at::timestamptz AT TIME ZONE zone.reads,
          'YYYY-MM-DD HH24:MI') AS wall
        FROM unnest($1::text[], $2::text[]) AS zone(name, reads), unnest($3::text[]) AS moment(at)`,
      [names, names.map(databaseTimeZone), moments],
    );
    expect(read).toHaveLength(names.length * moments.length);
    const wrong = read.filter(
      ({ zone, at, wall }) =>
        new Date(at).toLocaleString('sv-SE', {
          timeZone: zone,
          dateStyle: 'short',
          timeStyle: 'short',
        }) !== wall,
    );
    expect(wrong).toEqual([]);
  });

  it('reads a zone JavaScript calls by an earlier name', async () => {
    const label = field('Name', 'text');
    const when = field('When', 'date', { includeTime: true, timeZone: 'client' });
    const t = table('Events', [label, when]);
    const db = await database(t);
    await rows(db, t.id, [{ [label.id]: 'E1', [when.id]: '2026-06-01T20:00:00Z' }]);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-01T20:00:00Z'));

    const res = await rio(
      db,
      t.id,
      'count_records',
      { dates: { field: when.name, period: 'today' } },
      'Asia/Calcutta',
    );
    expect(res).toEqual({ count: 1, dates: { field: when.name, from: '2026-06-02', to: '2026-06-02' } });
  });

  it('reaches a formula read through a lookup', async () => {
    const label = field('Name', 'text');
    const todayFormula = field('Today', 'formula', { expression: 'TODAY()', timeZone: 'client' });
    const source = table('Source', [label, todayFormula]);
    const db = await database(source);

    const tLabel = field('Task', 'text');
    const tasks = table('Tasks', [tLabel]);
    await command(db, { kind: 'table.create', table: tasks });
    const link = field('Source', 'link', { linkedTableId: source.id });
    const lookup = field('Lookup today', 'lookup', { linkFieldId: link.id, targetFieldId: todayFormula.id });
    await command(db, { kind: 'field.create', tableId: tasks.id, field: link });
    await command(db, { kind: 'field.create', tableId: tasks.id, field: lookup });

    const [s1] = await rows(db, source.id, [{ [label.id]: 'S1' }]);
    await rows(db, tasks.id, [{ [tLabel.id]: 'T1', [link.id]: [s1] }]);

    vi.useFakeTimers({ toFake: ['Date'] });
    // 2026-06-02T02:00:00Z is 2026-06-01 in America/Los_Angeles, 2026-06-02 in UTC.
    vi.setSystemTime(new Date('2026-06-02T02:00:00Z'));

    const counted = await rio(
      db,
      tasks.id,
      'count_records',
      { dates: { field: lookup.name, period: 'today' } },
      'America/Los_Angeles',
    );
    expect(counted).toEqual({
      count: 1,
      dates: { field: lookup.name, from: '2026-06-01', to: '2026-06-01' },
    });
  });

  it('reaches the filter of a lookup that totals group by', async () => {
    const ename = field('Name', 'text');
    const when = field('When', 'date', { includeTime: true, timeZone: 'client' });
    const events = table('Events', [ename, when]);
    const db = await database(events);

    const tname = field('Name', 'text');
    const tasks = table('Tasks', [tname]);
    await command(db, { kind: 'table.create', table: tasks });
    const link = field('Event', 'link', { linkedTableId: events.id });
    const lookup = field('Todays events', 'lookup', {
      linkFieldId: link.id,
      targetFieldId: ename.id,
      filter: {
        conjunction: 'and',
        conditions: [{ id: 'f1', fieldId: when.id, operator: 'is', value: { mode: 'today' } }],
      },
    });
    await command(db, { kind: 'field.create', tableId: tasks.id, field: link });
    await command(db, { kind: 'field.create', tableId: tasks.id, field: lookup });

    // At 2026-06-02T02:00:00Z (June 1 in LA, June 2 in UTC),
    // 2026-06-01T20:00:00Z is June 1 in LA (today) and June 1 in UTC (yesterday).
    const [e1] = await rows(db, events.id, [{ [ename.id]: 'E1', [when.id]: '2026-06-01T20:00:00Z' }]);
    await rows(db, tasks.id, [{ [tname.id]: 'T1', [link.id]: [e1] }]);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-02T02:00:00Z'));

    const res = await rio(
      db,
      tasks.id,
      'aggregate_records',
      { groupBy: [{ field: lookup.name }], measures: [{ fn: 'count' }] },
      'America/Los_Angeles',
    );
    expect(res.rows).toEqual([{ group: ['E1'], values: [1] }]);
  });

  it('reaches the filter of a lookup read through another lookup', async () => {
    const ename = field('Name', 'text');
    const when = field('When', 'date', { includeTime: true, timeZone: 'client' });
    const events = table('Events', [ename, when]);
    const db = await database(events);

    const mname = field('Name', 'text');
    const mid = table('Mid', [mname]);
    await command(db, { kind: 'table.create', table: mid });
    const link1 = field('Event', 'link', { linkedTableId: events.id });
    const lookup1 = field('Todays events', 'lookup', {
      linkFieldId: link1.id,
      targetFieldId: when.id,
      filter: {
        conjunction: 'and',
        conditions: [{ id: 'f1', fieldId: when.id, operator: 'is', value: { mode: 'today' } }],
      },
    });
    await command(db, { kind: 'field.create', tableId: mid.id, field: link1 });
    await command(db, { kind: 'field.create', tableId: mid.id, field: lookup1 });

    const tname = field('Name', 'text');
    const tasks = table('Tasks', [tname]);
    await command(db, { kind: 'table.create', table: tasks });
    const link2 = field('Mid', 'link', { linkedTableId: mid.id });
    const lookup2 = field('Task todays', 'lookup', { linkFieldId: link2.id, targetFieldId: lookup1.id });
    await command(db, { kind: 'field.create', tableId: tasks.id, field: link2 });
    await command(db, { kind: 'field.create', tableId: tasks.id, field: lookup2 });

    const [e1] = await rows(db, events.id, [{ [ename.id]: 'E1', [when.id]: '2026-06-01T20:00:00Z' }]);
    const [m1] = await rows(db, mid.id, [{ [mname.id]: 'M1', [link1.id]: [e1] }]);
    await rows(db, tasks.id, [{ [tname.id]: 'T1', [link2.id]: [m1] }]);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-02T02:00:00Z'));

    const res = await rio(
      db,
      tasks.id,
      'count_records',
      { dates: { field: lookup2.name, period: 'today' } },
      'America/Los_Angeles',
    );
    expect(res).toEqual({
      count: 1,
      dates: { field: lookup2.name, from: '2026-06-01', to: '2026-06-01' },
    });
  });

  it('places a formula’s day on a calendar', async () => {
    const label = field('Name', 'text');
    const todayF = field('Today', 'formula', { expression: 'TODAY()', timeZone: 'client' });
    const t = table('Cal', [label, todayF]);
    const db = await database(t);
    await rows(db, t.id, [{ [label.id]: 'C1' }]);
    const calViewId = newId('view');
    await command(db, {
      kind: 'view.create',
      view: {
        id: calViewId,
        tableId: t.id,
        name: 'Calendar',
        type: 'calendar',
        config: { calendar: { startFieldId: todayF.id } },
      },
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-02T02:00:00Z'));

    const res = await send(
      'GET',
      `/api/views/${calViewId}/rows?from=2026-06-01&to=2026-06-01&tz=America/Los_Angeles`,
    );
    expect(res.json().rows).toHaveLength(1);
  });

  it('reaches searches and groups of a formula and a lookup of it', async () => {
    const label = field('Name', 'text');
    const when = field('When', 'date', { includeTime: true, timeZone: 'client' });
    const hour = field('Hour', 'formula', { expression: 'HOUR({When}) + 100', timeZone: 'client' });
    const events = table('Events', [label, when, hour]);
    const db = await database(events);
    // An hour of 19 in Los Angeles the day before, and of 2 in UTC.
    const [event] = await rows(db, events.id, [{ [label.id]: 'E1', [when.id]: '2026-06-02T02:00:00Z' }]);
    const task = field('Task', 'text');
    const tasks = table('Tasks', [task]);
    await command(db, { kind: 'table.create', table: tasks });
    const link = field('Event', 'link', { linkedTableId: events.id });
    const hours = field('Hours', 'lookup', { linkFieldId: link.id, targetFieldId: hour.id });
    const latest = field('Latest', 'rollup', { linkFieldId: link.id, targetFieldId: hour.id, fn: 'max' });
    for (const added of [link, hours, latest])
      await command(db, { kind: 'field.create', tableId: tasks.id, field: added });
    await rows(db, tasks.id, [{ [task.id]: 'T1', [link.id]: [event] }]);
    const zone = 'America/Los_Angeles';

    for (const [viewId, searched] of [
      [events.view.id, hour],
      [tasks.view.id, hours],
      [tasks.view.id, latest],
    ] as const)
      for (const [text, found] of [
        ['119', 1],
        ['102', 0],
      ] as const) {
        const answer = await send('POST', `/api/views/${viewId}/search`, {
          query: text,
          fieldIds: [searched.id],
          tz: zone,
        });
        expect(answer.json().matches, `${searched.name} ${text}`).toHaveLength(found);
      }
    for (const grouped of [hours, latest]) {
      const answer = await rio(
        db,
        tasks.id,
        'aggregate_records',
        { groupBy: [{ field: grouped.name }], measures: [{ fn: 'count' }] },
        zone,
      );
      expect(JSON.stringify(answer.rows), grouped.name).toContain('119');
      const viewId = newId('view');
      await command(db, {
        kind: 'view.create',
        view: {
          id: viewId,
          tableId: tasks.id,
          name: `By ${grouped.name}`,
          type: 'grid',
          config: { groups: [{ fieldId: grouped.id, direction: 'asc' }] },
        },
      });
      const page = await send('GET', `/api/views/${viewId}/rows?offset=0&limit=10&tz=${zone}`);
      expect(JSON.stringify(page.json().groups), grouped.name).toContain('119');
    }
  });

  it('keeps each zone’s own order when a view sorts by a lookup', async () => {
    const label = field('Name', 'text');
    const when = field('When', 'date', { includeTime: true, timeZone: 'client' });
    const hour = field('Hour', 'formula', { expression: 'HOUR({When})', timeZone: 'client' });
    const events = table('Events', [label, when, hour]);
    const db = await database(events);
    const [early, late] = await rows(db, events.id, [
      { [label.id]: 'E1', [when.id]: '2026-06-02T02:00:00Z' },
      { [label.id]: 'E2', [when.id]: '2026-06-02T12:00:00Z' },
    ]);
    const task = field('Task', 'text');
    const tasks = table('Tasks', [task]);
    await command(db, { kind: 'table.create', table: tasks });
    const link = field('Event', 'link', { linkedTableId: events.id });
    const hours = field('Hours', 'lookup', { linkFieldId: link.id, targetFieldId: hour.id });
    const soon = field('Today', 'count', {
      linkFieldId: link.id,
      filter: {
        conjunction: 'and',
        conditions: [{ id: 'f1', fieldId: when.id, operator: 'is', value: { mode: 'today' } }],
      },
    });
    for (const added of [link, hours, soon])
      await command(db, { kind: 'field.create', tableId: tasks.id, field: added });
    const [first, second] = await rows(db, tasks.id, [
      { [task.id]: 'T1', [link.id]: [early] },
      { [task.id]: 'T2', [link.id]: [late] },
    ]);
    const order = async (sorted: { id: string }, direction: string, zone: string) => {
      const viewId = views.get(sorted.id) ?? newId('view');
      if (!views.has(sorted.id)) {
        views.set(sorted.id, viewId);
        await command(db, {
          kind: 'view.create',
          view: {
            id: viewId,
            tableId: tasks.id,
            name: sorted.id,
            type: 'grid',
            config: { sorts: [{ fieldId: sorted.id, direction }] },
          },
        });
      }
      const page = await send('GET', `/api/views/${viewId}/rows?offset=0&limit=10&tz=${zone}`);
      return page.json<{ rows: { id: string }[] }>().rows.map((row) => row.id);
    };
    const views = new Map<string, string>();
    // The two are at 2 and 12 in UTC, and at 19 the day before and 5 in Los Angeles.
    expect(await order(hours, 'asc', 'UTC')).toEqual([first, second]);
    expect(await order(hours, 'asc', 'America/Los_Angeles')).toEqual([second, first]);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-02T03:00:00Z'));
    expect(await order(soon, 'desc', 'America/Los_Angeles')).toEqual([first, second]);
    vi.setSystemTime(new Date('2026-06-02T13:00:00Z'));
    expect(await order(soon, 'desc', 'America/Los_Angeles')).toEqual([second, first]);
  });

  it('filters a formula that adds to a date', async () => {
    const label = field('Name', 'text');
    const due = field('Due', 'date');
    const plusOne = field('PlusOne', 'formula', {
      expression: 'DATEADD({Due}, 1, "day")',
      timeZone: 'client',
    });
    const t = table('Dates', [label, due, plusOne]);
    const db = await database(t);
    await rows(db, t.id, [{ [label.id]: 'D1', [due.id]: '2026-06-01' }]);

    const res = await rio(
      db,
      t.id,
      'count_records',
      { dates: { field: plusOne.name, from: '2026-06-02', to: '2026-06-02' } },
      'America/Los_Angeles',
    );
    expect(res).toEqual({
      count: 1,
      dates: { field: plusOne.name, from: '2026-06-02', to: '2026-06-02' },
    });
  });
});

describe('names and values read for someone', () => {
  const zone = 'America/Los_Angeles';
  const when = '2026-06-02T02:00:00Z'; // Seven in the evening in Los Angeles, and two in the morning in UTC.

  /** Tasks that link to events, whose names are the hour each one happens, in the reader's zone. */
  async function tasksOfEvents() {
    const start = field('Start', 'date', { includeTime: true, timeZone: 'client' });
    const hour = field('Hour', 'formula', { expression: 'HOUR({Start}) + 100', timeZone: 'client' });
    const events = table('Events', [hour, start]);
    const db = await database(events);
    const task = field('Task', 'text');
    const tasks = table('Tasks', [task]);
    await command(db, { kind: 'table.create', table: tasks });
    const link = field('Event', 'link', { linkedTableId: events.id });
    await command(db, { kind: 'field.create', tableId: tasks.id, field: link });
    const [event] = await rows(db, events.id, [{ [start.id]: when }]);
    const [first] = await rows(db, tasks.id, [{ [task.id]: 'Call', [link.id]: [event] }]);
    return { db, events, hour, start, tasks, task, link, event: event!, first: first! };
  }

  const page = async (viewId: string, tz: string) =>
    (await send('GET', `/api/views/${viewId}/rows?offset=0&limit=10&tz=${encodeURIComponent(tz)}`)).json<
      RowsPage & { snapshot: string }
    >();

  it('names linked records in it, in a view and everything made from one', async () => {
    const f = await tasksOfEvents();
    expect((await page(f.tasks.view.id, zone)).linked).toEqual({ [f.event]: '119' });
    expect((await page(f.tasks.view.id, 'UTC')).linked).toEqual({ [f.event]: '102' });

    const csv = `format=csv&locale=en-US&timeZone=${zone}`;
    expect((await send('GET', `/api/views/${f.tasks.view.id}/export?${csv}`)).body).toContain('Call,119');

    const share = `/api/views/${f.tasks.view.id}/shared-view`;
    const { linkId } = (await send('PUT', share)).json<{ linkId: string }>();
    await send('PATCH', share, { allowCopy: true });
    const shared = await send('GET', `/api/public/views/${linkId}/rows?offset=0&limit=10&tz=${zone}`);
    expect(Object.values(shared.json<RowsPage>().linked!)).toEqual(['119']);
    const copy = await send('GET', `/api/public/views/${linkId}/download?locale=en-US&timeZone=${zone}`);
    expect(copy.body).toContain('Call,119');

    const dashboardId = newId('dashboard');
    const tileId = 'tile_events';
    await command(f.db, {
      kind: 'dashboard.create',
      dashboard: {
        id: dashboardId,
        databaseId: f.db,
        name: 'Events',
        config: {
          tiles: [
            {
              id: tileId,
              kind: 'chart',
              title: 'By event',
              place: { x: 0, y: 0, w: 4, h: 3 },
              chart: 'bar',
              source: { tableId: f.tasks.id },
              groupBy: { fieldId: f.link.id, dateBucket: null },
              seriesBy: null,
              value: { fn: 'count', fieldId: null },
              sort: 'category',
              limit: 10,
            },
          ],
        },
      },
    });
    const chart = await send('POST', `/api/dashboards/${dashboardId}/data`, { timeZone: zone });
    expect(
      chart
        .json<{ tiles: Record<string, { categories: { label: string }[] }> }>()
        .tiles[tileId]!.categories.map(({ label }) => label),
    ).toEqual(['119']);
  });

  it('names records in it wherever one is read or picked alone', async () => {
    const f = await tasksOfEvents();
    const events = `/api/tables/${f.events.id}`;
    const record = await send('GET', `${events}/records/${f.event}?tz=${zone}`);
    expect(record.json<{ values: Record<string, unknown> }>().values[f.hour.id]).toBe(119);
    const names = await send('POST', `${events}/records/names`, { ids: [f.event], timeZone: zone });
    expect(names.json()).toEqual({ [f.event]: '119' });
    const found = await send('GET', `${events}/records/search?q=119&tz=${zone}`);
    expect(found.json()).toEqual([{ id: f.event, name: '119' }]);
    expect((await send('GET', `${events}/records/search?q=119`)).json()).toEqual([]);

    const choices = (
      await send('POST', `/api/fields/${f.link.id}/link-options`, { query: '119', timeZone: zone })
    ).json<{ records: { id: string; name: string; values: Record<string, unknown> }[] }>();
    expect(choices.records).toMatchObject([{ id: f.event, name: '119', values: { [f.hour.id]: 119 } }]);

    await rows(f.db, f.tasks.id, [{ [f.task.id]: 'Call', [f.link.id]: [f.event] }]);
    const duplicates = await send('POST', `/api/tables/${f.tasks.id}/duplicates`, {
      fields: [
        { fieldId: f.task.id, match: 'exact' },
        { fieldId: f.link.id, match: 'exact' },
      ],
      timeZone: zone,
    });
    expect(duplicates.json<{ linked: Record<string, string> }>().linked).toEqual({ [f.event]: '119' });

    await command(f.db, { kind: 'record.trash', tableId: f.events.id, recordIds: [f.event] });
    const trash = await send('GET', `${events}/trash/records?tz=${zone}`);
    expect(trash.json<{ records: { name: string }[] }>().records.map(({ name }) => name)).toEqual(['119']);
  });

  it('gives it to a formula only JavaScript reads', async () => {
    const f = await tasksOfEvents();
    const named = field('Named', 'formula', {
      expression: 'MID(ARRAYJOIN({Event}, ","), 1, 10)',
      timeZone: 'client',
    });
    await command(f.db, { kind: 'field.create', tableId: f.tasks.id, field: named });
    expect((await page(f.tasks.view.id, zone)).rows[0]!.values[named.id]).toBe('119');
  });

  it('writes and matches names in it when a field changes type', async () => {
    const f = await tasksOfEvents();
    const convert = (spec: Record<string, unknown>) =>
      command(f.db, { kind: 'field.convert', fieldId: f.link.id, to: spec, timeZone: zone });
    await convert({ type: 'text', options: {} });
    const written = (await page(f.tasks.view.id, zone)).rows[0]!.values[f.link.id];
    expect(written).toBe('119');
    await convert({ type: 'link', options: { linkedTableId: f.events.id } });
    expect((await page(f.tasks.view.id, zone)).rows[0]!.values[f.link.id]).toEqual([f.event]);
  });

  it('colors a lookup by the day in its own time zone, as filters do', async () => {
    const label = field('Name', 'text');
    const start = field('Start', 'date', { includeTime: true, timeZone: 'Asia/Tokyo' });
    const events = table('Events', [label, start]);
    const db = await database(events);
    const task = field('Task', 'text');
    const tasks = table('Tasks', [task]);
    await command(db, { kind: 'table.create', table: tasks });
    const link = field('Event', 'link', { linkedTableId: events.id });
    const starts = field('Starts', 'lookup', { linkFieldId: link.id, targetFieldId: start.id });
    await command(db, { kind: 'field.create', tableId: tasks.id, field: link });
    await command(db, { kind: 'field.create', tableId: tasks.id, field: starts });
    // Half past eleven at night in Tokyo, on what is still today in UTC.
    const [event] = await rows(db, events.id, [{ [start.id]: '2026-06-02T14:30:00Z' }]);
    await rows(db, tasks.id, [{ [link.id]: [event] }]);
    const condition = {
      id: 'c1',
      fieldId: starts.id,
      operator: 'is' as const,
      value: { mode: 'yesterday' as const },
    };
    await command(db, {
      kind: 'view.update',
      viewId: tasks.view.id,
      config: { filter: { conjunction: 'and', conditions: [condition] } },
    });

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-02T16:00:00Z'));
    const colored = async () => {
      const [row] = (await page(tasks.view.id, 'UTC')).rows;
      // The demo sends its visitors a copy of the schema, which has to color the same way.
      const { fields } = demoSchema(
        (await send('GET', `/api/databases/${db}/schema`)).json<DatabaseSchema>(),
      );
      const rule = { id: 'r1', target: 'record' as const, color: 'green' as const, name: 'Past', condition };
      return (
        row &&
        colorRuleMatches(rule, row, new Map(fields.map((item) => [item.id, item])), {
          timeZone: 'UTC',
          now: new Date(),
        })
      );
    };
    expect(await colored()).toBe(true);
    // Once the date follows each reader, the lookup does too.
    await command(db, {
      kind: 'field.update',
      fieldId: start.id,
      options: { includeTime: true, timeZone: 'client' },
    });
    expect(await colored()).toBeUndefined();
  });

  it('keeps an order until the day changes in the time zone a filter reads', async () => {
    const label = field('Name', 'text');
    const start = field('Start', 'date', { includeTime: true, timeZone: 'Asia/Tokyo' });
    const events = table('Events', [label, start]);
    const db = await database(events);
    await rows(db, events.id, [
      { [label.id]: 'June 2', [start.id]: '2026-06-02T14:00:00Z' },
      { [label.id]: 'June 3', [start.id]: '2026-06-02T15:30:00Z' },
    ]);
    const today = { id: 'f1', fieldId: start.id, operator: 'is', value: { mode: 'today' } };
    await command(db, {
      kind: 'view.update',
      viewId: events.view.id,
      config: { filter: { conjunction: 'and', conditions: [today] } },
    });
    const shown = async (at: string, tz: string) => {
      vi.setSystemTime(new Date(at));
      const read = await page(events.view.id, tz);
      return { names: read.rows.map((row) => row!.values[label.id]), snapshot: read.snapshot };
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    const before = await shown('2026-06-02T14:30:00Z', 'UTC');
    expect(before.names).toEqual(['June 2']);
    // The same day in Tokyo, for a reader anywhere.
    expect(await shown('2026-06-02T14:45:00Z', zone)).toEqual(before);
    // A new day in Tokyo, and the same one in UTC.
    expect((await shown('2026-06-02T16:00:00Z', 'UTC')).names).toEqual(['June 3']);
  });

  it('shares an order that no time zone changes, and keeps one that reads the day until it ends', async () => {
    const label = field('Name', 'text');
    const count = field('Count', 'number');
    const twice = field('Twice', 'formula', { expression: '{Count} * 2' });
    const numbers = table('Numbers', [label, count, twice]);
    const db = await database(numbers);
    await rows(db, numbers.id, [{ [label.id]: 'A', [count.id]: 5 }]);
    const order = async (tz: string) => (await page(numbers.view.id, tz)).snapshot;
    expect(await order(zone)).toBe(await order('UTC'));

    const add = (name: string, expression: string, timeZone: string) =>
      command(db, {
        kind: 'field.create',
        tableId: numbers.id,
        field: field(name, 'formula', { expression, timeZone }),
      });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-02T10:00:00Z'));
    await add('Tokyo day', 'TODAY()', 'Asia/Tokyo');
    const tokyo = await order('UTC');
    expect(await order(zone)).toBe(tokyo);
    vi.setSystemTime(new Date('2026-06-02T14:59:00Z'));
    expect(await order('UTC')).toBe(tokyo);
    vi.setSystemTime(new Date('2026-06-02T15:01:00Z'));
    expect(await order('UTC')).not.toBe(tokyo);

    // Text made from a date follows the reader, though the formula calls no date function.
    const start = field('Start', 'date', { includeTime: true, timeZone: 'client' });
    await command(db, { kind: 'field.create', tableId: numbers.id, field: start });
    await add('Words', '{Start} & ""', 'client');
    expect(await order(zone)).not.toBe(await order('UTC'));
  });

  it('reads a view whose formula leaves the years dates can hold', async () => {
    const label = field('Name', 'text');
    const day = field('Day', 'date');
    const dates = table('Dates', [label, day]);
    const db = await database(dates);
    await rows(db, dates.id, [{ [label.id]: 'Leap day', [day.id]: '2024-02-29' }]);
    const added = [
      'DATEADD({Day}, -4000, "year")',
      'DATEADD(DATEADD({Day}, -4000, "year"), -4000, "year")',
      'DATEADD({Day}, -6000, "year")',
      'DATEADD({Day}, 9000, "year")',
      'DATEADD({Day}, 100000, "week")',
      'DATEADD({Day}, 1000, "year")',
    ].map((expression, index) => field(`Moved ${index}`, 'formula', { expression, timeZone: 'UTC' }));
    for (const item of added) await command(db, { kind: 'field.create', tableId: dates.id, field: item });
    const row = (await page(dates.view.id, 'UTC')).rows[0]!;
    expect(added.map(({ id }) => row.values[id] ?? null)).toEqual([
      null,
      null,
      null,
      null,
      '3940-09-12T00:00:00.000Z',
      '3024-02-29T00:00:00.000Z',
    ]);
  });

  it('groups a lookup by its original field’s time zone as soon as that changes', async () => {
    const label = field('Name', 'text');
    const start = field('Start', 'date', { includeTime: true, timeZone: 'Asia/Tokyo' });
    const events = table('Events', [label, start]);
    const db = await database(events);
    const tasks = table('Tasks', [field('Task', 'text')]);
    await command(db, { kind: 'table.create', table: tasks });
    const link = field('Event', 'link', { linkedTableId: events.id });
    const starts = field('Starts', 'lookup', { linkFieldId: link.id, targetFieldId: start.id });
    await command(db, { kind: 'field.create', tableId: tasks.id, field: link });
    await command(db, { kind: 'field.create', tableId: tasks.id, field: starts });
    const [event] = await rows(db, events.id, [{ [start.id]: '2026-06-01T18:00:00Z' }]);
    await rows(db, tasks.id, [{ [link.id]: [event] }]);
    await command(db, {
      kind: 'view.update',
      viewId: tasks.view.id,
      config: { groups: [{ fieldId: starts.id, direction: 'asc', dateGranularity: 'day' }] },
    });
    const days = async () =>
      (await page(tasks.view.id, 'UTC')).groups?.map(({ values }) => values[starts.id]);
    expect(await days()).toEqual([['2026-06-02']]);
    await command(db, {
      kind: 'field.update',
      fieldId: start.id,
      options: { includeTime: true, timeZone: zone },
    });
    expect(await days()).toEqual([['2026-06-01']]);
  });

  it('names linked records at the moment the first page was read, on every page of a list', async () => {
    const today = field('Today', 'formula', { expression: 'TODAY()', dateFormat: 'iso', timeZone: 'UTC' });
    const days = table('Days', [today]);
    const db = await database(days);
    const own = field('Own', 'formula', { expression: 'TODAY()', dateFormat: 'iso', timeZone: 'UTC' });
    const items = table('Items', [own]);
    await command(db, { kind: 'table.create', table: items });
    const link = field('Day', 'link', { linkedTableId: days.id });
    await command(db, { kind: 'field.create', tableId: items.id, field: link });
    const [day] = await rows(db, days.id, [{}]);
    await rows(db, items.id, [{ [link.id]: [day] }, { [link.id]: [day] }]);
    const { token } = (
      await send('POST', '/api/tokens', { name: 'Pages', scopes: ['data.records:read'], databases: 'all' })
    ).json<TokenCreated>();
    vi.useFakeTimers({ toFake: ['Date'] });
    const common = 'pageSize=1&cellFormat=string&timeZone=UTC';
    for (const [url, next] of [
      [`/api/v1/tables/${items.id}/records?shape=airtable&${common}`, 'cursor'],
      [`/v0/${db}/${items.id}?userLocale=en-US&${common}`, 'offset'],
    ] as const) {
      const read = async (at: string, more = '') => {
        vi.setSystemTime(new Date(at));
        const response = await server.app.inject({
          url: `${url}${more}`,
          headers: { authorization: `Bearer ${token}` },
        });
        expect(response.statusCode, response.body).toBe(200);
        return response.json<{ records: { fields: Record<string, string> }[]; offset?: string }>();
      };
      const { offset } = await read('2026-06-01T23:59:59Z');
      const { records } = await read('2026-06-02T00:00:05Z', `&${next}=${encodeURIComponent(offset!)}`);
      expect(records[0]!.fields).toEqual({ Own: '2026-06-01', Day: '2026-06-01' });
    }
  });

  it('offers the records a link’s limit accepts, which are the same for every reader', async () => {
    const label = field('Name', 'text');
    const start = field('Start', 'date', { includeTime: true, timeZone: 'client' });
    const events = table('Events', [label, start]);
    const db = await database(events);
    const tasks = table('Tasks', [field('Task', 'text')]);
    await command(db, { kind: 'table.create', table: tasks });
    const today = { id: 'c1', fieldId: start.id, operator: 'is', value: { mode: 'today' } };
    const link = field('Event', 'link', {
      linkedTableId: events.id,
      filter: { conjunction: 'and', conditions: [today] },
    });
    await command(db, { kind: 'field.create', tableId: tasks.id, field: link });
    const [, second] = await rows(db, events.id, [
      { [label.id]: 'June 1', [start.id]: '2026-06-01T20:00:00Z' },
      { [label.id]: 'June 2', [start.id]: '2026-06-02T12:00:00Z' },
    ]);
    vi.useFakeTimers({ toFake: ['Date'] });
    // Still June 1 in Los Angeles.
    vi.setSystemTime(new Date(when));
    for (const timeZone of [zone, 'UTC']) {
      const choices = await send('POST', `/api/fields/${link.id}/link-options`, { query: '', timeZone });
      expect(choices.json<LinkChoicesPage>().records.map(({ id }) => id)).toEqual([second]);
    }
    await rows(db, tasks.id, [{ [link.id]: [second] }]);
  });

  it('counts a lookup of errors as empty in a filter, as color rules do', async () => {
    const amount = field('Amount', 'number');
    const share = field('Share', 'formula', { expression: '1 / {Amount}' });
    const sources = table('Sources', [amount, share]);
    const db = await database(sources);
    const tasks = table('Tasks', [field('Task', 'text')]);
    await command(db, { kind: 'table.create', table: tasks });
    const link = field('Source', 'link', { linkedTableId: sources.id });
    const shares = field('Shares', 'lookup', { linkFieldId: link.id, targetFieldId: share.id });
    await command(db, { kind: 'field.create', tableId: tasks.id, field: link });
    await command(db, { kind: 'field.create', tableId: tasks.id, field: shares });
    const [zero, two] = await rows(db, sources.id, [{ [amount.id]: 0 }, { [amount.id]: 2 }]);
    const made = await rows(db, tasks.id, [{ [link.id]: [zero] }, { [link.id]: [two] }, {}]);
    const { fields } = (await send('GET', `/api/databases/${db}/schema`)).json<DatabaseSchema>();
    const byId = new Map(fields.map((item) => [item.id, item]));
    const all = (await page(tasks.view.id, 'UTC')).rows;
    for (const operator of ['isEmpty', 'isNotEmpty'] as const) {
      const condition = { id: 'c1', fieldId: shares.id, operator };
      const rule = { id: 'r1', target: 'record' as const, color: 'red' as const, name: 'None', condition };
      const colored = all.filter((row) =>
        colorRuleMatches(rule, row!, byId, { timeZone: 'UTC', now: new Date() }),
      );
      await command(db, {
        kind: 'view.update',
        viewId: tasks.view.id,
        config: { filter: { conjunction: 'and', conditions: [condition] } },
      });
      const kept = (await page(tasks.view.id, 'UTC')).rows.map((row) => row!.id);
      expect(kept, operator).toEqual(operator === 'isEmpty' ? [made[0], made[2]] : [made[1]]);
      expect(
        colored.map((row) => row!.id),
        operator,
      ).toEqual(kept);
    }
  });

  it('groups by a date a formula reads out of text, wherever its offset puts it', async () => {
    const label = field('Name', 'text');
    const parsed = field('Parsed', 'formula', { expression: 'DATETIME_PARSE({Name})', timeZone: 'client' });
    const events = table('Events', [label, parsed]);
    const db = await database(events);
    const said = ['2026-06-02T12:00:00Z', '0001-01-01T00:00:00+01:00', '9999-12-31T23:30:00-02:00'];
    await rows(
      db,
      events.id,
      said.map((text) => ({ [label.id]: text })),
    );
    await command(db, {
      kind: 'view.update',
      viewId: events.view.id,
      config: { groups: [{ fieldId: parsed.id, direction: 'asc' }] },
    });
    for (const tz of ['UTC', 'Pacific/Kiritimati']) {
      const read = await page(events.view.id, tz);
      expect(read.groups?.map(({ count }) => count)).toEqual([1, 2]);
    }
  });
});
