import type { SourceMeta } from '@riosoma/contracts';
import { createAppConnector, registerConnector } from '@riosoma/connectors';
import type { FileNetwork } from '@riosoma/connectors/internal/files/network.js';
import { ident, query, sql, withTransaction } from '@riosoma/db';
import { startTestPostgres } from '@riosoma/testkit';
import { expect, it, vi } from 'vitest';
import { REFRESH_EARLY_MS, saveConnection } from '../oauth/connections.js';
import { startServer } from '../test/fixture.js';

it('keeps a GA4 connection usable when its bearer expires during a report operation', async () => {
  const kit = await startTestPostgres();
  const server = await startServer(kit, 'report_oauth_expiry');
  server.ctx.config.oauthApps = {
    ...server.ctx.config.oauthApps,
    'google-analytics': { clientId: 'fixture-client', clientSecret: 'fixture-secret' },
  };
  const initial = Date.now();
  const expiresAt = initial + REFRESH_EARLY_MS + 60_000;
  let now = initial;
  const network: FileNetwork = {
    allowsAddress: () => true,
    check: async () => ({ address: '127.0.0.1', family: 4 }),
    async request(request) {
      const expired = request.headers.authorization === 'Bearer first-bearer' && now >= expiresAt;
      let document: unknown;
      if (expired) {
        document = { error: { status: 'UNAUTHENTICATED' } };
      } else if (request.url.pathname.endsWith('/metadata')) {
        document = {
          dimensions: [{ apiName: 'sessionDefaultChannelGroup' }],
          metrics: [{ apiName: 'sessions', type: 'TYPE_INTEGER' }],
        };
        now = expiresAt + 1;
      } else {
        document = { metadata: { timeZone: 'UTC' }, rowCount: 0 };
      }
      return {
        url: request.url,
        status: expired ? 401 : 200,
        headers: {},
        body: (async function* () {
          yield Buffer.from(JSON.stringify(document));
        })(),
        close() {},
      };
    },
  };
  registerConnector(createAppConnector({ network, retries: 0 }));
  try {
    await withTransaction(server.pool, (db) =>
      saveConnection(
        server.ctx,
        db,
        { orgId: server.owner.info.org.id, userId: server.owner.userId },
        'google-analytics',
        { id: 'ga-fixture', name: 'GA Fixture', email: null },
        { accessToken: 'first-bearer', refreshToken: 'valid-refresh', expiresAt, scope: '' },
      ),
    );
    const connectionId = (
      await query<{ id: string }>(
        server.pool,
        sql`SELECT id FROM ${ident(server.schemas.app, 'oauth_connections')} WHERE provider = 'google-analytics'`,
      )
    ).rows[0]!.id;
    const headers = server.owner.headers;
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/sources',
      headers,
      payload: {
        name: 'GA4 OAuth',
        connection: {
          kind: 'app',
          app: 'ga4',
          settings: { propertyId: '111', auth: 'google', connectionId },
        },
        secrets: {},
      },
    });
    expect(created.statusCode, created.body).toBe(200);
    const sourceId = created.json<SourceMeta>().id;
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      expect(String(url)).toBe('https://oauth2.googleapis.com/token');
      expect(String(init?.body)).toContain('refresh_token=valid-refresh');
      return Response.json({ access_token: 'second-bearer', expires_in: 3600 });
    });
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const test = () => server.app.inject({ method: 'POST', url: `/api/sources/${sourceId}/test`, headers });
      await test();
      const retried = await test();
      expect(retried.statusCode, retried.body).toBe(200);
      expect(retried.json()).toMatchObject({ ok: true });
      expect(fetch).toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      fetch.mockRestore();
    }
  } finally {
    await server.close();
    await kit.stop();
  }
});
