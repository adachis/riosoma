import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REGISTRY,
  registerProvider,
  type ChatRequest,
  type ProviderConfig,
  type RegistryModel,
  type StreamPart,
} from '@riosoma/ai';
import { newId, type RioAsk, type RioBlock, type RioEvent } from '@riosoma/contracts';
import { ident, query, sql } from '@riosoma/db';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import { AccessScope } from '../data/access.js';
import { startServer, type ServerFixture } from '../test/fixture.js';
import { toolSpecs } from './tools.js';

let kit: TestPostgres;
let server: ServerFixture;
let replies: StreamPart[][];
let requests: ChatRequest[];
const listModels = vi.fn(async (_config: ProviderConfig) => [{ model: 'test-model', name: 'Test model' }]);
const registry: RegistryModel = {
  providerId: 'date-fixture',
  model: 'test-model',
  name: 'Test model',
  tiers: ['everyday'],
  price: { input: 2, output: 4 },
  contextTokens: 32_000,
  tools: true,
};

beforeAll(async () => {
  registerProvider({
    id: 'date-fixture',
    name: 'Date Fixture',
    local: false,
    listModels,
    async *stream(_config, request) {
      requests.push(structuredClone({ ...request, signal: undefined }));
      for (const part of replies.shift() ?? [
        { type: 'text', delta: 'Done' },
        { type: 'done', stop: 'end' },
      ])
        yield part;
    },
  });
  (REGISTRY as RegistryModel[]).push(registry);
  kit = await startTestPostgres();
  server = await startServer(kit, 'rio_dates');
}, 60_000);

afterAll(async () => {
  (REGISTRY as RegistryModel[]).splice(REGISTRY.indexOf(registry), 1);
  await server?.close();
  await kit?.stop();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

beforeEach(async () => {
  replies = [];
  requests = [];
  await send('PUT', '/api/ai/keys/date-fixture', { key: 'secret-key' });
  await send('PUT', '/api/ai/settings', {
    enabled: true,
    providers: [{ providerId: 'date-fixture' }],
    models: { everyday: { providerId: 'date-fixture', model: 'test-model' }, power: null },
    autonomy: 'previewBig',
    monthlyBudgetUsd: null,
  });
});

async function send(method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) {
  const response = await server.app.inject({
    method,
    url,
    headers: server.owner.headers,
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
  expect(response.statusCode, response.body).toBeLessThan(300);
  return response;
}

const call = (name: string, args: Record<string, unknown>): StreamPart[] => [
  { type: 'toolCall', call: { id: randomUUID(), name, arguments: args } },
  { type: 'done', stop: 'toolCalls' },
];

function parseEvents(body: string): RioEvent[] {
  return body
    .split('\n\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)) as RioEvent);
}

async function ask(
  text: string,
  context: RioAsk['context'],
  extra: Partial<Omit<RioAsk, 'text' | 'context'>> & { conversationId?: string } = {},
) {
  const id = extra.conversationId ?? (await send('POST', '/api/rio/conversations')).json<{ id: string }>().id;
  const response = await send('POST', `/api/rio/conversations/${id}/messages`, {
    text,
    context,
    locale: extra.locale ?? 'en-US',
    ...(extra.timeZone ? { timeZone: extra.timeZone } : {}),
    ...(extra.autonomy ? { autonomy: extra.autonomy } : {}),
  });
  const events = parseEvents(response.body);
  expect(
    events.filter((e) => e.type === 'error'),
    response.body,
  ).toEqual([]);
  return { id, events };
}

function toolResult(name: string): Record<string, unknown> {
  const msg = requests.at(-1)!.messages.find((m) => m.role === 'tool' && m.name === name);
  if (!msg) throw new Error(`Missing tool result for ${name}`);
  return JSON.parse(msg.content) as Record<string, unknown>;
}

async function createSalesTable() {
  const databaseId = newId('database');
  const tableId = newId('table');
  const ids = {
    databaseId,
    tableId,
    books: newId('choice'),
    games: newId('choice'),
    music: newId('choice'),
    title: newId('field'),
    amount: newId('field'),
    category: newId('field'),
    dueDate: newId('field'),
    dueClientTime: newId('field'),
    dueNyTime: newId('field'),
    window: newId('field'),
    created: newId('field'),
    formulaDate: newId('field'),
    formulaText: newId('field'),
    timeOnly: newId('field'),
    hiddenDate: newId('field'),
  };
  await send('POST', '/api/databases', {
    id: databaseId,
    name: 'Date test DB',
    table: {
      id: tableId,
      name: 'Sales',
      fields: [
        { id: ids.title, name: 'Title', type: 'text' },
        { id: ids.amount, name: 'Amount', type: 'number' },
        {
          id: ids.category,
          name: 'Category',
          type: 'singleSelect',
          options: {
            choices: [
              { id: ids.books, name: 'Books', color: 'blue' },
              { id: ids.games, name: 'Games', color: 'green' },
              { id: ids.music, name: 'Music', color: 'red' },
            ],
          },
        },
        { id: ids.dueDate, name: 'Order date', type: 'date' },
        {
          id: ids.dueClientTime,
          name: 'Viewer time',
          type: 'date',
          options: { includeTime: true, timeZone: 'client' },
        },
        {
          id: ids.dueNyTime,
          name: 'New York time',
          type: 'date',
          options: { includeTime: true, timeZone: 'America/New_York' },
        },
        { id: ids.window, name: 'Campaign window', type: 'dateRange' },
        { id: ids.created, name: 'Created at', type: 'createdTime' },
        {
          id: ids.formulaDate,
          name: 'Order copy',
          type: 'formula',
          options: { expression: '{Order date}' },
        },
        {
          id: ids.formulaText,
          name: 'Label',
          type: 'formula',
          options: { expression: '{Title} & "!"' },
        },
        { id: ids.timeOnly, name: 'Cutoff time', type: 'time' },
        { id: ids.hiddenDate, name: 'Secret date', type: 'date' },
      ],
      view: { id: newId('view'), name: 'Grid' },
    },
  });
  return ids;
}

async function addRows(
  databaseId: string,
  tableId: string,
  rows: Array<{ id?: string; values: Record<string, unknown> }>,
) {
  const res = await send('POST', `/api/databases/${databaseId}/commands`, {
    clientId: newId('client'),
    commands: [
      {
        id: newId('command'),
        groupId: newId('action'),
        kind: 'record.create',
        tableId,
        records: rows.map((row) => ({ id: row.id ?? newId('record'), values: row.values })),
      },
    ],
  });
  expect(res.json().results[0].status).toBe('applied');
}

describe('Rio date awareness and period filtering', () => {
  it('tells the model today’s date, weekday, and time zone, giving Kiritimati and Los Angeles different days at the same instant', async () => {
    const db = await createSalesTable();
    await addRows(db.databaseId, db.tableId, [
      {
        values: {
          [db.title]: 'May31',
          [db.dueDate]: '2026-05-31',
          [db.dueClientTime]: '2026-06-01T02:00:00Z',
        },
      },
      {
        values: {
          [db.title]: 'Jun01',
          [db.dueDate]: '2026-06-01',
          [db.dueClientTime]: '2026-06-01T02:00:00Z',
        },
      },
    ]);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-01T02:00:00Z'));

    replies.push(
      call('query_records', { tableId: db.tableId, dates: { field: 'Order date', period: 'today' } }),
    );
    await ask(
      'What is due today?',
      { databaseId: db.databaseId, tableId: db.tableId },
      { timeZone: 'Pacific/Kiritimati' },
    );
    const kiritimatiSystem = requests[0]!.messages[0]!.content as string;
    expect(kiritimatiSystem).toContain('2026-06-01');
    expect(kiritimatiSystem).toContain('Monday');
    expect(kiritimatiSystem).toContain('Pacific/Kiritimati');
    expect(toolResult('query_records')).toMatchObject({
      data: {
        records: [{ [db.title]: 'Jun01' }],
        dates: { field: 'Order date', from: '2026-06-01', to: '2026-06-01' },
      },
    });

    requests = [];
    replies.push(
      call('query_records', { tableId: db.tableId, dates: { field: 'Order date', period: 'today' } }),
    );
    await ask(
      'What is due today?',
      { databaseId: db.databaseId, tableId: db.tableId },
      { timeZone: 'America/Los_Angeles' },
    );
    const laSystem = requests[0]!.messages[0]!.content as string;
    expect(laSystem).toContain('2026-05-31');
    expect(laSystem).toContain('Sunday');
    expect(laSystem).toContain('America/Los_Angeles');
    expect(toolResult('query_records')).toMatchObject({
      data: {
        records: [{ [db.title]: 'May31' }],
        dates: { field: 'Order date', from: '2026-05-31', to: '2026-05-31' },
      },
    });

    // Falls back to UTC when timeZone is omitted.
    requests = [];
    replies.push(
      call('count_records', { tableId: db.tableId, dates: { field: 'Order date', period: 'today' } }),
    );
    await ask('How many today?', { databaseId: db.databaseId, tableId: db.tableId });
    const utcSystem = requests[0]!.messages[0]!.content as string;
    expect(utcSystem).toContain('2026-06-01');
    expect(utcSystem).toContain('Monday');
    expect(utcSystem).toContain('UTC');
    expect(toolResult('count_records')).toMatchObject({
      data: { count: 1, dates: { field: 'Order date', from: '2026-06-01', to: '2026-06-01' } },
    });
  });

  it('handles calendar edges: lastQuarter in Jan, lastMonth in Jan and on Mar 31, leap day, and Monday-start weeks matching dateBucket: week', async () => {
    const db = await createSalesTable();
    await addRows(db.databaseId, db.tableId, [
      { values: { [db.title]: 'BeforeQ4', [db.dueDate]: '2025-09-30', [db.amount]: 1 } },
      { values: { [db.title]: 'Q4Start', [db.dueDate]: '2025-10-01', [db.amount]: 2 } },
      { values: { [db.title]: 'Q4End', [db.dueDate]: '2025-12-31', [db.amount]: 3 } },
      { values: { [db.title]: 'Jan01', [db.dueDate]: '2026-01-01', [db.amount]: 4 } },
      { values: { [db.title]: 'Feb28_24', [db.dueDate]: '2024-02-28', [db.amount]: 5 } },
      { values: { [db.title]: 'Feb29_24', [db.dueDate]: '2024-02-29', [db.amount]: 6 } },
      { values: { [db.title]: 'Mar01_24', [db.dueDate]: '2024-03-01', [db.amount]: 7 } },
      { values: { [db.title]: 'Feb28_26', [db.dueDate]: '2026-02-28', [db.amount]: 8 } },
      { values: { [db.title]: 'SunBefore', [db.dueDate]: '2026-03-01', [db.amount]: 9 } },
      { values: { [db.title]: 'MonWeek', [db.dueDate]: '2026-03-02', [db.amount]: 10 } },
      { values: { [db.title]: 'SunWeek', [db.dueDate]: '2026-03-08', [db.amount]: 11 } },
      { values: { [db.title]: 'MonAfter', [db.dueDate]: '2026-03-09', [db.amount]: 12 } },
    ]);

    vi.useFakeTimers({ toFake: ['Date'] });
    const ctx = { databaseId: db.databaseId, tableId: db.tableId };

    // lastQuarter in January -> Oct 1 to Dec 31 of prior year
    vi.setSystemTime(new Date('2026-01-15T12:00:00Z'));
    replies.push(
      call('count_records', { tableId: db.tableId, dates: { field: 'Order date', period: 'lastQuarter' } }),
      call('count_records', { tableId: db.tableId, dates: { field: 'Order date', period: 'lastMonth' } }),
    );
    await ask('Last quarter and last month', ctx);
    const resultsJan = requests.at(-1)!.messages.filter((m) => m.role === 'tool');
    expect(JSON.parse(resultsJan[0]!.content)).toMatchObject({
      data: { count: 2, dates: { field: 'Order date', from: '2025-10-01', to: '2025-12-31' } },
    });
    expect(JSON.parse(resultsJan[1]!.content)).toMatchObject({
      data: { count: 1, dates: { field: 'Order date', from: '2025-12-01', to: '2025-12-31' } },
    });

    // lastMonth on March 31 in leap year 2024 vs non-leap year 2026, and leap day itself
    vi.setSystemTime(new Date('2024-03-31T12:00:00Z'));
    replies.push(
      call('count_records', { tableId: db.tableId, dates: { field: 'Order date', period: 'lastMonth' } }),
    );
    await ask('Last month on leap Mar 31', ctx);
    expect(toolResult('count_records')).toMatchObject({
      data: { count: 2, dates: { field: 'Order date', from: '2024-02-01', to: '2024-02-29' } },
    });

    vi.setSystemTime(new Date('2024-02-29T12:00:00Z'));
    replies.push(
      call('count_records', { tableId: db.tableId, dates: { field: 'Order date', period: 'today' } }),
    );
    await ask('Today on leap day', ctx);
    expect(toolResult('count_records')).toMatchObject({
      data: { count: 1, dates: { field: 'Order date', from: '2024-02-29', to: '2024-02-29' } },
    });

    vi.setSystemTime(new Date('2026-03-31T12:00:00Z'));
    replies.push(
      call('count_records', { tableId: db.tableId, dates: { field: 'Order date', period: 'lastMonth' } }),
    );
    await ask('Last month on 2026 Mar 31', ctx);
    expect(toolResult('count_records')).toMatchObject({
      data: { count: 1, dates: { field: 'Order date', from: '2026-02-01', to: '2026-02-28' } },
    });

    // lastWeek agrees with dateBucket: 'week' (Monday start) and survives US spring-forward DST (2026-03-08)
    vi.setSystemTime(new Date('2026-03-11T12:00:00Z'));
    replies.push(
      call('aggregate_records', {
        tableId: db.tableId,
        dates: { field: 'Order date', period: 'lastWeek' },
        groupBy: [{ field: 'Order date', dateBucket: 'week' }],
        measures: [{ fn: 'sum', field: 'Amount' }],
      }),
    );
    await ask('Last week totals', ctx, { timeZone: 'America/Los_Angeles' });
    expect(toolResult('aggregate_records')).toMatchObject({
      data: {
        dates: { field: 'Order date', from: '2026-03-02', to: '2026-03-08' },
        rows: [{ group: [expect.stringMatching(/^Mar 2\s*[–-]\s*8, 2026$/)], values: [21] }],
      },
    });
  });

  it('covers every named period and handles DST transitions without dropping or adding a day', async () => {
    const db = await createSalesTable();
    await addRows(db.databaseId, db.tableId, [
      { values: { [db.title]: 'MarStart', [db.dueClientTime]: '2026-03-01T08:00:00Z' } }, // 2026-03-01 00:00 PST
      { values: { [db.title]: 'DstDay', [db.dueClientTime]: '2026-03-08T10:00:00Z' } }, // 2026-03-08 03:00 PDT
      { values: { [db.title]: 'MarEnd', [db.dueClientTime]: '2026-04-01T06:59:59Z' } }, // 2026-03-31 23:59:59 PDT
      { values: { [db.title]: 'AprStart', [db.dueClientTime]: '2026-04-01T07:00:00Z' } }, // 2026-04-01 00:00 PDT
    ]);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-15T18:00:00Z'));

    const expected: Record<string, [string, string]> = {
      today: ['2026-03-15', '2026-03-15'],
      yesterday: ['2026-03-14', '2026-03-14'],
      thisWeek: ['2026-03-09', '2026-03-15'],
      lastWeek: ['2026-03-02', '2026-03-08'],
      thisMonth: ['2026-03-01', '2026-03-31'],
      lastMonth: ['2026-02-01', '2026-02-28'],
      thisQuarter: ['2026-01-01', '2026-03-31'],
      lastQuarter: ['2025-10-01', '2025-12-31'],
      thisYear: ['2026-01-01', '2026-12-31'],
      lastYear: ['2025-01-01', '2025-12-31'],
      monthToDate: ['2026-03-01', '2026-03-15'],
      quarterToDate: ['2026-01-01', '2026-03-15'],
      yearToDate: ['2026-01-01', '2026-03-15'],
    };
    for (const [period, [from, to]] of Object.entries(expected)) {
      replies.push(call('count_records', { tableId: db.tableId, dates: { field: 'Viewer time', period } }));
      await ask(
        `Check ${period}`,
        { databaseId: db.databaseId, tableId: db.tableId },
        { timeZone: 'America/Los_Angeles' },
      );
      const parsed = toolResult('count_records') as { data: { count: number; dates: unknown } };
      expect(parsed.data.dates, period).toEqual({ field: 'Viewer time', from, to });
      if (period === 'thisMonth') expect(parsed.data.count).toBe(3);
    }

    // lastDays crossing DST transition
    replies.push(
      call('count_records', {
        tableId: db.tableId,
        dates: { field: 'Viewer time', period: 'lastDays', days: 10 },
      }),
    );
    await ask(
      'Last 10 days',
      { databaseId: db.databaseId, tableId: db.tableId },
      { timeZone: 'America/Los_Angeles' },
    );
    expect(toolResult('count_records')).toMatchObject({
      data: { count: 1, dates: { field: 'Viewer time', from: '2026-03-06', to: '2026-03-15' } },
    });
  });

  it('supports date, datetime (client and fixed zone), createdTime, dateRange, and date formula fields, and refuses non-date fields', async () => {
    const db = await createSalesTable();
    const recIn = newId('record');
    const recOut = newId('record');
    await addRows(db.databaseId, db.tableId, [
      {
        id: recIn,
        values: {
          [db.title]: 'Inside',
          [db.dueDate]: '2026-04-01',
          [db.dueClientTime]: '2026-04-01T07:00:00Z', // 2026-04-01 00:00 PDT
          [db.dueNyTime]: '2026-04-01T04:00:00Z', // 2026-04-01 00:00 EDT
          [db.window]: { start: '2026-04-30', end: '2026-05-05' },
        },
      },
      {
        id: recOut,
        values: {
          [db.title]: 'Outside',
          [db.dueDate]: '2026-05-01',
          [db.dueClientTime]: '2026-04-01T06:59:59Z', // 2026-03-31 23:59:59 PDT
          [db.dueNyTime]: '2026-04-01T03:59:59Z', // 2026-03-31 23:59:59 EDT
          [db.window]: { start: '2026-05-01', end: '2026-05-02' },
        },
      },
    ]);
    await query(
      server.pool,
      sql`UPDATE ${ident(server.schemas.data, db.tableId)} SET __created_at = CASE WHEN __id = ${recIn} THEN '2026-04-30T23:59:59-07:00'::timestamptz ELSE '2026-05-01T00:00:00-07:00'::timestamptz END`,
    );

    const ctx = { databaseId: db.databaseId, tableId: db.tableId };
    for (const field of [
      'Order date',
      'Viewer time',
      'New York time',
      'Campaign window',
      'Created at',
      'Order copy',
    ]) {
      replies.push(
        call('query_records', {
          tableId: db.tableId,
          dates: { field, from: '2026-04-01', to: '2026-04-30' },
        }),
      );
      await ask(`Check ${field}`, ctx, { timeZone: 'America/Los_Angeles' });
      expect(toolResult('query_records'), field).toMatchObject({
        data: {
          records: [{ id: recIn }],
          dates: { field, from: '2026-04-01', to: '2026-04-30' },
        },
      });
    }

    for (const nonDate of ['Title', 'Cutoff time', 'Label']) {
      replies.push(
        call('count_records', { tableId: db.tableId, dates: { field: nonDate, period: 'today' } }),
      );
      await ask(`Bad field ${nonDate}`, ctx);
      expect(toolResult('count_records'), nonDate).toMatchObject({
        data: { error: { messageKey: 'data.dates.notDate' } },
      });
    }
  });

  it('refuses invalid date ranges, preserves match: any with views, and never leaks hidden fields', async () => {
    const db = await createSalesTable();
    await addRows(db.databaseId, db.tableId, [
      { values: { [db.title]: 'A', [db.category]: db.books, [db.dueDate]: '2026-04-10', [db.amount]: 10 } },
      { values: { [db.title]: 'B', [db.category]: db.games, [db.dueDate]: '2026-04-15', [db.amount]: 20 } },
      { values: { [db.title]: 'C', [db.category]: db.music, [db.dueDate]: '2026-04-20', [db.amount]: 30 } },
      { values: { [db.title]: 'D', [db.category]: db.books, [db.dueDate]: '2026-05-01', [db.amount]: 40 } },
    ]);

    const filteredViewId = newId('view');
    const createdView = await send('POST', `/api/databases/${db.databaseId}/commands`, {
      clientId: newId('client'),
      commands: [
        {
          id: newId('command'),
          groupId: newId('action'),
          kind: 'view.create',
          view: {
            id: filteredViewId,
            tableId: db.tableId,
            name: 'Under 25',
            type: 'grid',
            config: {
              filter: {
                conjunction: 'and',
                conditions: [{ id: 'v0', fieldId: db.amount, operator: 'lte', value: 25 }],
              },
            },
          },
        },
      ],
    });
    expect(createdView.json().results[0].status).toBe('applied');

    const ctx = { databaseId: db.databaseId, tableId: db.tableId };
    // from > to and period + range
    for (const bad of [
      { field: 'Order date', from: '2026-05-01', to: '2026-04-01' },
      { field: 'Order date', period: 'thisMonth', from: '2026-04-01' },
      { field: 'Order date' },
      { field: 'Order date', period: 'lastDays' },
    ]) {
      replies.push(call('count_records', { tableId: db.tableId, dates: bad }));
      await ask('Bad dates', ctx);
      expect(toolResult('count_records')).toMatchObject({
        data: { error: { code: 'validation_failed', message: expect.any(String) } },
      });
    }

    // match: 'any' with dates + view filter
    replies.push(
      call('count_records', {
        tableId: db.tableId,
        view: 'Under 25',
        match: 'any',
        where: [
          { field: 'Category', operator: 'is', value: 'Books' },
          { field: 'Category', operator: 'is', value: 'Music' },
        ],
        dates: { field: 'Order date', from: '2026-04-01', to: '2026-04-30' },
      }),
    );
    await ask('Books or Music in April under 25', ctx);
    expect(toolResult('count_records')).toMatchObject({
      data: { count: 1, dates: { field: 'Order date', from: '2026-04-01', to: '2026-04-30' } },
    });

    // Hidden field must not leak name or existence
    const original = AccessScope.prototype.visibleFields;
    vi.spyOn(AccessScope.prototype, 'visibleFields').mockImplementation(function (
      this: AccessScope,
      tableId,
      fields,
    ) {
      return original.call(this, tableId, fields).filter((f) => f.id !== db.hiddenDate);
    });
    replies.push(
      call('count_records', { tableId: db.tableId, dates: { field: 'Secret date', period: 'today' } }),
    );
    await ask('Count by secret date', ctx);
    const hiddenResult = toolResult('count_records');
    expect(hiddenResult).toMatchObject({ data: { error: { messageKey: 'data.field.unknown' } } });
    expect(JSON.stringify(hiddenResult)).not.toContain(db.hiddenDate);
    expect(
      (hiddenResult.data as { error: { params: { fields: string } } }).error.params.fields,
    ).not.toContain('Secret date');
  });

  it('refuses a condition that cannot apply instead of answering from every record', async () => {
    const db = await createSalesTable();
    await addRows(db.databaseId, db.tableId, [
      { values: { [db.title]: 'Old', [db.dueDate]: '2020-01-01', [db.amount]: 1 } },
      { values: { [db.title]: 'New', [db.dueDate]: '2026-04-15', [db.amount]: 2 } },
    ]);
    const ctx = { databaseId: db.databaseId, tableId: db.tableId };
    const wrong = [
      { field: 'Order date', operator: 'isWithin', value: 'last quarter' },
      { field: 'Order date', operator: 'isAfter', value: '2026-01-01' },
      { field: 'Amount', operator: 'gt', value: '1' },
      { field: 'Amount', operator: 'is', value: 1 },
      { field: 'Amount', operator: 'gt' },
    ];
    for (const name of ['query_records', 'count_records', 'aggregate_records'])
      for (const match of ['all', 'any'])
        for (const condition of wrong) {
          const about = `${name} ${match} ${JSON.stringify(condition)}`;
          replies.push(
            call(name, {
              tableId: db.tableId,
              match,
              where: [condition],
              dates: { field: 'Order date', period: 'yearToDate' },
              ...(name === 'aggregate_records' ? { measures: [{ fn: 'count' }] } : {}),
            }),
          );
          await ask('Which ones?', ctx);
          expect(toolResult(name), about).toMatchObject({
            data: {
              error: {
                messageKey: 'mcp.condition.invalid',
                message: expect.stringContaining('condition cannot apply'),
                params: { field: condition.field, operator: condition.operator },
              },
            },
          });
        }
    // A condition that fits still narrows the read.
    replies.push(
      call('count_records', {
        tableId: db.tableId,
        where: [{ field: 'Amount', operator: 'gt', value: 1 }],
      }),
    );
    await ask('Over one?', ctx);
    expect(toolResult('count_records')).toMatchObject({ data: { count: 1 } });
  });

  it('still answers, in UTC, when the browser names a time zone the server does not know', async () => {
    const db = await createSalesTable();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-01T02:00:00Z'));
    await ask('Hello', { databaseId: db.databaseId, tableId: db.tableId }, { timeZone: 'Etc/Unknown' });
    expect(requests[0]!.messages[0]!.content).toContain('Today: 2026-06-01 (Monday).  Time zone: UTC.');
  });

  it('gives exact SQL totals in aggregate_records with dates on more than 50 matching records', async () => {
    const db = await createSalesTable();
    const titles = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta'];
    const rows = [
      ...Array.from({ length: 65 }, (_, i) => ({
        values: {
          [db.title]: titles[i % titles.length]!,
          [db.amount]: (i % 7) + 1,
          [db.dueDate]: `2025-11-${String((i % 28) + 1).padStart(2, '0')}`,
        },
      })),
      ...Array.from({ length: 15 }, (_, i) => ({
        values: {
          [db.title]: titles[i % titles.length]!,
          [db.amount]: 1000,
          [db.dueDate]: `2026-01-${String((i % 20) + 1).padStart(2, '0')}`,
        },
      })),
    ];
    await addRows(db.databaseId, db.tableId, rows);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-02-10T12:00:00Z'));

    replies.push(
      call('aggregate_records', {
        tableId: db.tableId,
        dates: { field: 'Order date', period: 'lastQuarter' },
        groupBy: [{ field: 'Title' }],
        measures: [{ fn: 'sum', field: 'Amount' }],
        orderBy: { by: 'measure', measure: 0, direction: 'desc' },
        limit: 5,
      }),
    );
    await ask('Top 5 titles last quarter', { databaseId: db.databaseId, tableId: db.tableId });
    const sqlRows = (
      await query<{ title: string; total: number }>(
        server.pool,
        sql`SELECT ${ident(db.title)} AS title, sum(${ident(db.amount)})::double precision AS total
          FROM ${ident(server.schemas.data, db.tableId)}
          WHERE __deleted_at IS NULL AND ${ident(db.dueDate)} BETWEEN '2025-10-01'::date AND '2025-12-31'::date
          GROUP BY 1 ORDER BY 2 DESC, 1 ASC LIMIT 5`,
      )
    ).rows;
    expect(toolResult('aggregate_records')).toMatchObject({
      data: {
        dates: { field: 'Order date', from: '2025-10-01', to: '2025-12-31' },
        rows: sqlRows.map((row) => ({ group: [row.title], values: [row.total] })),
      },
    });
  });

  it('instructs Rio to use dates and state them, stops after ask_question without repeating, and sends receipts after plan apply', async () => {
    const db = await createSalesTable();
    const ctx = { databaseId: db.databaseId, tableId: db.tableId };
    expect(Buffer.byteLength(JSON.stringify(toolSpecs))).toBeLessThan(12_500);

    // 1. Prompt instructs Rio to use dates and state dates used, and not repeat ask_question
    replies.push(
      call('ask_question', { prompt: 'Which quarter?', options: ['This quarter', 'Last quarter'] }),
    );
    const qStream = await ask('Show top titles', ctx);
    const systemPrompt = requests[0]!.messages[0]!.content as string;
    expect(systemPrompt).toContain('dates');
    expect(systemPrompt).toMatch(/never.*undated/i);
    // ask_question should not trigger a second LLM round that repeats the question in text
    expect(requests).toHaveLength(1);
    expect(qStream.events.filter((e) => e.type === 'text')).toEqual([]);
    const askSpec = toolSpecs.find((t) => t.name === 'ask_question')!;
    expect(askSpec.description).toMatch(/not repeat/i);

    // 2. After applying a plan, the next turn sends a receipt (not a pending plan) in history
    requests = [];
    replies.push(
      call('propose_changes', {
        databaseId: db.databaseId,
        summary: 'Add a note field',
        steps: ['Add Notes field'],
        commands: [{ kind: 'field.create', tableId: db.tableId, field: { name: 'Notes', type: 'text' } }],
      }),
    );
    const first = await ask('Add a Notes field', ctx, { autonomy: 'ask' });
    const plan = first.events.find(
      (e): e is Extract<RioEvent, { type: 'block' }> => e.type === 'block' && e.block.kind === 'plan',
    )?.block as Extract<RioBlock, { kind: 'plan' }>;
    expect(plan).toBeDefined();
    await send('POST', `/api/rio/plans/${plan.planId}/apply`);

    requests = [];
    replies.push([
      { type: 'text', delta: 'It is applied.' },
      { type: 'done', stop: 'end' },
    ]);
    await ask('Is that done?', ctx, { conversationId: first.id });
    const historySent = requests[0]!.messages.map((m) => m.content).join('\n');
    expect(historySent).toContain('"kind":"receipt"');
    expect(historySent).not.toContain('"status":"pending"');
  });
});
