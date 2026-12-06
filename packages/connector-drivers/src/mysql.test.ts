import { createServer, type Server } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SourceConnection, type SourceConnection as Connection } from '@riosoma/contracts';
import type { ConnectorContext } from '@riosoma/connectors/internal/types.js';
import { enumLabels, mysqlConnector } from './mysql.js';

// The driver's own calls to mysql2 are stubbed, so these tests read the options it passes and the
// errors it maps without a server.  A real loopback listener stands in for the TCP step of a test.
const { createConnection } = vi.hoisted(() => ({ createConnection: vi.fn() }));
vi.mock('mysql2', () => ({ default: { createConnection } }));

it('reads the labels of a MySQL enum, quotes and escapes included', () => {
  expect(enumLabels("enum('one','it''s','back\\\\slash','line\\nend')")).toEqual([
    'one',
    "it's",
    'back\\slash',
    'line\nend',
  ]);
});

/** The connect outcome the stub gives the next connection, by the options it was opened with. */
let behavior: (options: Record<string, unknown>) => Error | null = () => null;

function fakeConnection(options: Record<string, unknown>) {
  return {
    on: () => undefined,
    destroy: () => undefined,
    connect: (cb: (error?: Error | null) => void) => {
      const error = behavior(options);
      queueMicrotask(() => cb(error ?? undefined));
    },
    promise: () => ({ query: async () => [[], []], execute: async () => [[], []] }),
    // Only verify-full reads the peer certificate, and this one names the host it connects to.
    stream: { getPeerCertificate: () => ({ subjectaltname: `DNS:${options.host}` }) },
  };
}

beforeEach(() => {
  createConnection.mockReset();
  behavior = () => null;
  createConnection.mockImplementation((options: Record<string, unknown>) => fakeConnection(options));
});
afterEach(() => {
  createConnection.mockReset();
});

function context(
  mode: 'disable' | 'prefer' | 'require' | 'verify-ca' | 'verify-full',
  allowPublicKeyRetrieval?: boolean,
  host = 'db.example.com',
  port = 3306,
): ConnectorContext {
  const connection = {
    kind: 'mysql',
    host,
    port,
    database: 'shop',
    user: 'reader',
    tls: { mode },
    ...(allowPublicKeyRetrieval === undefined ? {} : { allowPublicKeyRetrieval }),
  };
  return {
    connection: SourceConnection.parse(connection) as Connection,
    secrets: { password: 'pw' },
    timeoutMs: 5000,
  };
}

const publicKeyError = () =>
  Object.assign(new Error('Public key retrieval is not allowed over a connection without TLS.'), {
    code: 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED',
  });
const noSslError = () =>
  Object.assign(new Error('The server does not support SSL.'), { code: 'HANDSHAKE_NO_SSL_SUPPORT' });

describe('the public key retrieval option', () => {
  it('is on only when the mode is disable and the source opts in', async () => {
    await mysqlConnector.listObjects(context('disable', true));
    expect(createConnection.mock.calls[0]![0]).toMatchObject({ allowPublicKeyRetrieval: true });
  });

  it('is off when the source leaves it off, or predates it', async () => {
    await mysqlConnector.listObjects(context('disable', false));
    expect(createConnection.mock.calls[0]![0]).toMatchObject({ allowPublicKeyRetrieval: false });
    createConnection.mockClear();
    // A stored connection read back without the schema carries no value for the field, and the
    // driver treats that undefined as off.
    const stored = {
      kind: 'mysql',
      host: 'db.example.com',
      port: 3306,
      database: 'shop',
      user: 'reader',
      tls: { mode: 'disable' },
    } as unknown as Connection;
    await mysqlConnector.listObjects({ connection: stored, secrets: { password: 'pw' }, timeoutMs: 5000 });
    expect(createConnection.mock.calls[0]![0]).toMatchObject({ allowPublicKeyRetrieval: false });
  });

  it.each(['require', 'verify-ca', 'verify-full'] as const)(
    'is off for %s, even when opted in',
    async (mode) => {
      await mysqlConnector.listObjects(context(mode, true));
      expect(createConnection.mock.calls[0]![0]).toMatchObject({ allowPublicKeyRetrieval: false });
    },
  );

  it('is off on the first try of prefer, which still offers TLS', async () => {
    await mysqlConnector.listObjects(context('prefer', true));
    expect(createConnection.mock.calls[0]![0]).toMatchObject({ allowPublicKeyRetrieval: false });
  });
});

describe('the prefer fallback', () => {
  it('honors the setting on the reopened connection without TLS', async () => {
    behavior = (options) => (options.ssl ? noSslError() : null);
    await mysqlConnector.listObjects(context('prefer', true));
    expect(createConnection.mock.calls).toHaveLength(2);
    expect(createConnection.mock.calls[0]![0]).toMatchObject({ allowPublicKeyRetrieval: false });
    expect(createConnection.mock.calls[1]![0]).toMatchObject({ allowPublicKeyRetrieval: true });
    expect(createConnection.mock.calls[1]![0].ssl).toBeUndefined();
  });

  it('keeps the setting off on the reopened connection when the source leaves it off', async () => {
    behavior = (options) => (options.ssl ? noSslError() : null);
    await mysqlConnector.listObjects(context('prefer', false));
    expect(createConnection.mock.calls).toHaveLength(2);
    expect(createConnection.mock.calls[1]![0]).toMatchObject({ allowPublicKeyRetrieval: false });
  });
});

describe('a refused public key fetch', () => {
  it('becomes the new message key, keeping the driver’s words as the detail', async () => {
    behavior = () => publicKeyError();
    await expect(mysqlConnector.listObjects(context('disable', false))).rejects.toMatchObject({
      messageKey: 'sources.test.mysqlPublicKey',
      detail: 'Public key retrieval is not allowed over a connection without TLS.',
    });
  });

  it('is reported at the authenticate step, not the TLS step its words name', async () => {
    const server: Server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      behavior = () => publicKeyError();
      const result = await mysqlConnector.test(context('disable', false, '127.0.0.1', port));
      expect(result.ok).toBe(false);
      expect(result.steps.at(-1)).toMatchObject({
        step: 'authenticate',
        status: 'failed',
        messageKey: 'sources.test.mysqlPublicKey',
      });
      // The transport completed its handshake, so the TLS step counts as passed (skipped without TLS).
      expect(result.steps.find((s) => s.step === 'tls')?.status).toBe('skipped');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
