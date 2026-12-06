import mysql from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SourceConnection } from '@riosoma/contracts';
import { connectorFor } from '@riosoma/connectors';
import type { ConnectorContext } from '@riosoma/connectors/internal/types.js';
import './register.test-support.js';

/**
 * Public key retrieval against a real MySQL 8.4 or 9.7 server, whose `caching_sha2_password` needs
 * the server's RSA key when its password cache is cold.  Runs only when both a fleet URL and a root
 * URL (for `FLUSH PRIVILEGES`) are set, so an ordinary run skips it.  The fleet runs without TLS, so
 * the root connection opts in to fetch the key; the product default stays off.
 */
const FLEET_URL = process.env.RIOSOMA_TEST_MYSQL_URL;
const ROOT_URL = process.env.RIOSOMA_TEST_MYSQL_ROOT_URL;

describe.skipIf(!FLEET_URL || !ROOT_URL)('MySQL public key retrieval on a live server', () => {
  let root: Awaited<ReturnType<typeof mysql.createConnection>>;

  beforeAll(async () => {
    root = await mysql.createConnection({ uri: ROOT_URL!, allowPublicKeyRetrieval: true });
  });
  afterAll(async () => {
    await root?.end();
  });

  const flush = () => root.query('FLUSH PRIVILEGES');

  function context(mode: 'disable' | 'require', allowPublicKeyRetrieval: boolean): ConnectorContext {
    const url = new URL(FLEET_URL!);
    return {
      connection: SourceConnection.parse({
        kind: 'mysql',
        host: url.hostname,
        port: Number(url.port || 3306),
        database: decodeURIComponent(url.pathname.slice(1)),
        user: decodeURIComponent(url.username),
        tls: { mode },
        allowPublicKeyRetrieval,
      }),
      secrets: { password: decodeURIComponent(url.password) },
      timeoutMs: 15_000,
    };
  }

  it('refuses the fetch when off, allows it when on, and signs in over TLS regardless', async () => {
    const connector = connectorFor('mysql');

    // A cold cache and no opt-in: the driver refuses to fetch the key over a plain connection.
    await flush();
    const off = await connector.test(context('disable', false));
    expect(off.ok).toBe(false);
    expect(off.steps.at(-1)).toMatchObject({
      step: 'authenticate',
      status: 'failed',
      messageKey: 'sources.test.mysqlPublicKey',
    });

    // Cold again, but opted in: the key is fetched and the sign-in succeeds.
    await flush();
    const on = await connector.test(context('disable', true));
    expect(on.ok).toBe(true);

    // TLS carries the password itself, so no public key is needed even with the setting off.
    const tls = await connector.test(context('require', false));
    expect(tls.ok).toBe(true);
  });
});
