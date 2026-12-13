import {
  ConnectorError,
  type CheckedAddress,
  type ConnectorContext,
  type FileNetwork,
  type FileResponse,
  type SourceRow,
} from '@riosoma/connectors';
import type { SourceSelect } from '@riosoma/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RateLimiter, TRIES } from '../data/imports/airtable/api.js';
import {
  AIRTABLE_KEYS,
  createAirtableSourceConnector,
  RECORD_ID,
  type AirtableSourceOptions,
} from './airtable.js';
import { fileNetwork } from './files.js';

const BASE = 'appDeadline000001';
const TABLE = 'tblDeadline000001';
const TOKEN = 'fixture-token';
const REFUSED = 'connect ECONNREFUSED 127.0.0.1:443';
const REQUEST_TIMEOUT_MS = 10;
const source: ConnectorContext = {
  connection: { kind: 'airtable', bases: [BASE] },
  secrets: { token: TOKEN },
};
const ctx = { ...source, timeoutMs: REQUEST_TIMEOUT_MS };
const select: SourceSelect = { kind: 'object', object: { schema: BASE, name: TABLE } };
const address: CheckedAddress = { address: '127.0.0.1', family: 4 };
const readOptions = { columns: [RECORD_ID], keyColumns: [RECORD_ID], types: {} };
const schema = { tables: [{ id: TABLE, name: 'Fixture', primaryFieldId: 'fldName', fields: [] }] };
const backoffs = [1_000, 2_000, 4_000, 8_000, 16_000];

function answer(
  url: URL,
  payload: unknown,
  status = 200,
  headers: FileResponse['headers'] = {},
): FileResponse {
  return {
    status,
    headers,
    url,
    body: (async function* () {
      yield Buffer.from(JSON.stringify(payload));
    })(),
    close() {},
  };
}

function stall(signal?: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal?.aborted) reject(signal.reason);
    else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

function stalledConnector(
  step: 'resolve' | 'connect' | 'tls' | 'authenticate' | 'tables' | 'rows' = 'resolve',
  options: AirtableSourceOptions = {},
) {
  const fetch = (_url: string, { signal }: { signal?: AbortSignal }) => stall(signal);
  return createAirtableSourceConnector({
    apiUrl: 'https://airtable.example',
    requestsPerSecond: 1_000,
    network: {
      allowsAddress: () => true,
      check: async (_url, signal) => (step === 'resolve' ? stall(signal) : address),
      async request({ url, signal }): Promise<FileResponse> {
        const path = url.pathname;
        const payload =
          path === '/v0/meta/whoami' && (step === 'tables' || step === 'rows')
            ? { id: 'fixture-user' }
            : path.endsWith('/tables') && step === 'rows'
              ? schema
              : undefined;
        if (!payload) return fetch(url.href, { signal });
        return answer(url, payload);
      },
    },
    sockets: {
      connect: async (_address, _port, signal) => {
        if (step === 'resolve' || step === 'connect') await stall(signal);
      },
      handshake: async (_address, _port, _hostname, signal) => {
        if (step === 'resolve' || step === 'tls') await stall(signal);
      },
    },
    ...options,
  });
}

function refusingConnector(options: AirtableSourceOptions = {}) {
  const request = vi.fn<FileNetwork['request']>().mockRejectedValue(new Error(REFUSED));
  const connector = stalledConnector('authenticate', {
    requestsPerSecond: Infinity,
    ...options,
    network: { allowsAddress: () => true, check: async () => address, request },
  });
  return { connector, request };
}

function expectUnavailable(error: unknown) {
  expect(error).toBeInstanceOf(ConnectorError);
  expect(error).toMatchObject({ messageKey: 'sources.airtable.unavailable' });
  expect(error).not.toHaveProperty('params.reason', 'timeout');
  expect(String(error)).not.toContain('Airtable took too long to answer');
  expect(String(error)).not.toContain(TOKEN);
  expect(JSON.stringify(error)).not.toContain(TOKEN);
}

it.each(['resolve', 'connect', 'tls', 'authenticate', 'tables', 'rows'] as const)(
  'reports a connection timeout when the transport stalls at %s',
  async (step) => {
    const result = await stalledConnector(step).test(ctx);
    expect(result.ok).toBe(false);
    expect(result.steps.at(-1)).toMatchObject({ step, status: 'failed', messageKey: 'sources.test.timeout' });
  },
  2_000,
);

it.each(['test', 'preview'] as const)(
  'stops %s when the guarded network is waiting on DNS',
  async (operation) => {
    const connector = stalledConnector('authenticate', {
      network: fileNetwork({ resolve: () => stall(), allowPrivate: () => false }),
    });
    if (operation === 'preview') {
      await expect(connector.preview(ctx, select, 1)).rejects.toMatchObject({
        messageKey: 'sources.sync.read',
        params: { reason: 'timeout' },
      });
    } else {
      const result = await connector.test(ctx);
      expect(result.ok).toBe(false);
      expect(result.steps.at(-1)).toMatchObject({
        step: 'resolve',
        status: 'failed',
        messageKey: 'sources.test.timeout',
      });
    }
  },
  2_000,
);

it('stops preview when the HTTP transport stalls', async () => {
  await expect(stalledConnector().preview(ctx, select, 1)).rejects.toMatchObject({
    messageKey: AIRTABLE_KEYS.read,
    params: { reason: 'timeout' },
  });
}, 2_000);

it('rejects a refused preview in under one second on the real clock', async () => {
  const { connector } = refusingConnector();
  const start = performance.now();
  const error = await connector.preview(source, select, 1).catch((error: unknown) => error);
  expect(performance.now() - start).toBeLessThan(1_000);
  expectUnavailable(error);
});

it('reports a connection timeout while queued behind another request in the shared limiter', async () => {
  const blocker = new AbortController();
  const limiter = new RateLimiter({ now: Date.now, sleep: (_ms, signal) => stall(signal) });
  limiter.pause(60_000);
  const queued = limiter.take(blocker.signal).catch(() => undefined);
  const connector = stalledConnector('authenticate', { sharedLimiter: () => limiter });
  try {
    const result = await connector.test(ctx);
    expect(result.ok).toBe(false);
    expect(result.steps.at(-1)).toMatchObject({
      step: 'authenticate',
      status: 'failed',
      messageKey: 'sources.test.timeout',
    });
  } finally {
    blocker.abort();
    await queued;
  }
}, 2_000);

describe('Airtable request deadlines', () => {
  const sleep = vi.fn(async (ms: number, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
    signal?.throwIfAborted();
  });
  const options = {
    clock: { now: () => performance.now(), sleep },
    requestsPerSecond: Infinity,
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    sleep.mockClear();
    // AbortSignal.timeout uses native timers, so drive its signals with the test clock too.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('The operation timed out', 'TimeoutError')), ms);
      return controller.signal;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([
    { operation: 'read', attempts: TRIES, waits: backoffs },
    { operation: 'listObjects', attempts: 1, waits: [] },
  ] as const)(
    'cuts off each stalled DNS lookup during $operation',
    async ({ operation, attempts, waits }) => {
      const resolve = vi.fn(() => stall());
      const network = fileNetwork({ resolve, allowPrivate: () => false });
      const aborted: { elapsed: number; reason: unknown }[] = [];
      const request = vi.fn(async (input: Parameters<typeof network.request>[0]) => {
        const started = performance.now();
        const { signal } = input;
        signal.addEventListener(
          'abort',
          () => aborted.push({ elapsed: performance.now() - started, reason: signal.reason }),
          { once: true },
        );
        return network.request(input);
      });
      const connector = stalledConnector('authenticate', { ...options, network: { ...network, request } });
      const result = vi.fn();
      const pending =
        operation === 'read'
          ? connector.read(ctx, select, readOptions)[Symbol.asyncIterator]().next()
          : connector.listObjects(ctx);
      void pending.then(result, result);

      // Cover all five backoffs while leaving the operation's 20-minute deadline pending.
      await vi.advanceTimersByTimeAsync(32_000);

      expect(request).toHaveBeenCalledTimes(attempts);
      expect(resolve).toHaveBeenCalledTimes(attempts);
      expect(aborted).toEqual(
        Array.from({ length: attempts }, () => ({
          elapsed: REQUEST_TIMEOUT_MS,
          reason: expect.objectContaining({ name: 'TimeoutError' }),
        })),
      );
      expect(sleep.mock.calls.map(([ms]) => ms)).toEqual(waits);
      const timeout = vi.mocked(AbortSignal.timeout);
      expect(timeout).toHaveBeenNthCalledWith(1, 20 * 60_000);
      expect(timeout.mock.results[0]!.value.aborted).toBe(false);
      expect(result).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ messageKey: AIRTABLE_KEYS.unavailable }),
      );
    },
  );

  it.each(['preview', 'describe', 'listObjects', 'bases'] as const)(
    'reports Airtable unavailable after one refused request during %s',
    async (operation) => {
      const { connector, request } = refusingConnector(options);
      const calls = {
        preview: () => connector.preview(source, select, 1),
        describe: () => connector.describe(source, select),
        listObjects: () => connector.listObjects(source),
        bases: () => connector.bases(TOKEN, new AbortController().signal),
      };
      const pending = calls[operation]().catch((error: unknown) => error);

      await vi.advanceTimersByTimeAsync(32_000);

      expect(request).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
      expectUnavailable(await pending);
    },
  );

  it('reports a failed authentication step after one refused connection test request', async () => {
    const { connector, request } = refusingConnector(options);
    const pending = connector.test(source);

    await vi.advanceTimersByTimeAsync(32_000);

    expect(request).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ url: new URL('https://airtable.example/v0/meta/whoami') }),
    );
    expect(sleep).not.toHaveBeenCalled();
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.steps.at(-1)).toMatchObject({
      step: 'authenticate',
      status: 'failed',
      messageKey: 'sources.airtable.unavailable',
    });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it('backs off five times before giving up on a consistently refused read', async () => {
    const { connector, request } = refusingConnector(options);
    const rows = connector.read(source, select, readOptions)[Symbol.asyncIterator]();
    const pending = rows.next().catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(32_000);

    expect(request).toHaveBeenCalledTimes(TRIES);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual(backoffs);
    expectUnavailable(await pending);
  });

  it('returns records when the next read attempt succeeds after a refusal', async () => {
    const { connector, request } = refusingConnector(options);
    const recordId = 'recDeadline000001';
    request
      .mockImplementationOnce(async ({ url }) => answer(url, schema))
      .mockRejectedValueOnce(new Error(REFUSED))
      .mockImplementationOnce(async ({ url }) => answer(url, { records: [{ id: recordId }] }));
    const rows = connector.read(source, select, readOptions)[Symbol.asyncIterator]();
    const pending = rows.next().catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(await pending).toEqual({
      done: false,
      value: [{ key: JSON.stringify([recordId]), values: { [RECORD_ID]: recordId } }],
    });
    await expect(rows.next()).resolves.toMatchObject({ done: true });
    expect(request.mock.calls.map(([{ url }]) => url.pathname)).toEqual([
      `/v0/meta/bases/${BASE}/tables`,
      `/v0/${BASE}/${TABLE}`,
      `/v0/${BASE}/${TABLE}`,
    ]);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1_000]);
  });

  it('finishes a read after Retry-After exceeds the request timeout', async () => {
    const paths: string[] = [];
    const recordId = 'recDeadline000001';
    const connector = stalledConnector('authenticate', {
      ...options,
      network: {
        allowsAddress: () => true,
        check: async () => address,
        async request({ url, signal }) {
          signal.throwIfAborted();
          paths.push(url.pathname);
          if (url.pathname.endsWith('/tables')) return answer(url, schema);
          if (paths.length === 2) return answer(url, {}, 429, { 'retry-after': '60' });
          return answer(url, { records: [{ id: recordId }] });
        },
      },
    });
    const result = vi.fn();
    const read = async () => {
      const rows: SourceRow[] = [];
      for await (const batch of connector.read(ctx, select, readOptions)) rows.push(...batch);
      return rows;
    };
    const pending = read().then(result, result);

    await vi.advanceTimersByTimeAsync(59_999);
    const rowsPath = `/v0/${BASE}/${TABLE}`;
    expect(paths).toEqual([`/v0/meta/bases/${BASE}/tables`, rowsPath]);
    expect(result).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([60_000]);
    expect(paths).toEqual([`/v0/meta/bases/${BASE}/tables`, rowsPath, rowsPath]);
    expect(result).toHaveBeenCalledExactlyOnceWith([
      { key: JSON.stringify([recordId]), values: { [RECORD_ID]: recordId } },
    ]);
    await pending;
  });
});
