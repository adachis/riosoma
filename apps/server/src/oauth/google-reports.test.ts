import type { ConnectionsView } from '@riosoma/contracts';
import { withTransaction } from '@riosoma/db';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { startServer, type ServerFixture } from '../test/fixture.js';
import { saveConnection } from './connections.js';

const providers = ['google-analytics', 'google-ads'] as const;
let kit: TestPostgres;
let server: ServerFixture;

beforeAll(async () => {
  kit = await startTestPostgres();
  server = await startServer(kit, 'google_report_oauth', {
    oauthApps: {
      'google-analytics': { clientId: 'analytics-client', clientSecret: 'fixture-secret' },
      'google-ads': { clientId: 'ads-client', clientSecret: 'fixture-secret' },
    },
  });
});

afterAll(async () => {
  await server?.close();
  await kit?.stop();
});

it.each(providers)('disconnects %s without revoking the Google grant', async (provider) => {
  const { headers, info, userId } = server.owner;
  await withTransaction(server.pool, async (db) => {
    for (const id of providers)
      await saveConnection(
        server.ctx,
        db,
        { orgId: info.org.id, userId },
        id,
        { id: 'google-account', name: 'Report account', email: null },
        { accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresAt: null, scope: '' },
      );
  });
  const requests = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));
  try {
    const removed = await server.app.inject({
      method: 'DELETE',
      url: `/api/connections/${provider}`,
      headers,
    });
    expect(removed.statusCode, removed.body).toBe(204);
    const listed = await server.app.inject({ url: '/api/connections', headers });
    expect(listed.statusCode, listed.body).toBe(200);
    const accounts = new Map(
      listed.json<ConnectionsView>().providers.map(({ provider, account }) => [provider, account]),
    );
    expect(accounts.get(provider)).toBeNull();
    expect(accounts.get(providers.find((id) => id !== provider)!)).toMatchObject({ name: 'Report account' });
    expect(requests.mock.calls.map(([url]) => String(url))).not.toContain(
      'https://oauth2.googleapis.com/revoke',
    );
  } finally {
    requests.mockRestore();
  }
});
