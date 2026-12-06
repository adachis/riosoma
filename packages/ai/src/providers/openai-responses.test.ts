import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  providerFor,
  ProviderError,
  REGISTRY,
  schemaOutput,
  type ChatRequest,
  type OutputSchema,
} from '../index.js';
import { PROVIDER_MESSAGE_KEYS } from './errors.js';
import {
  callsOf,
  collect,
  lastBody,
  startStub,
  stopOf,
  textOf,
  TOOL,
  type StubServer,
} from './harness.test-helpers.js';
import { OPENAI_BASE_URL } from './openai.js';

const provider = providerFor('openai');
const KEY = 'synthetic-provider-key';
const config = { apiKey: KEY };
const reasoningModels = REGISTRY.filter((entry) => entry.providerId === 'openai' && entry.tools);
const powerModel = reasoningModels.find((entry) => entry.tiers.includes('power'))!.model;
let stub: StubServer;

beforeAll(async () => {
  stub = await startStub();
});

beforeEach(() => {
  // Keep the real endpoint in the provider config and route its requests to a local socket.
  const localFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    expect(String(input)).toBe(`${OPENAI_BASE_URL}/responses`);
    return localFetch(`${stub.baseUrl}/v1/responses`, init);
  });
});

afterEach(() => {
  for (const { json } of stub.requests) {
    expect(json).toMatchObject({ stream: true, store: false });
    expect(json).not.toHaveProperty('previous_response_id');
    expect(json).not.toHaveProperty('reasoning_effort');
    expect(json).not.toHaveProperty('reasoning.effort', 'none');
  }
  stub.requests.length = 0;
  stub.handler = (_request, respond) => respond.json(500, { error: { message: 'No handler was set' } });
  vi.restoreAllMocks();
});

afterAll(async () => {
  await stub.stop();
});

function request(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return { model: powerModel, messages: [{ role: 'user', content: 'Hello' }], retries: 0, ...overrides };
}

function event(type: string, data: Record<string, unknown> = {}) {
  return { event: type, data: JSON.stringify({ type, ...data }) };
}

const usage = { input_tokens: 11, output_tokens: 7, output_tokens_details: { reasoning_tokens: 5 } };
const completed = event('response.completed', { response: { status: 'completed', usage } });

function outputText(delta: string) {
  return event('response.output_text.delta', { delta });
}

function functionCall(id: string, name: string, args = '') {
  return { type: 'function_call', id: `fc_${id}`, call_id: `call_${id}`, name, arguments: args };
}

function itemAdded(output_index: number, item: Record<string, unknown>) {
  return event('response.output_item.added', { output_index, item });
}

function itemDone(output_index: number, item: Record<string, unknown>) {
  return event('response.output_item.done', { output_index, item });
}

function argsDelta(output_index: number, item_id: string, delta: string) {
  return event('response.function_call_arguments.delta', { output_index, item_id, delta });
}

it.each(reasoningModels.map(({ model }) => model))(
  'streams text and usage for %s with reasoning',
  async (model) => {
    stub.handler = (_request, respond) =>
      respond.sse([
        event('response.created'),
        outputText('Hello'),
        event('response.future_event', { delta: 'Ignore this.' }),
        itemDone(0, { type: 'future_item', content: 'Ignore this, too.' }),
        outputText(', world'),
        completed,
      ]);
    const parts = await collect(
      provider.stream(
        { ...config, baseUrl: `${OPENAI_BASE_URL}/` },
        request({ model, temperature: 0.3, tools: [TOOL] }),
      ),
    );
    expect(parts).toEqual([
      { type: 'text', delta: 'Hello' },
      { type: 'text', delta: ', world' },
      { type: 'usage', inputTokens: 11, outputTokens: 7 },
      { type: 'done', stop: 'end' },
    ]);
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]).toMatchObject({
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    });
    expect(lastBody(stub)).toMatchObject({
      model,
      reasoning: { effort: 'low' },
      include: ['reasoning.encrypted_content'],
      tools: [{ type: 'function', ...TOOL, strict: false }],
      tool_choice: 'auto',
    });
    expect(lastBody(stub)).not.toHaveProperty('temperature');
    expect(lastBody(stub)).not.toHaveProperty('parallel_tool_calls');
    expect(provider.footprintModel?.(model)).toEqual({ provider: 'openai', model });
  },
);

it('sends the full conversation and encrypted reasoning back with the tool result', async () => {
  const callItem = functionCall('orders', TOOL.name);
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'encrypted fixture' };
  stub.handler = (_request, respond) =>
    respond.sse([
      outputText('Looking.'),
      itemAdded(1, { ...reasoning, encrypted_content: null }),
      itemDone(1, reasoning),
      itemAdded(2, callItem),
      argsDelta(2, 'fc_orders', '{"table'),
      argsDelta(2, 'fc_orders', 'Id":"tblOrders"}'),
      itemDone(2, { ...callItem, arguments: '{"tableId":"tblOrders"}' }),
      completed,
    ]);
  const first = request({
    messages: [
      { role: 'system', content: 'You are Rio.' },
      { role: 'user', content: 'How many orders are there?' },
    ],
    tools: [TOOL],
  });
  const parts = await collect(provider.stream(config, first));
  const [call] = callsOf(parts);
  expect(call).toMatchObject({ id: 'call_orders', name: TOOL.name, arguments: { tableId: 'tblOrders' } });
  expect(stopOf(parts)).toBe('toolCalls');
  stub.handler = (_request, respond) => respond.sse([outputText('There are 42 orders.'), completed]);
  const followup = await collect(
    provider.stream(config, {
      ...first,
      messages: [
        ...first.messages,
        { role: 'assistant', content: textOf(parts), toolCalls: [call!] },
        { role: 'tool', toolCallId: call!.id, name: call!.name, content: '{"count":42}' },
      ],
    }),
  );
  expect(textOf(followup)).toBe('There are 42 orders.');
  expect(stopOf(followup)).toBe('end');
  expect(stub.requests).toHaveLength(2);
  expect(lastBody(stub).input).toEqual([
    { role: 'developer', content: 'You are Rio.' },
    { role: 'user', content: 'How many orders are there?' },
    { role: 'assistant', content: 'Looking.' },
    reasoning,
    { type: 'function_call', call_id: 'call_orders', name: TOOL.name, arguments: '{"tableId":"tblOrders"}' },
    { type: 'function_call_output', call_id: 'call_orders', output: '{"count":42}' },
  ]);
});

it('keeps interleaved arguments separate and emits calls in output order', async () => {
  const first = functionCall('first', TOOL.name);
  const second = functionCall('second', TOOL.name);
  stub.handler = (_request, respond) =>
    respond.sse([
      itemAdded(2, second),
      argsDelta(2, 'fc_second', '{"tableId":'),
      itemAdded(1, first),
      argsDelta(1, 'fc_first', '{"tab'),
      argsDelta(2, 'fc_second', '"tbl2"}'),
      argsDelta(1, 'fc_first', 'leId":"tbl1"}'),
      itemDone(2, { ...second, arguments: undefined }),
      itemDone(1, { ...first, arguments: undefined }),
      completed,
    ]);
  const parts = await collect(provider.stream(config, request({ tools: [TOOL] })));
  expect(callsOf(parts)).toEqual([
    { id: 'call_first', name: TOOL.name, arguments: { tableId: 'tbl1' } },
    { id: 'call_second', name: TOOL.name, arguments: { tableId: 'tbl2' } },
  ]);
  expect(stopOf(parts)).toBe('toolCalls');
});

it.each([
  ['an empty terminal output', { status: 'completed', output: [], usage }],
  ['no terminal output field', { status: 'completed', usage }],
])('discards a buffered call with %s', async (_description, response) => {
  stub.handler = (_request, respond) =>
    respond.sse([
      itemAdded(0, functionCall('partial', TOOL.name)),
      argsDelta(0, 'fc_partial', '{}'),
      itemAdded(1, functionCall('added', TOOL.name, '{}')),
      event('response.completed', { response }),
    ]);
  for (const deferToolArguments of [false, true]) {
    expect(await collect(provider.stream(config, request({ tools: [TOOL], deferToolArguments })))).toEqual([
      { type: 'usage', inputTokens: 11, outputTokens: 7 },
      { type: 'done', stop: 'end' },
    ]);
  }
});

it('uses only the terminal output when it disagrees with completed items', async () => {
  const confirmed = functionCall('confirmed', TOOL.name, '{"tableId":"tblFinal"}');
  stub.handler = (_request, respond) =>
    respond.sse([
      itemDone(0, functionCall('omitted', TOOL.name, '{}')),
      itemDone(1, { ...confirmed, arguments: '{"tableId":"tblEarlier"}' }),
      event('response.completed', { response: { output: [confirmed], usage } }),
    ]);
  const parts = await collect(provider.stream(config, request({ tools: [TOOL] })));
  expect(callsOf(parts)).toEqual([
    { id: 'call_confirmed', name: TOOL.name, arguments: { tableId: 'tblFinal' } },
  ]);
  expect(stopOf(parts)).toBe('toolCalls');
});

it('offers only the forced tool and turns off parallel calls', async () => {
  const call = functionCall('orders', TOOL.name, '{"tableId":"tblOrders"}');
  stub.handler = (_request, respond) =>
    respond.sse([event('response.completed', { response: { output: [call], usage } })]);
  const parts = await collect(
    provider.stream(
      config,
      request({ tools: [TOOL, { ...TOOL, name: 'other_tool' }], toolChoice: { name: TOOL.name } }),
    ),
  );
  expect(callsOf(parts)).toEqual([
    { id: 'call_orders', name: TOOL.name, arguments: { tableId: 'tblOrders' } },
  ]);
  expect(lastBody(stub)).toMatchObject({
    tools: [{ type: 'function', ...TOOL }],
    tool_choice: { type: 'function', name: TOOL.name },
    parallel_tool_calls: false,
  });
});

it('returns structured output through the forced schema tool', async () => {
  const jsonSchema = {
    type: 'object',
    properties: { rows: { type: 'array', items: { type: 'integer' } } },
    required: ['rows'],
  };
  const schema: OutputSchema<unknown> = {
    jsonSchema,
    validate: vi.fn(() => ({ valid: true as const, data: { rows: [1, 2] } })),
  };
  const call = functionCall('schema', 'submit_output', '{"value":{"rows":[1,2]}}');
  stub.handler = (_request, respond) => respond.sse([itemDone(0, call), completed]);
  expect(await schemaOutput(provider, config, schema, request())).toMatchObject({
    ok: true,
    value: { rows: [1, 2] },
    usage: { inputTokens: 11, outputTokens: 7, reported: true },
  });
  expect(schema.validate).toHaveBeenCalledExactlyOnceWith({ rows: [1, 2] });
  expect(lastBody(stub)).toMatchObject({
    tools: [{ name: 'submit_output', parameters: { properties: { value: jsonSchema } } }],
    tool_choice: { type: 'function', name: 'submit_output' },
    parallel_tool_calls: false,
  });
});

it('sends inline images and PDFs with the user text', async () => {
  stub.handler = (_request, respond) => respond.sse([completed]);
  await collect(
    provider.stream(
      config,
      request({
        model: 'gpt-4o',
        temperature: 0.2,
        messages: [
          {
            role: 'user',
            content: 'Read these pages.',
            attachments: [
              { mediaType: 'image/png', data: 'aW1hZ2U=' },
              { mediaType: 'application/pdf', data: 'cGRm' },
            ],
          },
        ],
      }),
    ),
  );
  expect(lastBody(stub)).toMatchObject({
    temperature: 0.2,
    input: [
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'Read these pages.' },
          { type: 'input_image', detail: 'auto', image_url: 'data:image/png;base64,aW1hZ2U=' },
          { type: 'input_file', filename: 'document.pdf', file_data: 'data:application/pdf;base64,cGRm' },
        ],
      },
    ],
  });
  expect(lastBody(stub)).not.toHaveProperty('reasoning');
});

it('reports the output limit before usage and discards unfinished tool arguments', async () => {
  stub.handler = (_request, respond) =>
    respond.sse([
      outputText('Partly.'),
      itemAdded(1, functionCall('partial', TOOL.name, '{broken')),
      event('response.incomplete', {
        response: { incomplete_details: { reason: 'max_output_tokens' }, usage },
      }),
    ]);
  expect(await collect(provider.stream(config, request({ maxOutputTokens: 100 })))).toEqual([
    { type: 'text', delta: 'Partly.' },
    { type: 'outputLimit' },
    { type: 'usage', inputTokens: 11, outputTokens: 7 },
    { type: 'done', stop: 'length' },
  ]);
  expect(lastBody(stub).max_output_tokens).toBe(100);
});

it.each([
  event('response.incomplete', { response: { incomplete_details: { reason: 'content_filter' }, usage } }),
  event('response.completed', {
    response: { output: [{ type: 'message', content: [{ type: 'refusal' }] }], usage },
  }),
])('maps filtering and refusals to a filtered stop', async (terminal) => {
  stub.handler = (_request, respond) => respond.sse([terminal]);
  expect(stopOf(await collect(provider.stream(config, request())))).toBe('filtered');
});

const REFUSAL = 'I cannot help with that request.';

function refusalItem(refusal: string = REFUSAL) {
  return { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal }] };
}

it('streams refusal deltas as the reply and keeps the filtered stop', async () => {
  stub.handler = (_request, respond) =>
    respond.sse([
      event('response.refusal.delta', { output_index: 0, content_index: 0, delta: REFUSAL }),
      event('response.refusal.done', { output_index: 0, content_index: 0, refusal: REFUSAL }),
      event('response.completed', { response: { output: [refusalItem()], usage } }),
    ]);
  const parts = await collect(provider.stream(config, request()));
  expect(textOf(parts)).toBe(REFUSAL);
  expect(stopOf(parts)).toBe('filtered');
});

it('keeps output text and appends a refusal that arrives after it', async () => {
  stub.handler = (_request, respond) =>
    respond.sse([
      outputText('Here is what I can say. '),
      event('response.refusal.delta', { output_index: 1, content_index: 0, delta: REFUSAL }),
      event('response.refusal.done', { output_index: 1, content_index: 0, refusal: REFUSAL }),
      event('response.completed', {
        response: {
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'Here is what I can say. ' }],
            },
            refusalItem(),
          ],
          usage,
        },
      }),
    ]);
  const parts = await collect(provider.stream(config, request()));
  expect(textOf(parts)).toBe(`Here is what I can say. ${REFUSAL}`);
  expect(stopOf(parts)).toBe('filtered');
});

it('shows the refusal words from a terminal refusal item when no deltas streamed', async () => {
  stub.handler = (_request, respond) =>
    respond.sse([event('response.completed', { response: { output: [refusalItem()], usage } })]);
  const parts = await collect(provider.stream(config, request()));
  expect(textOf(parts)).toBe(REFUSAL);
  expect(stopOf(parts)).toBe('filtered');
});

it('shows the refusal words from a refusal done event when the terminal omits its output', async () => {
  stub.handler = (_request, respond) =>
    respond.sse([
      event('response.refusal.done', { output_index: 0, content_index: 0, refusal: REFUSAL }),
      completed,
    ]);
  const parts = await collect(provider.stream(config, request()));
  expect(textOf(parts)).toBe(REFUSAL);
  expect(stopOf(parts)).toBe('filtered');
});

it('reports a refusal delta that is not a string as a provider error', async () => {
  stub.handler = (_request, respond) =>
    respond.sse([event('response.refusal.delta', { output_index: 0, delta: 42 }), completed]);
  await expect(collect(provider.stream(config, request()))).rejects.toMatchObject({
    messageKey: PROVIDER_MESSAGE_KEYS.unavailable,
  });
});

describe('failures and cancellation', () => {
  it.each(['null', 'false', '42', '"text"', '[]', '{'])(
    'reports a %s event as a provider error',
    async (data) => {
      stub.handler = (_request, respond) => respond.sse([{ data }, completed]);
      const result = collect(provider.stream(config, request()));
      await expect(result).rejects.toBeInstanceOf(ProviderError);
      await expect(result).rejects.toMatchObject({
        messageKey: PROVIDER_MESSAGE_KEYS.unavailable,
        retryable: false,
      });
    },
  );

  it.each([
    event('response.completed', { response: { output: {} } }),
    event('response.completed', { response: { output: null } }),
    event('response.completed', { response: { output: [null] } }),
    event('response.completed', { response: { output: [{ type: 'message', content: 'text' }] } }),
    event('response.output_item.done', {
      output_index: 0,
      item: { ...functionCall('bad', TOOL.name), arguments: {} },
    }),
    event('error', { error: { message: {} } }),
  ])('reports a malformed $event payload as a provider error', async (malformed) => {
    stub.handler = (_request, respond) => respond.sse([malformed, completed]);
    await expect(collect(provider.stream(config, request()))).rejects.toBeInstanceOf(ProviderError);
  });

  it.each([
    [400, PROVIDER_MESSAGE_KEYS.badRequest, false],
    [401, PROVIDER_MESSAGE_KEYS.unauthorized, false],
    [403, PROVIDER_MESSAGE_KEYS.unauthorized, false],
    [404, PROVIDER_MESSAGE_KEYS.badRequest, false],
    [422, PROVIDER_MESSAGE_KEYS.badRequest, false],
    [429, PROVIDER_MESSAGE_KEYS.rateLimited, true],
    [500, PROVIDER_MESSAGE_KEYS.unavailable, true],
    [503, PROVIDER_MESSAGE_KEYS.unavailable, true],
  ])('maps HTTP %i to %s', async (status, messageKey, retryable) => {
    stub.handler = (_request, respond) => respond.json(status, { error: { message: `Rejected ${KEY}` } });
    await expect(collect(provider.stream(config, request()))).rejects.toMatchObject({
      messageKey,
      status,
      retryable,
      detail: 'Rejected [redacted]',
    });
    expect(stub.requests).toHaveLength(1);
  });

  it.each([
    [
      event('response.failed', {
        response: { error: { code: 'rate_limit_exceeded', message: 'Try again' } },
      }),
      PROVIDER_MESSAGE_KEYS.rateLimited,
    ],
    [
      event('error', { code: 'invalid_request_error', message: 'Try again' }),
      PROVIDER_MESSAGE_KEYS.badRequest,
    ],
  ])('translates $0.event stream errors', async (failure, messageKey) => {
    stub.handler = (_request, respond) => respond.sse([failure]);
    await expect(collect(provider.stream(config, request()))).rejects.toMatchObject({
      messageKey,
      detail: 'Try again',
    });
  });

  it('translates a network failure', async () => {
    stub.handler = (_request, respond) => respond.destroy();
    await expect(collect(provider.stream(config, request()))).rejects.toMatchObject({
      messageKey: PROVIDER_MESSAGE_KEYS.unavailable,
      retryable: true,
    });
    expect(stub.requests).toHaveLength(1);
  });

  it('retries before publishing any parts', async () => {
    stub.handler = (_request, respond) => {
      if (stub.requests.length === 1) respond.json(503, { error: { message: 'Try again' } });
      else return respond.sse([outputText('Done.'), completed]);
    };
    expect(textOf(await collect(provider.stream(config, request({ retries: 1 }))))).toBe('Done.');
    expect(stub.requests).toHaveLength(2);
  });

  it('fails without emitting tools or retrying after visible text when the stream ends without a terminal event', async () => {
    stub.handler = (_request, respond) =>
      respond.sse([outputText('Looking.'), itemDone(1, functionCall('orders', TOOL.name, '{}'))]);
    const stream = provider.stream(config, request({ retries: 1 }))[Symbol.asyncIterator]();
    await expect(stream.next()).resolves.toMatchObject({ value: { type: 'text', delta: 'Looking.' } });
    await expect(stream.next()).rejects.toMatchObject({ messageKey: PROVIDER_MESSAGE_KEYS.unavailable });
    expect(stub.requests).toHaveLength(1);
  });

  it('passes cancellation to an active stream', async () => {
    const controller = new AbortController();
    const closed = new Promise<void>((resolve) => {
      stub.handler = (_request, respond) => {
        respond.onClose(resolve);
        respond.stream().event(outputText('Looking.'));
      };
    });
    const stream = provider.stream(config, request({ signal: controller.signal }))[Symbol.asyncIterator]();
    await expect(stream.next()).resolves.toMatchObject({ value: { type: 'text', delta: 'Looking.' } });
    controller.abort();
    await expect(stream.next()).rejects.toBe(controller.signal.reason);
    await closed;
    expect(stub.requests).toHaveLength(1);
  });

  it('skips the request when the caller has already canceled', async () => {
    const signal = AbortSignal.abort();
    await expect(collect(provider.stream(config, request({ signal })))).rejects.toBe(signal.reason);
    expect(fetch).not.toHaveBeenCalled();
  });
});
