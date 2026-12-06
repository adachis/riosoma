import { ident, query, sql, withTransaction } from '@riosoma/db';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { appConnectionContext } from '../sources/app-connections.js';
import { startServer, type ServerFixture } from '../test/fixture.js';
import { driveAccess, saveConnection } from './connections.js';
import { pipedrive } from './pipedrive.js';
import type { OAuthAccount } from './providers.js';

let kit: TestPostgres;
let server: ServerFixture;
const origin = 'https://acme.pipedrive.com';
const account = { id: 'same-account', name: 'Example User', email: null };

beforeAll(async () => {
  kit = await startTestPostgres();
  server = await startServer(kit, 'pipedrive_renewal_state', {
    oauthApps: { pipedrive: { clientId: 'mock-client', clientSecret: 'mock-secret' } },
  });
});

afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await server?.close();
  await kit?.stop();
});

function owner() {
  return { orgId: server.owner.info.org.id, userId: server.owner.userId };
}

function access(id?: string) {
  return driveAccess(server.ctx, owner(), 'pipedrive', id);
}

async function connectionId() {
  const table = ident(server.schemas.app, 'oauth_connections');
  const connection = await query<{ id: string }>(
    server.pool,
    sql`
    SELECT id FROM ${table}
    WHERE org_id = ${owner().orgId} AND user_id = ${owner().userId} AND provider = 'pipedrive'
  `,
  );
  return connection.rows[0]!.id;
}

function save(
  accessToken: string,
  who: OAuthAccount = account,
  apiDomain = origin,
  expiresAt = Date.now() + 3_600_000,
) {
  return withTransaction(server.pool, (db) =>
    saveConnection(server.ctx, db, owner(), 'pipedrive', who, {
      accessToken,
      refreshToken: `${accessToken}-refresh`,
      expiresAt,
      scope: 'deals:read',
      accountValues: { apiDomain },
    }),
  );
}

it('keeps a successful same-account reconnect usable after a stale refusal', async () => {
  await save('first-token');
  const pending = await access();
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({
      access_token: 'renewed-token',
      refresh_token: 'renewed-refresh',
      expires_in: 3_600,
      api_domain: origin,
    }),
  );
  await expect(pending.renew(pending.accessToken)).resolves.toMatchObject({ accessToken: 'renewed-token' });

  // Reconnection finishes while the retry using renewed-token is still in flight.
  await save('reconnected-token');
  await expect(pending.refused()).rejects.toBeDefined();

  await expect(access()).resolves.toMatchObject({ accessToken: 'reconnected-token' });
});

it('marks a connection broken when its current access token is refused', async () => {
  await save('current-token');
  const current = await access();

  await expect(current.refused('current-token')).rejects.toMatchObject({ messageKey: 'drives.reconnect' });
  await expect(access()).rejects.toMatchObject({ messageKey: 'drives.reconnect' });
});

it('retains the saved connection ID when the same company reconnects after a hostname change', async () => {
  const renamed = 'https://renamed.pipedrive.com';
  let companyId = 42;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (String(input) === pipedrive.tokenUrl)
      return Response.json({
        access_token: 'renewed-token',
        refresh_token: 'renewed-refresh',
        expires_in: 3_600,
        api_domain: renamed,
      });
    return Response.json({ success: true, data: { id: 7, name: 'Example User', company_id: companyId } });
  });
  const signal = new AbortController().signal;
  const first = await pipedrive.account('first-token', signal, { apiDomain: origin });
  await save('first-token', first);
  const id = await connectionId();
  await expect((await access(id)).renew('first-token')).resolves.toMatchObject({
    accountValues: { apiDomain: renamed },
  });

  const sameCompany = await pipedrive.account('reconnected-token', signal, { apiDomain: renamed });
  await save('reconnected-token', sameCompany, renamed);

  await expect(access(id)).resolves.toMatchObject({ accessToken: 'reconnected-token' });

  companyId = 43;
  const otherCompany = await pipedrive.account('other-company-token', signal, { apiDomain: renamed });
  expect(otherCompany.id).not.toBe(first.id);
});

async function sourceContext() {
  return appConnectionContext(server.ctx, owner().orgId, {
    connection: {
      kind: 'app',
      app: 'pipedrive',
      settings: { connectionId: await connectionId() },
    },
    secrets: {},
  });
}

it('distinguishes a token service outage from a revoked account grant', async () => {
  await save('first-token');
  const context = await sourceContext();
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json(
      { error: 'temporarily_unavailable' },
      {
        status: 503,
      },
    ),
  );

  const failure = await context.onTokenRenew!('first-token').catch((error: { messageKey: string }) => error);
  expect(failure).toHaveProperty('messageKey');
  expect(failure).not.toHaveProperty('messageKey', 'sources.app.reconnect');
  expect(failure).toMatchObject({ code: 'unavailable', messageKey: 'sources.app.read' });
  await expect(access()).resolves.toMatchObject({ accessToken: 'first-token' });
});

it('surfaces a token service network failure as retryable and preserves the grant', async () => {
  await save('first-token');
  const context = await sourceContext();
  vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('network unavailable'));

  await expect(context.onTokenRenew!('first-token')).rejects.toMatchObject({
    code: 'unavailable',
    messageKey: 'sources.app.read',
  });
  await expect(access()).resolves.toMatchObject({ accessToken: 'first-token' });
});

it('surfaces an outage when the token expires before the source is read', async () => {
  await save('expired-token', account, origin, Date.now());
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 503 }));

  await expect(sourceContext()).rejects.toMatchObject({
    code: 'unavailable',
    messageKey: 'sources.app.read',
  });
});
