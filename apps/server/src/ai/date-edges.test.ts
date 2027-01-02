import { randomUUID } from 'node:crypto';
import {
  REGISTRY,
  registerProvider,
  type ChatRequest,
  type RegistryModel,
  type StreamPart,
} from '@riosoma/ai';
import {
  ClassificationRules,
  databaseTimeZone,
  newId,
  type AttachmentMeta,
  type CommandBatchResult,
  type RioEvent,
  type RioMessage,
  type Routine,
  type RoutineRun,
  type TokenCreated,
} from '@riosoma/contracts';
import { ident, query, sql } from '@riosoma/db';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { startServer, type ServerFixture } from '../test/fixture.js';

let postgres: TestPostgres;
let server: ServerFixture;
let calls: StreamPart[][];
let requests: ChatRequest[];
let token: TokenCreated;
let beforeProviderReply: (() => void) | undefined;
const model: RegistryModel = {
  providerId: 'edge-fixture',
  model: 'edge-fixture',
  name: 'Edge fixture',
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
      beforeProviderReply?.();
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
  server = await startServer(postgres, 'rio_date_edges', { routinesPollMs: 0 });
  await send('PUT', '/api/ai/keys/edge-fixture', { key: 'fixture-value' });
  await send('PUT', '/api/ai/settings', {
    enabled: true,
    providers: [{ providerId: model.providerId }],
    models: { everyday: { providerId: model.providerId, model: model.model }, power: null },
    autonomy: 'previewBig',
    monthlyBudgetUsd: null,
    routines: true,
    routineRunLimitUsd: 1,
  });
  token = (
    await send('POST', '/api/tokens', {
      name: 'Edge fixture',
      scopes: ['data.records:read'],
      databases: 'all',
    })
  ).json<TokenCreated>();
});

beforeEach(() => {
  calls = [];
  requests = [];
  beforeProviderReply = undefined;
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  (REGISTRY as RegistryModel[]).splice(REGISTRY.indexOf(model), 1);
  await server?.close();
  await postgres?.stop();
});

async function send(method: 'GET' | 'POST' | 'PUT', url: string, payload?: Record<string, unknown>) {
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
  await send('POST', '/api/databases', { id, name: 'Edge fixture', table: target });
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

async function ask(
  databaseId: string,
  tableId: string,
  timeZone: unknown = 'UTC',
  conversationId?: string,
  text = 'Edge fixture question',
) {
  const id = conversationId ?? (await send('POST', '/api/rio/conversations')).json<{ id: string }>().id;
  const response = await send('POST', `/api/rio/conversations/${id}/messages`, {
    text,
    context: { databaseId, tableId },
    locale: 'en-US',
    timeZone,
  });
  const events = response.body
    .split('\n\n')
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice(6)) as RioEvent);
  expect(events.at(-1), response.body).toEqual({ type: 'done' });
  return { id, events };
}

async function rio(
  databaseId: string,
  tableId: string,
  name: string,
  args: Record<string, unknown>,
  zone?: string,
) {
  calls.push([tool(name, { tableId, ...args }), { type: 'done', stop: 'toolCalls' }]);
  await ask(databaseId, tableId, zone);
  const message = requests.at(-1)?.messages.find((entry) => entry.role === 'tool' && entry.name === name);
  expect(message).toBeDefined();
  return JSON.parse(message!.content).data;
}

async function mcp(name: string, args: Record<string, unknown>) {
  const response = await server.app.inject({
    method: 'POST',
    url: '/mcp',
    headers: {
      authorization: `Bearer ${token.token}`,
      accept: 'application/json, text/event-stream',
    },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  expect(response.statusCode, response.body).toBe(200);
  const wire = response.json();
  expect(wire.error, response.body).toBeUndefined();
  return wire.result.structuredContent;
}

it('refuses a range on a lookup, where two dates outside it could pass for one inside', async () => {
  const label = field('Name', 'text');
  const sourceDate = field('Source date', 'date');
  const source = table('Source', [label, sourceDate]);
  const databaseId = await database(source);
  const targetLabel = field('Name', 'text');
  const target = table('Tasks', [targetLabel]);
  await command(databaseId, { kind: 'table.create', table: target });
  const link = field('Related', 'link', { linkedTableId: source.id });
  const lookup = field('Lookup date', 'lookup', { linkFieldId: link.id, targetFieldId: sourceDate.id });
  await command(databaseId, { kind: 'field.create', tableId: target.id, field: link });
  await command(databaseId, { kind: 'field.create', tableId: target.id, field: lookup });
  const [before, inside, after] = await rows(databaseId, source.id, [
    { [label.id]: 'before', [sourceDate.id]: '2026-02-28' },
    { [label.id]: 'inside', [sourceDate.id]: '2026-03-15' },
    { [label.id]: 'after', [sourceDate.id]: '2026-04-01' },
  ]);
  await rows(databaseId, target.id, [
    { [targetLabel.id]: 'no linked date in March', [link.id]: [before, after] },
    { [targetLabel.id]: 'linked date in March', [link.id]: [inside, after] },
  ]);
  const dates = { field: lookup.name, from: '2026-03-01', to: '2026-03-31' };
  const refused = { error: { messageKey: 'data.dates.several', params: { field: lookup.name } } };
  expect(await rio(databaseId, target.id, 'query_records', { dates })).toMatchObject(refused);
  expect(
    await rio(databaseId, target.id, 'aggregate_records', { dates, measures: [{ fn: 'count' }] }),
  ).toMatchObject(refused);
  expect(await mcp('count_records', { tableId: target.id, dates })).toMatchObject(refused);

  // One day, or one open end, asks a question that any one date can answer.
  for (const [from, to, count] of [
    ['2026-03-15', '2026-03-15', 1],
    ['2026-03-16', '2026-03-16', 0],
    ['2026-04-01', undefined, 2],
    [undefined, '2026-02-28', 1],
  ] as const)
    expect(
      await rio(databaseId, target.id, 'count_records', { dates: { field: lookup.name, from, to } }),
      `${from} to ${to}`,
    ).toMatchObject({ count });
});

it('takes a named period from the zone a field fixes for its own dates', async () => {
  const label = field('Name', 'text');
  const date = field('Fixed Tokyo', 'date', { includeTime: true, timeZone: 'Asia/Tokyo' });
  const target = table('Fixed zone', [label, date]);
  const databaseId = await database(target);
  await rows(databaseId, target.id, [
    { [label.id]: 'June 2 in Tokyo', [date.id]: '2026-06-02T14:59:59Z' },
    { [label.id]: 'June 3 in Tokyo', [date.id]: '2026-06-02T15:00:00Z' },
    { [label.id]: 'June 4 in Tokyo', [date.id]: '2026-06-03T15:00:00Z' },
  ]);
  vi.useFakeTimers({ toFake: ['Date'] });
  // June 2 for the viewer, and already June 3 in the field's own calendar.
  vi.setSystemTime(new Date('2026-06-02T18:00:00Z'));
  const result = await rio(databaseId, target.id, 'query_records', {
    dates: { field: date.name, period: 'today' },
  });
  expect({
    dates: result.dates,
    names: result.records.map((record: Record<string, unknown>) => record[label.id]),
  }).toEqual({
    dates: { field: date.name, from: '2026-06-03', to: '2026-06-03' },
    names: ['June 3 in Tokyo'],
  });
});

it('a viewer-zone datetime and creation time follow local midnight on a DST day', async () => {
  const label = field('Name', 'text');
  const date = field('Viewer datetime', 'date', { includeTime: true, timeZone: 'client' });
  const created = field('Creation time', 'createdTime');
  const formula = field('Copy of viewer datetime', 'formula', { expression: '{Viewer datetime}' });
  const target = table('Viewer zone', [label, date, created, formula]);
  const databaseId = await database(target);
  const moments = [
    ['before midnight', '2026-03-08T07:59:59Z'],
    ['start of day', '2026-03-08T08:00:00Z'],
    ['end of short day', '2026-03-09T06:59:59Z'],
    ['next midnight', '2026-03-09T07:00:00Z'],
  ] as const;
  const ids = await rows(
    databaseId,
    target.id,
    moments.map(([name, instant]) => ({ [label.id]: name, [date.id]: instant })),
  );
  for (const [index, [, moment]] of moments.entries()) {
    await query(
      server.pool,
      sql`UPDATE ${ident(server.schemas.data, target.id)}
      SET __created_at = ${moment}::timestamptz WHERE __id = ${ids[index]!}`,
    );
  }

  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-03-08T20:00:00Z'));
  for (const dateField of [date, created, formula]) {
    const result = await rio(
      databaseId,
      target.id,
      'query_records',
      {
        dates: { field: dateField.name, period: 'today' },
      },
      'America/Los_Angeles',
    );
    expect({
      dates: result.dates,
      names: result.records?.map((record: Record<string, unknown>) => record[label.id]),
    }).toEqual({
      dates: { field: dateField.name, from: '2026-03-08', to: '2026-03-08' },
      names: ['start of day', 'end of short day'],
    });
  }
});

it('where conditions still handle supported field values and refuse unusable ones', async () => {
  const label = field('Name', 'text');
  const done = field('Done', 'checkbox');
  const due = field('Due', 'date');
  const user = field('Person', 'user');
  const file = field('Attachment', 'attachment');
  const category = { id: newId('choice'), name: 'Target', color: 'blue' };
  const select = field('Select', 'singleSelect', { choices: [category] });
  const multiple = field('Multiple', 'multipleSelect', { choices: [category] });
  const formula = field('Formula', 'formula', { expression: '{Name} & "!"' });
  const target = table('Conditions', [label, done, due, user, file, select, multiple, formula]);
  const databaseId = await database(target);
  const linked = table('Linked', [field('Name', 'text')]);
  await command(databaseId, { kind: 'table.create', table: linked });
  const link = field('Link', 'link', { linkedTableId: linked.id });
  await command(databaseId, { kind: 'field.create', tableId: target.id, field: link });
  const [linkedId] = await rows(databaseId, linked.id, [{ [linked.fields[0]!.id]: 'Related row' }]);
  const upload = await server.app.inject({
    method: 'POST',
    url: `/api/tables/${target.id}/fields/${file.id}/files`,
    headers: { ...server.owner.headers, 'content-type': 'text/plain', 'x-file-name': 'edge-fixture.txt' },
    payload: Buffer.from('Edge fixture'),
  });
  expect(upload.statusCode, upload.body).toBe(200);
  await rows(databaseId, target.id, [
    {
      [label.id]: 'Selected',
      [done.id]: true,
      [due.id]: '2026-06-01',
      [user.id]: [server.owner.userId],
      [select.id]: category.id,
      [multiple.id]: [category.id],
      [link.id]: [linkedId],
      [file.id]: [upload.json<AttachmentMeta>().id],
    },
    { [label.id]: 'Other', [done.id]: false, [due.id]: '2026-05-31' },
  ]);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-06-01T12:00:00Z'));
  const good = [
    { field: select.name, operator: 'is', value: category.name },
    { field: multiple.name, operator: 'hasAllOf', value: [category.name] },
    { field: user.name, operator: 'hasAnyOf', value: [server.owner.userId] },
    { field: done.name, operator: 'is', value: false },
    { field: link.name, operator: 'contains', value: 'Related' },
    { field: link.name, operator: 'hasAnyOf', value: [linkedId] },
    { field: file.name, operator: 'contains', value: 'edge-fixture' },
    { field: file.name, operator: 'isEmpty' },
    { field: formula.name, operator: 'is', value: 'Selected!' },
    { field: due.name, operator: 'is', value: { mode: 'today' } },
  ];
  for (const condition of good) {
    expect(
      await rio(databaseId, target.id, 'count_records', { where: [condition] }),
      condition.field,
    ).toEqual({ count: 1 });
  }
  const bad = [
    { field: select.name, operator: 'is', value: '' },
    { field: multiple.name, operator: 'hasAllOf', value: [] },
    { field: user.name, operator: 'hasAnyOf', value: 'Owner' },
    { field: done.name, operator: 'is', value: 'false' },
    { field: link.name, operator: 'hasAnyOf', value: 'Related row' },
    { field: file.name, operator: 'contains', value: 3 },
    { field: formula.name, operator: 'gt', value: 3 },
    { field: due.name, operator: 'is', value: '2026-06-01' },
    { field: label.name, operator: 'is', value: '' },
  ];
  for (const condition of bad) {
    const messageKey = condition.field === select.name ? 'api.filter.unknownChoice' : 'mcp.condition.invalid';
    expect(
      await rio(databaseId, target.id, 'count_records', {
        match: 'any',
        where: [condition, { field: label.name, operator: 'is', value: 'Selected' }],
        dates: { field: due.name, period: 'today' },
      }),
      condition.field,
    ).toMatchObject({ error: { messageKey } });
  }
});

async function view(databaseId: string, tableId: string, name: string, conditions: unknown[]) {
  await command(databaseId, {
    kind: 'view.create',
    view: {
      id: newId('view'),
      tableId,
      name,
      type: 'grid',
      config: { filter: { conjunction: 'and', conditions } },
    },
  });
}

it('saved views still skip unfinished conditions alongside a valid select filter', async () => {
  const label = field('Name', 'text');
  const due = field('Due', 'date');
  const category = { id: newId('choice'), name: 'Target', color: 'blue' };
  const select = field('Status', 'singleSelect', { choices: [category] });
  const target = table('Saved views', [label, due, select]);
  const databaseId = await database(target);
  await rows(databaseId, target.id, [
    { [label.id]: 'Keep', [due.id]: '2026-06-01', [select.id]: category.id },
    { [label.id]: 'Drop', [due.id]: '2026-06-01' },
  ]);
  await view(databaseId, target.id, 'With unfinished conditions', [
    { id: 'unfinished-date', fieldId: due.id, operator: 'is' },
    { id: 'unfinished-text', fieldId: label.id, operator: 'is', value: '' },
    { id: 'unfinished-select', fieldId: select.id, operator: 'is' },
    { id: 'valid-select', fieldId: select.id, operator: 'is', value: category.id },
  ]);
  const args = {
    view: 'With unfinished conditions',
    dates: { field: due.name, from: '2026-06-01', to: '2026-06-01' },
  };
  expect(await rio(databaseId, target.id, 'count_records', args)).toMatchObject({ count: 1 });
  expect(await mcp('count_records', { ...args, tableId: target.id })).toMatchObject({ count: 1 });
});

it('reads a saved view’s relative dates in the viewer’s zone, as the grid does', async () => {
  const label = field('Name', 'text');
  const due = field('Due', 'date');
  const target = table('Existing view', [label, due]);
  const databaseId = await database(target);
  await rows(databaseId, target.id, [
    { [label.id]: 'May record', [due.id]: '2026-05-31' },
    { [label.id]: 'June record', [due.id]: '2026-06-01' },
  ]);
  await view(databaseId, target.id, 'Due today', [
    { id: 'due', fieldId: due.id, operator: 'is', value: { mode: 'today' } },
  ]);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-06-01T02:00:00Z'));
  const unzoned = await rio(databaseId, target.id, 'query_records', { view: 'Due today' });
  const browserZone = await rio(
    databaseId,
    target.id,
    'query_records',
    {
      view: 'Due today',
    },
    'America/Los_Angeles',
  );
  const names = (result: { records: Record<string, unknown>[] }) =>
    result.records.map((record) => record[label.id]);
  expect(names(unzoned)).toEqual(['June record']);
  expect(names(browserZone)).toEqual(['May record']);
});

it('provider-hidden names and values do not appear in dates or where errors', async () => {
  const label = field('Name', 'text');
  const hidden = field('Hidden date', 'date');
  const target = table('Policy boundary', [label, hidden]);
  const databaseId = await database(target);
  const privateDate = '1987-11-13';
  await rows(databaseId, target.id, [{ [label.id]: 'Visible', [hidden.id]: privateDate }]);
  const governance = async (action: Record<string, unknown>) => {
    const result = await send('POST', '/api/admin/governance/commands', {
      kind: 'governance.apply',
      id: newId('command'),
      action,
    });
    expect(result.json().status, result.body).toBe('applied');
  };
  await governance({
    kind: 'classification.labels',
    labels: [
      {
        id: 'no-provider',
        name: 'No provider',
        color: 'red',
        description: '',
        rules: ClassificationRules.parse({ noProviders: true }),
      },
    ],
  });
  await governance({
    kind: 'classification.assign',
    target: { kind: 'field', databaseId, fieldId: hidden.id },
    labelId: 'no-provider',
  });
  for (const reference of [hidden.id, hidden.name]) {
    const args = [
      { dates: { field: reference, period: 'today' } },
      { where: [{ field: reference, operator: 'is', value: { mode: 'today' } }] },
    ];
    for (const filter of args) {
      for (const result of [
        await rio(databaseId, target.id, 'count_records', filter),
        await mcp('count_records', { tableId: target.id, ...filter }),
      ]) {
        expect(result).toMatchObject({
          error: {
            messageKey: 'data.field.unknown',
            params: { field: reference },
          },
        });
        expect(JSON.stringify(result)).not.toContain(privateDate);
        expect(result.error.params.fields).not.toContain(hidden.name);
        if (reference === hidden.id) expect(JSON.stringify(result)).not.toContain(hidden.name);
      }
    }
  }
});

it('an ask_question batch cannot apply a sibling write before the answer', async () => {
  const label = field('Name', 'text');
  const target = table('Question batch', [label]);
  const databaseId = await database(target);
  const [recordId] = await rows(databaseId, target.id, [{ [label.id]: 'Original' }]);
  const prompt = 'Rename it?';
  calls.push([
    tool('ask_question', { prompt, options: ['Yes', 'No'] }),
    tool('propose_changes', {
      databaseId,
      summary: 'Rename row',
      steps: ['Rename row'],
      commands: [
        {
          kind: 'record.update',
          tableId: target.id,
          records: [{ id: recordId, values: { [label.id]: 'Renamed before answer' } }],
        },
      ],
    }),
    { type: 'usage', inputTokens: 100, outputTokens: 25 },
    { type: 'done', stop: 'toolCalls' },
  ]);
  const first = await ask(
    databaseId,
    target.id,
    'UTC',
    undefined,
    'Ask first, then rename it only if I say yes.',
  );
  expect(requests).toHaveLength(1);
  const saved = (await send('GET', `/api/rio/conversations/${first.id}`)).json<{ messages: RioMessage[] }>();
  const latest = saved.messages.at(-1)!;
  expect(first.events.find((event) => event.type === 'usage')).toMatchObject({
    usage: { inputTokens: 100, outputTokens: 25, costUsd: 0.0003 },
  });
  expect(latest.usage).toMatchObject({ inputTokens: 100, outputTokens: 25, costUsd: 0.0003 });
  await ask(databaseId, target.id, 'UTC', first.id, 'No');
  expect(requests[1]?.messages.findLast((item) => item.role === 'assistant')?.content).toContain(prompt);
  const values = await query<{ name: string }>(
    server.pool,
    sql`
    SELECT ${ident(label.id)} AS name FROM ${ident(server.schemas.data, target.id)} WHERE __id = ${recordId!}
  `,
  );
  expect({
    name: values.rows[0]!.name,
    clientBlocks: first.events.flatMap((event) => (event.type === 'block' ? [event.block.kind] : [])),
    savedBlocks: latest.blocks.map((block) => block.kind),
  }).toEqual({
    name: 'Original',
    clientBlocks: ['questions'],
    savedBlocks: ['questions'],
  });
});

it('bad RioAsk zones fall back to UTC and aggregate can explicitly override the conversation zone', async () => {
  const label = field('Name', 'text');
  const due = field('Due', 'date');
  const target = table('Overrides', [label, due]);
  const databaseId = await database(target);
  await rows(databaseId, target.id, [
    { [label.id]: 'May record', [due.id]: '2026-05-31' },
    { [label.id]: 'June record', [due.id]: '2026-06-01' },
    { [label.id]: 'June record 2', [due.id]: '2026-06-01' },
  ]);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-06-01T02:00:00Z'));
  for (const bad of ['Etc/Unknown', 5, '']) {
    await ask(databaseId, target.id, bad);
    expect(requests.at(-1)?.messages[0]?.content).toContain('Today: 2026-06-01 (Monday).  Time zone: UTC.');
  }
  const common = { dates: { field: due.name, period: 'today' }, measures: [{ fn: 'count' }] };
  expect(await rio(databaseId, target.id, 'aggregate_records', common, 'America/Los_Angeles')).toMatchObject({
    dates: { from: '2026-05-31', to: '2026-05-31' },
    rows: [{ values: [1] }],
  });
  expect(
    await rio(
      databaseId,
      target.id,
      'aggregate_records',
      { ...common, timeZone: 'UTC' },
      'America/Los_Angeles',
    ),
  ).toMatchObject({ dates: { from: '2026-06-01', to: '2026-06-01' }, rows: [{ values: [2] }] });
});

it('accepted time zone aliases give the same day in the prompt and the database', async () => {
  const label = field('Name', 'text');
  const due = field('Due time', 'date', { includeTime: true, timeZone: 'client' });
  const target = table('Zone alias', [label, due]);
  const databaseId = await database(target);
  await rows(databaseId, target.id, [
    { [label.id]: 'Before Los Angeles midnight', [due.id]: '2026-06-01T06:59:59Z' },
    { [label.id]: 'At Los Angeles midnight', [due.id]: '2026-06-01T07:00:00Z' },
    { [label.id]: 'An hour into the Los Angeles day', [due.id]: '2026-06-01T08:00:00Z' },
  ]);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-06-01T12:00:00Z'));
  expect(new Intl.DateTimeFormat('en-US', { timeZone: 'PST' }).resolvedOptions().timeZone).toBe(
    'America/Los_Angeles',
  );
  const result = await rio(
    databaseId,
    target.id,
    'query_records',
    {
      dates: { field: due.name, period: 'today' },
    },
    'PST',
  );
  expect({
    dates: result.dates,
    names: result.records?.map((record: Record<string, unknown>) => record[label.id]),
  }).toEqual({
    dates: { field: due.name, from: '2026-06-01', to: '2026-06-01' },
    names: ['At Los Angeles midnight', 'An hour into the Los Angeles day'],
  });
});

it('Rio today agrees with the date given to the model when the turn crosses midnight', async () => {
  const label = field('Name', 'text');
  const due = field('Due', 'date');
  const target = table('Turn over midnight', [label, due]);
  const databaseId = await database(target);
  await rows(databaseId, target.id, [
    { [label.id]: 'Before midnight', [due.id]: '2026-06-01' },
    { [label.id]: 'After midnight', [due.id]: '2026-06-02' },
  ]);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-06-02T06:59:59Z'));
  beforeProviderReply = () => vi.setSystemTime(new Date('2026-06-02T07:00:00Z'));
  const result = await rio(
    databaseId,
    target.id,
    'query_records',
    {
      dates: { field: due.name, period: 'today' },
    },
    'America/Los_Angeles',
  );
  expect(requests[0]?.messages[0]?.content).toContain('Today: 2026-06-01 (Monday).');
  expect({
    dates: result.dates,
    names: result.records?.map((record: Record<string, unknown>) => record[label.id]),
  }).toEqual({
    dates: { field: due.name, from: '2026-06-01', to: '2026-06-01' },
    names: ['Before midnight'],
  });
});

it('a routine uses its configured zone to count viewer-zone datetime rows', async () => {
  const label = field('Name', 'text');
  const due = field('Due time', 'date', { includeTime: true, timeZone: 'client' });
  const target = table('Routine time zone', [label, due]);
  const databaseId = await database(target);
  await rows(databaseId, target.id, [
    { [label.id]: 'Before midnight', [due.id]: '2026-06-01T06:59:59Z' },
    { [label.id]: 'At midnight', [due.id]: '2026-06-01T07:00:00Z' },
    { [label.id]: 'Later that day', [due.id]: '2026-06-02T06:59:59Z' },
    { [label.id]: 'Next midnight', [due.id]: '2026-06-02T07:00:00Z' },
  ]);
  const routine = (
    await send('POST', '/api/rio/routines', {
      name: 'Review routine',
      databaseId,
      instructions: 'Count the records due today.',
      plan: {
        summary: 'Count due records',
        steps: ['Count records'],
        reads: [target.id],
        writes: [],
        sends: [],
      },
      schedule: { kind: 'daily', at: '12:00' },
      timeZone: 'America/Los_Angeles',
      locale: 'en-US',
      costCapUsd: 0.5,
    })
  ).json<Routine>();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-06-02T01:00:00Z'));
  calls.push([
    tool('count_records', { tableId: target.id, dates: { field: due.name, period: 'today' } }),
    { type: 'done', stop: 'toolCalls' },
  ]);
  const queued = (await send('POST', `/api/rio/routines/${routine.id}/run`)).json<RoutineRun>();
  await server.ctx.routines!.drain();
  const runs = (await send('GET', `/api/rio/routines/${routine.id}/runs`)).json<RoutineRun[]>();
  expect(runs.find((run) => run.id === queued.id)).toBeDefined();
  const output = requests.at(-1)?.messages.findLast((message) => message.role === 'tool');
  expect(output).toBeDefined();
  expect(JSON.parse(output!.content)).toMatchObject({
    data: { count: 2, dates: { field: due.name, from: '2026-06-01', to: '2026-06-01' } },
  });
});

it('reads a bare offset as JavaScript does, though PostgreSQL takes its sign backwards', async () => {
  const label = field('Name', 'text');
  const due = field('Due time', 'date', { includeTime: true, timeZone: 'client' });
  const target = table('Offset zone', [label, due]);
  const databaseId = await database(target);
  await rows(databaseId, target.id, [
    { [label.id]: 'At 00:30 +02:00', [due.id]: '2026-06-01T22:30:00Z' },
    { [label.id]: 'At 23:30 +02:00', [due.id]: '2026-06-02T21:30:00Z' },
  ]);

  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-06-02T12:00:00Z'));

  const res = await rio(
    databaseId,
    target.id,
    'query_records',
    { dates: { field: due.name, period: 'today' } },
    '+02:00',
  );
  expect(res.dates).toEqual({ field: due.name, from: '2026-06-02', to: '2026-06-02' });
  expect(res.records.map((r: Record<string, unknown>) => r[label.id])).toEqual([
    'At 00:30 +02:00',
    'At 23:30 +02:00',
  ]);
});

it('follows daylight saving in a field fixed to a short zone name', async () => {
  const label = field('Name', 'text');
  const pst = field('PST time', 'date', { includeTime: true, timeZone: 'PST' });
  const target = table('PST field', [label, pst]);
  const databaseId = await database(target);
  await rows(databaseId, target.id, [
    { [label.id]: 'June 2 00:30 PDT', [pst.id]: '2026-06-02T07:30:00Z' },
    { [label.id]: 'June 3 00:30 PDT', [pst.id]: '2026-06-03T07:30:00Z' },
  ]);

  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-06-02T07:30:00Z'));

  const res = await rio(databaseId, target.id, 'query_records', {
    dates: { field: pst.name, period: 'today' },
  });
  expect(res.dates).toEqual({ field: pst.name, from: '2026-06-02', to: '2026-06-02' });
  expect(res.records.map((r: Record<string, unknown>) => r[label.id])).toEqual(['June 2 00:30 PDT']);
});

it('filters and groups a lookup’s times in the zone its target fixes', async () => {
  const ename = field('Name', 'text');
  const when = field('When', 'date', { includeTime: true, timeZone: 'Asia/Tokyo' });
  const events = table('Events', [ename, when]);
  const databaseId = await database(events);
  const tname = field('Name', 'text');
  const tasks = table('Tasks', [tname]);
  await command(databaseId, { kind: 'table.create', table: tasks });
  const link = field('Event', 'link', { linkedTableId: events.id });
  const lookup = field('Event when', 'lookup', { linkFieldId: link.id, targetFieldId: when.id });
  await command(databaseId, { kind: 'field.create', tableId: tasks.id, field: link });
  await command(databaseId, { kind: 'field.create', tableId: tasks.id, field: lookup });

  // 2026-06-02T16:00:00Z is 2026-06-03 01:00 in Tokyo, 2026-06-02 16:00 in UTC
  const [e1] = await rows(databaseId, events.id, [{ [ename.id]: 'E1', [when.id]: '2026-06-02T16:00:00Z' }]);
  await rows(databaseId, tasks.id, [{ [tname.id]: 'T1', [link.id]: [e1] }]);

  // 16:00 UTC on June 2 is already June 3 in Tokyo, whoever asks.
  for (const [day, expected] of [
    ['2026-06-02', []],
    ['2026-06-03', [{ group: ['Jun 3, 2026'], values: [1] }]],
  ] as const)
    expect(
      await rio(databaseId, tasks.id, 'aggregate_records', {
        dates: { field: lookup.name, from: day, to: day },
        groupBy: [{ field: lookup.name, dateBucket: 'day' }],
        measures: [{ fn: 'count' }],
      }),
      day,
    ).toMatchObject({ rows: expected });
});

it('gives PostgreSQL the same wall time as JavaScript for every way to write a zone', async () => {
  const zones = [
    'UTC',
    'America/Chicago',
    'Etc/GMT-2',
    '+02:00',
    '-08:00',
    '+05:30',
    'PST',
    'EST',
    'CET',
    'EST5EDT',
    'Japan',
  ];
  for (const instant of ['2026-01-15T23:45:00Z', '2026-07-15T23:45:00Z'])
    for (const zone of zones) {
      const result = await query<{ wall: string }>(
        server.pool,
        sql`SELECT to_char(${instant}::timestamptz AT TIME ZONE ${databaseTimeZone(zone)}, 'YYYY-MM-DD HH24:MI') AS wall`,
      );
      const wall = new Date(instant).toLocaleString('sv-SE', { timeZone: zone }).slice(0, 16);
      expect(result.rows[0]!.wall, `${zone} at ${instant}`).toBe(wall);
    }
});

it('tells a routine why a filter was refused, in words it can act on', async () => {
  const label = field('Name', 'text');
  const amount = field('Amount', 'number');
  const target = table('Routine refusals', [label, amount]);
  const databaseId = await database(target);
  const routine = (
    await send('POST', '/api/rio/routines', {
      name: 'Refusal routine',
      databaseId,
      instructions: 'Check records.',
      plan: { summary: 'Check', steps: ['Check'], reads: [target.id], writes: [], sends: [] },
      schedule: { kind: 'daily', at: '12:00' },
      timeZone: 'UTC',
      locale: 'en-US',
      costCapUsd: 0.5,
    })
  ).json<Routine>();

  calls.push([
    tool('count_records', {
      tableId: target.id,
      where: [{ field: 'Amount', operator: 'gt', value: '1' }],
    }),
    { type: 'done', stop: 'toolCalls' },
  ]);
  const queued = (await send('POST', `/api/rio/routines/${routine.id}/run`)).json<RoutineRun>();
  await server.ctx.routines!.drain();
  const runs = (await send('GET', `/api/rio/routines/${routine.id}/runs`)).json<RoutineRun[]>();
  expect(runs.find((r) => r.id === queued.id)).toBeDefined();
  const msg = requests.at(-1)?.messages.findLast((m) => m.role === 'tool');
  expect(msg).toBeDefined();
  expect(JSON.parse(msg!.content).data.error).toMatchObject({
    messageKey: 'mcp.condition.invalid',
    message: expect.stringContaining('cannot apply'),
  });
});

it('checks whether a choice is empty without asking which choice', async () => {
  const label = field('Name', 'text');
  const choice = { id: newId('choice'), name: 'Open', color: 'blue' };
  const status = field('Status', 'singleSelect', { choices: [choice] });
  const target = table('Select isEmpty', [label, status]);
  const databaseId = await database(target);
  await rows(databaseId, target.id, [{ [label.id]: 'R1' }]);

  expect(
    await rio(databaseId, target.id, 'aggregate_records', {
      where: [{ field: status.name, operator: 'isEmpty', value: '' }],
      measures: [{ fn: 'count' }],
    }),
  ).toMatchObject({
    rows: [{ group: [], values: [1] }],
  });
});
