import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { newId, type SourceMeta, type SourceSelect, type TableSource } from '@riosoma/contracts';
import {
  APP_PRESETS,
  connectorFor,
  createAppConnector,
  registerConnector,
  type FileNetwork,
  type SourceRow,
} from '@riosoma/connectors';
import { ident, query, sql, withTransaction } from '@riosoma/db';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import { startServer, type ServerFixture } from '../test/fixture.js';
import { registerOAuthProvider } from '../oauth/providers.js';
import { pipedrive } from '../oauth/pipedrive.js';
import { saveConnection } from '../oauth/connections.js';
import { appConnectionContext } from './app-connections.js';
import { restConnectorOptions } from './rest.js';
import { claimSyncs, runSync } from './sync.js';

let listener: Server;
let origin: string;
let kit: TestPostgres;
let server: ServerFixture;
let companyDomain = 'https://acme.pipedrive.com';
let expiresIn = 60;
let refuseRefresh = false;
let refreshError: { status: number; error?: string } | undefined;
let refuseAccess = false;
let expireOnce = false;
let scopeDenied = false;
let pageDeals = false;
let activeAccess = '';
const apiKey = randomBytes(24).toString('hex');
const clientId = 'pipedrive-client';
const secret = randomBytes(24).toString('hex');
const refresh = new Set<string>();
const issued = new Set<string>();
const grants: string[] = [];
const dataRequests: Array<{
  path: string;
  cursor: string | null;
  host: string;
  bearer: string;
  key: string;
}> = [];
const realFetch = globalThis.fetch;
const base = 'https://riosoma.example.test';
const select = (name: string): SourceSelect => ({ kind: 'object', object: { schema: null, name } });

beforeAll(async () => {
  listener = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', origin);
    const answer = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/token') {
      let text = '';
      for await (const chunk of req) text += String(chunk);
      const input = new URLSearchParams(text);
      grants.push(input.get('grant_type') ?? '');
      const valid =
        req.headers.authorization === `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}`;
      const renewal = input.get('refresh_token');
      if (renewal && refreshError) {
        if (refreshError.error)
          return answer(refreshError.status, {
            error: refreshError.error,
            error_description: `external-answer ${secret}`,
          });
        res.writeHead(refreshError.status).end();
        return;
      }
      if (
        !valid ||
        refuseRefresh ||
        input.get('code')?.startsWith('riosoma-test-') ||
        (input.get('grant_type') === 'refresh_token' && !refresh.delete(renewal ?? ''))
      )
        return answer(400, { error: 'invalid_grant', error_description: `external-answer ${secret}` });
      const access = randomBytes(24).toString('hex');
      const next = randomBytes(24).toString('hex');
      activeAccess = access;
      issued.add(access);
      issued.add(next);
      refresh.add(next);
      return answer(200, {
        access_token: access,
        refresh_token: next,
        expires_in: expiresIn,
        scope: 'deals:read contacts:read',
        api_domain: companyDomain,
      });
    }
    if (url.pathname === '/oauth/revoke') {
      for await (const chunk of req) void chunk;
      return answer(200, {});
    }
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    const key = String(req.headers['x-api-token'] ?? '');
    const host = String(req.headers['x-test-host'] ?? '');
    const cursor = url.searchParams.get('cursor');
    dataRequests.push({
      path: url.pathname,
      cursor,
      host,
      bearer,
      key,
    });
    if (key !== apiKey && (!issued.has(bearer) || refuseAccess))
      return answer(401, { success: false, error: `external-answer ${secret}` });
    if (expireOnce) {
      expireOnce = false;
      return answer(401, { success: false, error: `external-answer ${secret}` });
    }
    if (url.pathname === '/api/v1/users/me' || url.pathname === '/v1/users/me')
      return answer(200, {
        success: true,
        data: {
          id: 7,
          company_id: 42,
          name: 'Example Person',
          email: 'person@example.test',
          company_name: 'Acme',
        },
      });
    if (pageDeals && (bearer !== activeAccess || `https://${host}` !== companyDomain))
      return answer(401, { success: false, error: 'expired or moved' });
    if (scopeDenied && url.pathname === '/api/v2/deals')
      return answer(403, { success: false, error: `external-answer ${secret}` });
    if (pageDeals && url.pathname === '/api/v2/deals')
      return answer(200, {
        success: true,
        data: cursor ? [{ id: 2, title: 'Second' }] : [{ id: 1, title: 'First' }],
        additional_data: cursor ? {} : { next_cursor: 'next-deals' },
      });
    if (url.pathname === '/api/v2/deals' || url.pathname === '/api/v2/deals/archived')
      return answer(200, { success: true, data: [{ id: 1, title: 'First' }], additional_data: {} });
    if (/^\/api\/v2\/\w+Fields$/.test(url.pathname))
      return answer(200, { success: true, data: [], additional_data: {} });
    if (url.pathname.startsWith('/api/v2/'))
      return answer(200, { success: true, data: [], additional_data: {} });
    return answer(200, { success: true, data: null });
  });
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  kit = await startTestPostgres();
  server = await startServer(kit, 'pipedrive_sources', {
    baseUrl: base,
    automationsAllowPrivateHosts: true,
    oauthApps: { pipedrive: { clientId, clientSecret: secret } },
  });
  registerOAuthProvider({ ...pipedrive, tokenUrl: `${origin}/token` });
  // The guarded rules stay in place; only the transport lands on this test's local API.
  const guarded = restConnectorOptions(server.config, async () => [
    { address: '127.0.0.1', family: 4 },
  ]).network!;
  const network: FileNetwork = {
    allowsAddress: (url) => guarded.allowsAddress(url),
    check: (url, signal) => guarded.check(url, signal),
    async request(request) {
      const response = await realFetch(`${origin}${request.url.pathname}${request.url.search}`, {
        method: request.method,
        headers: { ...request.headers, 'x-test-host': request.url.host },
        signal: request.signal,
      });
      return {
        status: response.status,
        headers: Object.fromEntries(response.headers),
        url: request.url,
        close() {},
        body: (async function* () {
          yield Buffer.from(await response.arrayBuffer());
        })(),
      };
    },
  };
  const preset = APP_PRESETS.find((entry) => entry.catalog.id === 'pipedrive')!;
  registerConnector(
    createAppConnector(
      {
        ...restConnectorOptions(server.config),
        network,
        sockets: { connect: async () => {}, handshake: async () => {} },
      },
      [{ ...preset, target: { ...preset.target, requestsPerSecond: 100 } }],
    ),
  );
}, 90_000);
beforeEach(() => {
  companyDomain = 'https://acme.pipedrive.com';
  expiresIn = 60;
  refuseRefresh = false;
  refreshError = undefined;
  refuseAccess = false;
  expireOnce = false;
  scopeDenied = false;
  pageDeals = false;
  activeAccess = '';
  grants.length = 0;
  dataRequests.length = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(String(input));
    if (url.host.endsWith('.pipedrive.com'))
      return realFetch(`${origin}${url.pathname}${url.search}`, {
        ...init,
        headers: { ...Object.fromEntries(new Headers(init?.headers)), 'x-test-host': url.host },
      });
    return realFetch(input, init);
  });
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  vi.restoreAllMocks();
  await server?.close();
  await kit?.stop();
  listener?.closeAllConnections();
  if (listener) await new Promise<void>((resolve) => listener.close(() => resolve()));
});

function safe(value: unknown) {
  const text = JSON.stringify(value);
  expect([...issued, secret, apiKey].some((value) => text.includes(value))).toBe(false);
  expect(text.includes('external-answer')).toBe(false);
}

async function connect(person = server.owner) {
  const start = await server.app.inject({ url: '/api/oauth/start/pipedrive', headers: person.headers });
  expect(start.statusCode).toBe(302);
  const authorize = new URL(String(start.headers.location));
  const callback = new URL(authorize.searchParams.get('redirect_uri')!);
  callback.searchParams.set('state', authorize.searchParams.get('state')!);
  callback.searchParams.set('code', 'pipedrive-code');
  const response = await server.app.inject({
    url: callback.pathname + callback.search,
    headers: person.headers,
  });
  expect(new URL(String(response.headers.location), base).searchParams.get('connected')).toBe('pipedrive');
  safe(response.body);
  return (
    await query<{ id: string }>(
      server.pool,
      sql`SELECT id FROM ${ident(server.schemas.app, 'oauth_connections')} WHERE user_id = ${person.userId} AND provider = 'pipedrive'`,
    )
  ).rows[0]!.id;
}

const draft = (connectionId: string) => ({
  name: 'Connected deals',
  access: 'creators',
  connection: { kind: 'app', app: 'pipedrive', settings: { connectionId } },
  secrets: {},
});

async function create(connectionId: string) {
  const response = await server.app.inject({
    method: 'POST',
    url: '/api/sources',
    headers: server.owner.headers,
    payload: draft(connectionId),
  });
  expect(response.statusCode, response.body).toBe(200);
  safe(response.json());
  return response.json<SourceMeta>();
}

async function readDeals(source: SourceMeta) {
  const context = await appConnectionContext(server.ctx, server.owner.info.org.id, {
    connection: source.connection!,
    secrets: {},
  });
  const rows: SourceRow[] = [];
  for await (const batch of connectorFor('app').read(context, select('deals'), {
    columns: ['id', 'title'],
    types: { id: 'number', title: 'text' },
    keyColumns: ['id'],
    batchSize: 10,
  }))
    rows.push(...batch);
  return rows;
}

async function scheduledDeals(source: SourceMeta) {
  const databaseId = newId('database');
  const tableId = newId('table');
  const response = await server.app.inject({
    method: 'POST',
    url: '/api/databases',
    headers: server.owner.headers,
    payload: {
      id: databaseId,
      name: 'Pipedrive sync',
      table: {
        id: newId('table'),
        name: 'Notes',
        fields: [{ id: newId('field'), name: 'Name', type: 'text' }],
        view: { id: newId('view'), name: 'Grid' },
      },
    },
  });
  expect(response.statusCode, response.body).toBe(200);
  const command = await server.app.inject({
    method: 'POST',
    url: `/api/databases/${databaseId}/commands`,
    headers: server.owner.headers,
    payload: {
      clientId: newId('client'),
      commands: [
        {
          id: newId('command'),
          groupId: newId('action'),
          kind: 'table.create',
          table: {
            id: tableId,
            name: 'Deals',
            fields: [
              {
                id: newId('field'),
                name: 'Title',
                type: 'text',
                source: { column: 'title', sourceType: '' },
              },
            ],
            view: { id: newId('view'), name: 'Grid' },
            source: { sourceId: source.id, select: select('deals'), keyColumns: ['id'], everyMinutes: 15 },
          },
        },
      ],
    },
  });
  expect(command.statusCode, command.body).toBe(200);
  expect(command.json().results[0]?.status, command.body).toBe('applied');
  return tableId;
}

async function expireConnection() {
  const actor = { orgId: server.owner.info.org.id, userId: server.owner.userId };
  const accountValues = { apiDomain: companyDomain };
  const account = await pipedrive.account(activeAccess, AbortSignal.timeout(30_000), accountValues);
  await withTransaction(server.pool, (db) =>
    saveConnection(server.ctx, db, actor, 'pipedrive', account, {
      accessToken: activeAccess,
      refreshToken: [...refresh].at(-1)!,
      expiresAt: Date.now() - 1_000,
      scope: 'deals:read contacts:read',
      accountValues,
    }),
  );
}

describe('Pipedrive app sources through a connected account', () => {
  it('connects, saves only a connection reference, and reads deals from the company host', async () => {
    const id = await connect();
    const source = await create(id);
    expect(source.secrets).toEqual([]);
    expect(source.connection).toMatchObject({
      settings: { connectionId: id, connectedBy: server.owner.info.user.name },
    });
    grants.length = 0;
    dataRequests.length = 0;
    const tested = await server.app.inject({
      method: 'POST',
      url: `/api/sources/${source.id}/test`,
      headers: server.owner.headers,
    });
    expect(tested.json().ok).toBe(true);
    safe(tested.json());
    const rows = await readDeals(source);
    expect(rows.map((row) => row.values)).toEqual([{ id: 1, title: 'First' }]);
    const reads = dataRequests.filter((request) => request.path === '/api/v2/deals');
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((request) => request.host === 'acme.pipedrive.com' && request.key === '')).toBe(true);
    expect(reads.every((request) => issued.has(request.bearer))).toBe(true);
    expect(dataRequests.some((request) => request.path === '/api/v1/users/me')).toBe(true);
    expect(dataRequests.every((request) => request.path.startsWith('/api/'))).toBe(true);
    safe(rows);
  });

  it('refreshes once after the API refuses the access token, then retries the request', async () => {
    expiresIn = 3_600;
    const id = await connect();
    const source = await create(id);
    grants.length = 0;
    expireOnce = true;
    const rows = await readDeals(source);
    expect(rows).toHaveLength(1);
    expect(grants).toEqual(['refresh_token']);
    const stored = await query<{ broken_at: Date | null }>(
      server.pool,
      sql`SELECT broken_at FROM ${ident(server.schemas.app, 'oauth_connections')} WHERE id = ${id}`,
    );
    expect(stored.rows[0]?.broken_at).toBeNull();
    safe(rows);
  });

  describe.each([
    { when: 'before the first API request', expired: true },
    { when: 'after the API refuses the access token', expired: false },
  ])('when renewing $when', ({ expired }) => {
    it.each([
      { status: 503, error: 'temporarily_unavailable', messageKey: 'sources.app.read' },
      { status: 503, error: 'invalid_grant', messageKey: 'sources.app.read' },
      { status: 400, error: 'invalid_client', messageKey: 'sources.app.appRefused' },
      { status: 401, error: undefined, messageKey: 'sources.app.appRefused' },
    ])(
      'reports a token response of $status $error without breaking the connection',
      async ({ status, error, messageKey }) => {
        expiresIn = 3_600;
        const id = await connect();
        const source = await create(id);
        const tableId = await scheduledDeals(source);
        if (expired) await expireConnection();
        grants.length = 0;
        dataRequests.length = 0;
        refreshError = { status, error };
        refuseAccess = !expired;
        const expected = {
          messageKey,
          ...(messageKey === 'sources.app.appRefused' ? { params: { app: 'Pipedrive' } } : {}),
        };

        const job = (await claimSyncs(server.ctx, 100)).find((job) => job.table_id === tableId);
        expect(job).toBeDefined();
        await runSync(server.ctx, job!);
        const synced = await query<{ status: TableSource['status'] }>(
          server.pool,
          sql`SELECT status FROM ${ident(server.schemas.app, 'table_sources')} WHERE table_id = ${tableId}`,
        );
        const syncStatus = synced.rows[0]!.status;
        expect.soft(syncStatus).toMatchObject({ state: 'failed', error: expected });
        safe(syncStatus);

        const preview = await server.app.inject({
          method: 'POST',
          url: `/api/sources/${source.id}/preview`,
          headers: server.owner.headers,
          payload: { select: select('deals') },
        });
        expect(preview.statusCode, preview.body).toBe(503);
        expect.soft(preview.json().error).toMatchObject({ code: 'unavailable', ...expected });
        safe(preview.json());

        const tested = await server.app.inject({
          method: 'POST',
          url: `/api/sources/${source.id}/test`,
          headers: server.owner.headers,
        });
        if (expired) {
          expect(tested.statusCode, tested.body).toBe(503);
          expect.soft(tested.json().error).toMatchObject({ code: 'unavailable', ...expected });
          expect(dataRequests).toEqual([]);
        } else {
          expect(tested.statusCode, tested.body).toBe(200);
          expect.soft(tested.json()).toMatchObject({
            ok: false,
            steps: expect.arrayContaining([expect.objectContaining({ ...expected, status: 'failed' })]),
          });
          expect(tested.body).not.toContain('"messageKey":"drives.');
          expect(dataRequests).toHaveLength(3);
        }
        expect(grants).toEqual(['refresh_token', 'refresh_token', 'refresh_token']);
        safe(tested.json());

        const stored = await query<{ broken_at: Date | null }>(
          server.pool,
          sql`SELECT broken_at FROM ${ident(server.schemas.app, 'oauth_connections')} WHERE id = ${id}`,
        );
        expect(stored.rows[0]?.broken_at).toBeNull();
      },
    );
  });

  it('asks the connecting person to reconnect after a refused refresh', async () => {
    const id = await connect();
    const source = await create(id);
    refuseRefresh = true;
    const tested = await server.app.inject({
      method: 'POST',
      url: `/api/sources/${source.id}/test`,
      headers: server.owner.headers,
    });
    expect(tested.json().error).toMatchObject({
      messageKey: 'sources.app.reconnect',
      params: { name: server.owner.info.user.name },
    });
    safe(tested.json());
    const stored = await query<{ broken_at: Date | null }>(
      server.pool,
      sql`SELECT broken_at FROM ${ident(server.schemas.app, 'oauth_connections')} WHERE id = ${id}`,
    );
    expect(stored.rows[0]?.broken_at).not.toBeNull();
  });

  it('reads from the new company host when a refresh names another', async () => {
    const id = await connect();
    const source = await create(id);
    companyDomain = 'https://other-company.pipedrive.com';
    dataRequests.length = 0;
    const rows = await readDeals(source);
    expect(rows).toHaveLength(1);
    expect(
      dataRequests
        .filter((request) => request.path === '/api/v2/deals')
        .every((request) => request.host === 'other-company.pipedrive.com'),
    ).toBe(true);
    const context = await appConnectionContext(server.ctx, server.owner.info.org.id, {
      connection: source.connection!,
      secrets: {},
    });
    expect(context.accountValues).toEqual({ apiDomain: 'https://other-company.pipedrive.com' });
    safe(rows);
  });

  it('switches the definitions retry and all record pages to the company host returned after a 401', async () => {
    expiresIn = 3_600;
    const id = await connect();
    const source = await create(id);
    const expired = activeAccess;
    companyDomain = 'https://renamed.pipedrive.com';
    pageDeals = true;
    grants.length = 0;
    dataRequests.length = 0;

    expect((await readDeals(source)).map((row) => row.values)).toEqual([
      { id: 1, title: 'First' },
      { id: 2, title: 'Second' },
    ]);
    expect(grants).toEqual(['refresh_token']);
    expect(dataRequests.map(({ path, cursor, host, bearer }) => [path, cursor, host, bearer])).toEqual([
      ['/api/v2/dealFields', null, 'acme.pipedrive.com', expired],
      ['/api/v2/dealFields', null, 'renamed.pipedrive.com', activeAccess],
      ['/api/v2/deals', null, 'renamed.pipedrive.com', activeAccess],
      ['/api/v2/deals', 'next-deals', 'renamed.pipedrive.com', activeAccess],
    ]);
  });

  it('reports objects the token’s scopes do not cover without failing the source', async () => {
    const id = await connect();
    const source = await create(id);
    scopeDenied = true;
    const tested = await server.app.inject({
      method: 'POST',
      url: `/api/sources/${source.id}/test`,
      headers: server.owner.headers,
    });
    expect(tested.json().ok).toBe(true);
    expect(tested.json().steps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: 'skipped',
          messageKey: 'sources.app.objectNotAllowed',
          params: expect.objectContaining({ object: 'deals' }),
        }),
      ]),
    );
    safe(tested.json());
    const stored = await query<{ broken_at: Date | null }>(
      server.pool,
      sql`SELECT broken_at FROM ${ident(server.schemas.app, 'oauth_connections')} WHERE id = ${id}`,
    );
    expect(stored.rows[0]?.broken_at).toBeNull();
  });

  it('refuses another person’s connection, one from another organization, and supplied secrets', async () => {
    const member = await server.addMember();
    const otherId = await connect(member);
    const own = await connect();
    for (const id of [otherId, newId('connection')]) {
      for (const url of ['/api/sources', '/api/sources/test']) {
        const response = await server.app.inject({
          method: 'POST',
          url,
          headers: server.owner.headers,
          payload: draft(id),
        });
        expect(response.statusCode).toBe(422);
        expect(response.json().error.messageKey).toBe('sources.app.connectionRequired');
        safe(response.json());
      }
    }
    const orgId = newId('org');
    await query(
      server.pool,
      sql`INSERT INTO ${ident(server.schemas.app, 'orgs')} (id, name) VALUES (${orgId}, 'Other organization')`,
    );
    await query(
      server.pool,
      sql`UPDATE ${ident(server.schemas.app, 'oauth_connections')} SET org_id = ${orgId} WHERE id = ${own}`,
    );
    const crossOrg = await server.app.inject({
      method: 'POST',
      url: '/api/sources',
      headers: server.owner.headers,
      payload: draft(own),
    });
    expect(crossOrg.json().error.messageKey).toBe('sources.app.connectionRequired');
    safe(crossOrg.json());
    await query(
      server.pool,
      sql`UPDATE ${ident(server.schemas.app, 'oauth_connections')} SET org_id = ${server.owner.info.org.id} WHERE id = ${own}`,
    );
    const supplied = await server.app.inject({
      method: 'POST',
      url: '/api/sources',
      headers: server.owner.headers,
      payload: { ...draft(own), secrets: { token: randomBytes(20).toString('hex') } },
    });
    expect(supplied.json().error.messageKey).toBe('sources.app.connectionSecrets');
    const source = await create(own);
    const update = await server.app.inject({
      method: 'PATCH',
      url: `/api/sources/${source.id}`,
      headers: server.owner.headers,
      payload: { connection: draft(otherId).connection },
    });
    expect(update.json().error.messageKey).toBe('sources.app.connectionRequired');
    safe(update.json());
  });

  it('keeps the API token option working exactly as before', async () => {
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/sources',
      headers: server.owner.headers,
      payload: {
        name: 'Keyed deals',
        access: 'creators',
        connection: { kind: 'app', app: 'pipedrive', settings: {} },
        secrets: { apiKey },
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    const source = response.json<SourceMeta>();
    expect(source.secrets).toEqual(['apiKey']);
    dataRequests.length = 0;
    const tested = await server.app.inject({
      method: 'POST',
      url: `/api/sources/${source.id}/test`,
      headers: server.owner.headers,
    });
    expect(tested.json().ok).toBe(true);
    safe(tested.json());
    expect(dataRequests[0]?.path).toBe('/v1/users/me');
    expect(dataRequests.every((request) => request.key === apiKey && request.bearer === '')).toBe(true);
    expect(dataRequests.some((request) => request.path === '/api/v2/deals')).toBe(true);
    expect(grants).toEqual([]);
  });
});
