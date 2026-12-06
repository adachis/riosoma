import { generateKeyPairSync } from 'node:crypto';
import {
  AppConnection,
  newId,
  type CommandBatchResult,
  type DatabaseSchema,
  type SourceMeta,
  type SourceObject,
  type SourcePreview,
} from '@riosoma/contracts';
import { createAppConnector, registerConnector } from '@riosoma/connectors';
import type { FileNetwork } from '@riosoma/connectors/internal/files/network.js';
import { ident, query, sql, withTransaction } from '@riosoma/db';
import { startTestPostgres } from '@riosoma/testkit';
import { expect, it } from 'vitest';
import { startServer } from '../test/fixture.js';
import { saveConnection } from '../oauth/connections.js';
import { checkSecrets } from './store.js';
import { claimSyncs, runSync } from './sync.js';
import { retargets } from './target.js';

it('accepts Google Ads with or without a legacy developer token and rejects pasted OAuth tokens', () => {
  const connection = AppConnection.parse({
    kind: 'app',
    app: 'google-ads',
    settings: { customerId: '204', connectionId: 'fixture' },
  });
  expect(() => checkSecrets(connection, {})).not.toThrow();
  expect(() => checkSecrets(connection, { apiKey: 'fixture-developer' })).not.toThrow();
  expect(() => checkSecrets(connection, { refreshToken: 'fixture-refresh' })).toThrow(
    expect.objectContaining({ messageKey: 'sources.app.connectionSecrets' }),
  );
});

it('treats a changed report account as retargeting while the reading window stays free', () => {
  const ga4 = AppConnection.parse({ kind: 'app', app: 'ga4', settings: { propertyId: '111' } });
  const ga4With = (settings: Record<string, string>) =>
    AppConnection.parse({ kind: 'app', app: 'ga4', settings: { propertyId: '111', ...settings } });
  expect(retargets(ga4, ga4With({ windowDays: '14' }))).toBe(false);
  expect(retargets(ga4, ga4With({ propertyId: '999' }))).toBe(true);
  expect(retargets(ga4, ga4With({ auth: 'google', connectionId: 'fixture' }))).toBe(true);
  const ads = AppConnection.parse({
    kind: 'app',
    app: 'google-ads',
    settings: { customerId: '204', loginCustomerId: '903', connectionId: 'fixture' },
  });
  const adsWith = (settings: Record<string, string>) =>
    AppConnection.parse({
      kind: 'app',
      app: 'google-ads',
      settings: { customerId: '204', loginCustomerId: '903', connectionId: 'fixture', ...settings },
    });
  expect(retargets(ads, adsWith({ windowDays: '7' }))).toBe(false);
  expect(retargets(ads, adsWith({ customerId: '205' }))).toBe(true);
  expect(retargets(ads, adsWith({ loginCustomerId: '904' }))).toBe(true);
  expect(retargets(ads, adsWith({ connectionId: 'other' }))).toBe(true);
  const ga4OAuth = AppConnection.parse({
    kind: 'app',
    app: 'ga4',
    settings: { propertyId: '111', auth: 'google', connectionId: 'fixture' },
  });
  const ga4OAuthWith = (settings: Record<string, string>) =>
    AppConnection.parse({
      kind: 'app',
      app: 'ga4',
      settings: { propertyId: '111', auth: 'google', connectionId: 'fixture', ...settings },
    });
  expect(retargets(ga4OAuth, ga4OAuthWith({ windowDays: '14' }))).toBe(false);
  expect(retargets(ga4OAuth, ga4OAuthWith({ connectionId: 'other' }))).toBe(true);
  expect(
    retargets(
      ads,
      AppConnection.parse({
        kind: 'app',
        app: 'google-ads',
        settings: { customerId: '204', connectionId: 'fixture' },
      }),
    ),
  ).toBe(true);
});

it('creates a report table, refreshes rows by dimension key, and applies only complete date ranges', async () => {
  const kit = await startTestPostgres();
  const server = await startServer(kit, 'report_sources');
  let round = 1;
  const network: FileNetwork = {
    allowsAddress: () => true,
    check: async () => ({ address: '127.0.0.1', family: 4 }),
    async request(request) {
      const { hostname, pathname } = request.url;
      const body = JSON.parse(hostname === 'analyticsdata.googleapis.com' ? (request.body ?? '{}') : '{}');
      const account = body.dateRanges?.[0]?.startDate === 'yesterday';
      const status = round === 2 && body.offset === '1' ? 429 : 200;
      const row = (date: string, sessions: string, channel = 'Organic Search') => ({
        dimensionValues: [{ value: date }, { value: channel }],
        metricValues: [{ value: sessions }, { value: '0' }],
      });
      const latest = row('20260308', String(round));
      let document;
      if (hostname === 'oauth2.googleapis.com') document = { access_token: 'fixture-read', expires_in: 3600 };
      else if (pathname.endsWith('/metadata'))
        document = {
          dimensions: [{ apiName: 'sessionDefaultChannelGroup' }],
          metrics: ['sessions', 'totalUsers'].map((apiName) => ({ apiName, type: 'TYPE_INTEGER' })),
        };
      else if (account) document = { metadata: { timeZone: 'America/Los_Angeles' } };
      else if (status === 429) document = { error: { status: 'RESOURCE_EXHAUSTED' } };
      else if (round === 2) document = { rowCount: 2, rows: [latest] };
      else if (round === 4) document = { rowCount: 0, metadata: { subjectToThresholding: true } };
      else if (body.dateRanges[0].startDate <= '2026-02-08')
        document = { rowCount: 3, rows: [row('20260208', '9007199254740993'), row('20260307', '3'), latest] };
      else document = { rowCount: 1, rows: [latest] };
      return {
        url: request.url,
        status,
        headers: {},
        body: (async function* () {
          yield Buffer.from(JSON.stringify(document));
        })(),
        close() {},
      };
    },
  };
  registerConnector(
    createAppConnector({ network, now: () => Date.parse('2026-03-09T08:00:00Z'), retries: 0 }),
  );
  try {
    const headers = server.owner.headers;
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/databases',
      headers,
      payload: {
        id: newId('database'),
        name: 'Report data',
        table: {
          id: newId('table'),
          name: 'Local',
          fields: [{ id: newId('field'), name: 'Name', type: 'text' }],
          view: { id: newId('view'), name: 'Grid' },
        },
      },
    });
    expect(created.statusCode, created.body).toBe(200);
    const database = created.json<DatabaseSchema>().database.id;
    const connection = { kind: 'app', app: 'ga4', settings: { propertyId: '781' } };
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const serviceAccountJson = JSON.stringify({
      // A throwaway key generated for this test.
      // nosemgrep: generic.secrets.security.detected-google-gcm-service-account.detected-google-gcm-service-account
      type: 'service_account',
      client_email: 'reports@example.iam.gserviceaccount.com',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    });
    const source = await server.app.inject({
      method: 'POST',
      url: '/api/sources',
      headers,
      payload: { name: 'Analytics', connection, secrets: { serviceAccountJson } },
    });
    expect(source.statusCode, source.body).toBe(200);
    const sourceId = source.json<SourceMeta>().id;
    const setup = await server.app.inject({
      method: 'POST',
      url: `/api/sources/${sourceId}/report-setup`,
      headers,
      payload: { connection, action: { kind: 'fields' } },
    });
    expect(setup.statusCode, setup.body).toBe(200);
    expect(setup.json().metrics).toContainEqual(expect.objectContaining({ name: 'sessions' }));
    expect(setup.body.includes('fixture-read')).toBe(false);
    const loaded = await server.app.inject({
      method: 'GET',
      url: `/api/sources/${sourceId}/objects`,
      headers,
    });
    const [{ name, schema }] = loaded.json<[SourceObject]>();
    const select = { kind: 'object', object: { name, schema } };
    const preview = await server.app.inject({
      method: 'POST',
      url: `/api/sources/${sourceId}/preview`,
      headers,
      payload: { select },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json<SourcePreview>()).toMatchObject({
      fixedKey: true,
      keyCandidates: [['date', 'sessionDefaultChannelGroup']],
    });
    const table = newId('table');
    const field = newId('field');
    const fieldFor = {
      id: field,
      name: 'Sessions',
      type: 'text',
      source: { column: 'sessions', sourceType: '' },
    };
    async function command(operation: Record<string, unknown>) {
      const result = await server.app.inject({
        method: 'POST',
        url: `/api/databases/${database}/commands`,
        headers,
        payload: {
          clientId: newId('client'),
          commands: [{ id: newId('command'), groupId: newId('action'), ...operation }],
        },
      });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json<CommandBatchResult>().results[0]).toMatchObject({ status: 'applied' });
    }
    await command({
      kind: 'table.create',
      table: {
        id: table,
        name: 'Sessions by channel',
        fields: [fieldFor],
        view: { id: newId('view'), name: 'Grid' },
        source: { sourceId, select, keyColumns: ['date', 'sessionDefaultChannelGroup'], everyMinutes: null },
      },
    });
    async function sync() {
      await command({ kind: 'table.sync', tableId: table });
      for (const job of await claimSyncs(server.ctx, 20)) await runSync(server.ctx, job);
      const result = await query<{ fetch_state: unknown; status: { state: string } }>(
        server.pool,
        sql`SELECT fetch_state, status FROM ${ident(server.schemas.app, 'table_sources')} WHERE table_id = ${table}`,
      );
      return result.rows[0]!;
    }
    async function rows() {
      const result = await query<{ id: string; day: string; amount: string }>(
        server.pool,
        sql`SELECT r.__id AS id, r.__source_key::jsonb ->> 0 AS day, to_jsonb(r) ->> f.column_name AS amount
        FROM ${ident(server.schemas.data, table)} r
        JOIN ${ident(server.schemas.app, 'fields')} f ON f.id = ${field}
        WHERE NOT r.__source_gone ORDER BY day`,
      );
      return result.rows;
    }
    const first = await sync();
    expect(first.status.state).toBe('idle');
    const original = await rows();
    expect(original.map(({ day, amount }) => [day, amount])).toEqual([
      ['2026-02-08', '9007199254740993'],
      ['2026-03-07', '3'],
      ['2026-03-08', '1'],
    ]);
    round = 2;
    const failed = await sync();
    expect(failed.status.state).toBe('failed');
    expect(failed.fetch_state).toEqual(first.fetch_state);
    expect(await rows()).toEqual(original);
    round = 3;
    expect((await sync()).status.state).toBe('idle');
    expect(await rows()).toEqual([original[0], { ...original[2], amount: '3' }]);
    round = 4;
    const thresholded = await sync();
    expect(thresholded.status).toMatchObject({ state: 'idle', warnings: ['sources.report.thresholded'] });
    expect(thresholded.fetch_state).toBeNull();
    expect(await rows()).toEqual([original[0], { ...original[2], amount: '3' }]);
  } finally {
    await server.close();
    await kit.stop();
  }
});

it('keeps a stored report key on its saved property through setup and edits', async () => {
  const kit = await startTestPostgres();
  const server = await startServer(kit, 'report_key_targets');
  const seenPaths: string[] = [];
  const network: FileNetwork = {
    allowsAddress: () => true,
    check: async () => ({ address: '127.0.0.1', family: 4 }),
    async request(request) {
      seenPaths.push(request.url.pathname);
      const document =
        request.url.hostname === 'oauth2.googleapis.com'
          ? { access_token: 'fixture-token', expires_in: 3600 }
          : request.url.pathname.endsWith('/metadata')
            ? {
                dimensions: [{ apiName: 'eventName' }],
                metrics: [{ apiName: 'sessions', type: 'TYPE_INTEGER' }],
              }
            : { rowCount: 0, metadata: { timeZone: 'UTC' } };
      return {
        url: request.url,
        status: 200,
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
    const headers = server.owner.headers;
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const serviceAccountJson = JSON.stringify({
      // A throwaway key generated for this test.
      // nosemgrep: generic.secrets.security.detected-google-gcm-service-account.detected-google-gcm-service-account
      type: 'service_account',
      client_email: 'reports@example.iam.gserviceaccount.com',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    });
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/sources',
      headers,
      payload: {
        name: 'GA4 111',
        connection: { kind: 'app', app: 'ga4', settings: { propertyId: '111' } },
        secrets: { serviceAccountJson },
      },
    });
    expect(created.statusCode, created.body).toBe(200);
    const sourceId = created.json<SourceMeta>().id;
    const setup = (settings: Record<string, string>, secrets: Record<string, string>) =>
      server.app.inject({
        method: 'POST',
        url: `/api/sources/${sourceId}/report-setup`,
        headers,
        payload: {
          connection: { kind: 'app', app: 'ga4', settings },
          secrets,
          action: { kind: 'fields' },
        },
      });

    // The stored key reads the property it was saved with.
    seenPaths.length = 0;
    const same = await setup({ propertyId: '111' }, {});
    expect(same.statusCode, same.body).toBe(200);
    expect(seenPaths).toContain('/v1beta/properties/111/metadata');

    // A different property is refused before anything is sent, and the stored key never follows.
    seenPaths.length = 0;
    const probe = await setup({ propertyId: '999' }, {});
    expect(probe.statusCode).toBe(422);
    expect(probe.json()).toMatchObject({ error: { messageKey: 'sources.app.secretMissing' } });
    expect(seenPaths).toEqual([]);

    // Re-entering the key allows the new target.
    const moved = await setup({ propertyId: '999' }, { serviceAccountJson });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(seenPaths).toContain('/v1beta/properties/999/metadata');

    // Editing the window keeps the stored key; moving the property asks for it again.
    const window = await server.app.inject({
      method: 'PATCH',
      url: `/api/sources/${sourceId}`,
      headers,
      payload: {
        connection: { kind: 'app', app: 'ga4', settings: { propertyId: '111', windowDays: '14' } },
      },
    });
    expect(window.statusCode, window.body).toBe(200);
    const retarget = await server.app.inject({
      method: 'PATCH',
      url: `/api/sources/${sourceId}`,
      headers,
      payload: { connection: { kind: 'app', app: 'ga4', settings: { propertyId: '999' } } },
    });
    expect(retarget.statusCode).toBe(422);
    expect(retarget.json()).toMatchObject({ error: { messageKey: 'sources.secretsReenter' } });
    const reenter = await server.app.inject({
      method: 'PATCH',
      url: `/api/sources/${sourceId}`,
      headers,
      payload: {
        connection: { kind: 'app', app: 'ga4', settings: { propertyId: '999' } },
        secrets: { serviceAccountJson },
      },
    });
    expect(reenter.statusCode, reenter.body).toBe(200);
  } finally {
    await server.close();
    await kit.stop();
  }
});

it('lists Google Ads accounts with stored secrets only for the saved credential identity', async () => {
  const kit = await startTestPostgres();
  const server = await startServer(kit, 'report_ads_targets');
  server.ctx.config.oauthApps = {
    ...server.ctx.config.oauthApps,
    'google-ads': { clientId: 'example-client', clientSecret: 'example-secret' },
  };
  const seen: Array<{ path: string; developerToken?: string; loginCustomerId?: string }> = [];
  const network: FileNetwork = {
    allowsAddress: () => true,
    check: async () => ({ address: '127.0.0.1', family: 4 }),
    async request(request) {
      seen.push({
        path: request.url.pathname,
        developerToken: request.headers['developer-token'],
        loginCustomerId: request.headers['login-customer-id'],
      });
      const document = request.url.pathname.endsWith('listAccessibleCustomers')
        ? { resourceNames: ['customers/903'] }
        : [{ results: [{ customerClient: { id: '204', descriptiveName: 'Shop' } }] }];
      return {
        url: request.url,
        status: 200,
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
    const headers = server.owner.headers;
    await withTransaction(server.pool, (db) =>
      saveConnection(
        server.ctx,
        db,
        { orgId: server.owner.info.org.id, userId: server.owner.userId },
        'google-ads',
        { id: 'ads-account', name: 'Ads account', email: null },
        { accessToken: 'fixture-ads', refreshToken: null, expiresAt: null, scope: '' },
      ),
    );
    const storedConnection = await query<{ id: string }>(
      server.pool,
      sql`SELECT id FROM ${ident(server.schemas.app, 'oauth_connections')} WHERE provider = 'google-ads'`,
    );
    const connectionId = storedConnection.rows[0]!.id;
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/sources',
      headers,
      payload: {
        name: 'Ads 204',
        connection: {
          kind: 'app',
          app: 'google-ads',
          settings: { customerId: '204', loginCustomerId: '903', connectionId },
        },
        secrets: { apiKey: 'stored-developer' },
      },
    });
    expect(created.statusCode, created.body).toBe(200);
    const sourceId = created.json<SourceMeta>().id;
    const list = (settings: Record<string, string>) =>
      server.app.inject({
        method: 'POST',
        url: `/api/sources/${sourceId}/report-setup`,
        headers,
        payload: {
          connection: { kind: 'app', app: 'google-ads', settings: { connectionId, ...settings } },
          secrets: {},
          action: { kind: 'accounts' },
        },
      });

    // The saved identity lists accounts with the stored developer token, even with the picked
    // customer left unset.
    seen.length = 0;
    const saved = await list({ loginCustomerId: '903' });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({ kind: 'accounts', accounts: [{ value: '204' }] });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((call) => call.developerToken === 'stored-developer')).toBe(true);

    // A different login customer or customer never borrows the stored developer token.
    for (const settings of [
      { loginCustomerId: '904' },
      { loginCustomerId: '903', customerId: '205' },
    ] as Array<Record<string, string>>) {
      seen.length = 0;
      const moved = await list(settings);
      expect(moved.statusCode, moved.body).toBe(200);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((call) => call.developerToken === undefined)).toBe(true);
    }

    // A connection the person does not own is refused before anything is sent.
    seen.length = 0;
    const foreign = await server.app.inject({
      method: 'POST',
      url: `/api/sources/${sourceId}/report-setup`,
      headers,
      payload: {
        connection: {
          kind: 'app',
          app: 'google-ads',
          settings: { connectionId: newId('connection'), loginCustomerId: '903' },
        },
        secrets: {},
        action: { kind: 'accounts' },
      },
    });
    expect(foreign.statusCode).toBe(422);
    expect(seen).toEqual([]);
  } finally {
    await server.close();
    await kit.stop();
  }
});

it('keeps a stored developer token on its saved OAuth connection through setup and edits', async () => {
  const kit = await startTestPostgres();
  const server = await startServer(kit, 'report_connection_targets');
  server.ctx.config.oauthApps = {
    ...server.ctx.config.oauthApps,
    'google-ads': { clientId: 'example-client', clientSecret: 'example-secret' },
  };
  const seen: Array<{ path: string; developerToken?: string }> = [];
  const network: FileNetwork = {
    allowsAddress: () => true,
    check: async () => ({ address: '127.0.0.1', family: 4 }),
    async request(request) {
      seen.push({ path: request.url.pathname, developerToken: request.headers['developer-token'] });
      const document = request.url.pathname.endsWith('/googleAdsFields/campaign')
        ? { metrics: ['metrics.clicks'], segments: ['segments.device'], attributeResources: [] }
        : request.url.pathname.endsWith('listAccessibleCustomers')
          ? { resourceNames: ['customers/903'] }
          : request.url.pathname.endsWith('googleAds:searchStream')
            ? [{ results: [{ customerClient: { id: '204', descriptiveName: 'Shop' } }] }]
            : {
                results: [
                  { name: 'metrics.clicks', category: 'METRIC', dataType: 'INT64' },
                  { name: 'segments.device', category: 'SEGMENT', dataType: 'ENUM' },
                ],
              };
      return {
        url: request.url,
        status: 200,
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
    const member = await server.addMember();
    await query(
      server.pool,
      sql`UPDATE ${ident(server.schemas.app, 'memberships')} SET admin_roles = ARRAY['data_sources'] WHERE user_id = ${member.userId}`,
    );
    await withTransaction(server.pool, async (db) => {
      await saveConnection(
        server.ctx,
        db,
        { orgId: server.owner.info.org.id, userId: server.owner.userId },
        'google-ads',
        { id: 'owner-ads', name: 'Owner Ads', email: null },
        { accessToken: 'owner-token', refreshToken: null, expiresAt: null, scope: '' },
      );
      await saveConnection(
        server.ctx,
        db,
        { orgId: member.info.org.id, userId: member.userId },
        'google-ads',
        { id: 'member-ads', name: 'Member Ads', email: null },
        { accessToken: 'member-token', refreshToken: null, expiresAt: null, scope: '' },
      );
    });
    const connectionIdOf = async (userId: string, accountId: string) =>
      (
        await query<{ id: string }>(
          server.pool,
          sql`SELECT id FROM ${ident(server.schemas.app, 'oauth_connections')} WHERE user_id = ${userId} AND account_id = ${accountId}`,
        )
      ).rows[0]!.id;
    const ownerConn = await connectionIdOf(server.owner.userId, 'owner-ads');
    const memberConn = await connectionIdOf(member.userId, 'member-ads');
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/sources',
      headers: server.owner.headers,
      payload: {
        name: 'Owner Ads',
        access: 'admins',
        connection: {
          kind: 'app',
          app: 'google-ads',
          settings: { customerId: '204', loginCustomerId: '903', connectionId: ownerConn },
        },
        secrets: { apiKey: 'owner-secret-developer-token' },
      },
    });
    expect(created.statusCode, created.body).toBe(200);
    const sourceId = created.json<SourceMeta>().id;
    const settingsWith = (connectionId: string) => ({
      customerId: '204',
      loginCustomerId: '903',
      connectionId,
    });
    const setup = (headers: Record<string, string>, connectionId: string, action: Record<string, unknown>) =>
      server.app.inject({
        method: 'POST',
        url: `/api/sources/${sourceId}/report-setup`,
        headers,
        payload: {
          connection: { kind: 'app', app: 'google-ads', settings: settingsWith(connectionId) },
          secrets: {},
          action,
        },
      });
    const fields = { kind: 'fields', level: 'campaign' };
    const validate = {
      kind: 'validate',
      report: {
        name: 'Devices',
        level: 'campaign',
        dimensions: ['segments.device'],
        metrics: ['metrics.clicks'],
      },
    };

    // The saved connection reads with its stored developer token.
    seen.length = 0;
    const saved = await setup(server.owner.headers, ownerConn, fields);
    expect(saved.statusCode, saved.body).toBe(200);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((call) => call.developerToken === 'owner-secret-developer-token')).toBe(true);

    // Another admin's connection never borrows the stored token, whatever the setup action.
    for (const action of [fields, validate, { kind: 'accounts' }]) {
      seen.length = 0;
      const moved = await setup(member.headers, memberConn, action);
      expect(moved.statusCode, moved.body).toBe(200);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((call) => call.developerToken === undefined)).toBe(true);
    }

    // A connection the editor does not own is refused before anything is sent.
    seen.length = 0;
    const foreign = await server.app.inject({
      method: 'PATCH',
      url: `/api/sources/${sourceId}`,
      headers: server.owner.headers,
      payload: { connection: { kind: 'app', app: 'google-ads', settings: settingsWith(memberConn) } },
    });
    expect(foreign.statusCode).toBe(422);
    expect(foreign.json()).toMatchObject({ error: { messageKey: 'sources.app.connectionRequired' } });
    expect(seen).toEqual([]);

    // Reconnecting the same person replaces the connection; the stored token stays behind.
    await withTransaction(server.pool, (db) =>
      saveConnection(
        server.ctx,
        db,
        { orgId: server.owner.info.org.id, userId: server.owner.userId },
        'google-ads',
        { id: 'owner-ads-2', name: 'Owner Ads 2', email: null },
        { accessToken: 'owner-token-2', refreshToken: null, expiresAt: null, scope: '' },
      ),
    );
    const replacementConn = await connectionIdOf(server.owner.userId, 'owner-ads-2');
    expect(replacementConn).not.toBe(ownerConn);
    seen.length = 0;
    const replaced = await setup(server.owner.headers, replacementConn, fields);
    expect(replaced.statusCode, replaced.body).toBe(200);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((call) => call.developerToken === undefined)).toBe(true);

    // Moving the source to the replacement connection drops the stored token instead of carrying it.
    const retarget = await server.app.inject({
      method: 'PATCH',
      url: `/api/sources/${sourceId}`,
      headers: server.owner.headers,
      payload: { connection: { kind: 'app', app: 'google-ads', settings: settingsWith(replacementConn) } },
    });
    expect(retarget.statusCode, retarget.body).toBe(200);
    expect(retarget.json<SourceMeta>().secrets).toEqual([]);

    // Re-entering a developer token stores it for the replacement connection only.
    const reenter = await server.app.inject({
      method: 'PATCH',
      url: `/api/sources/${sourceId}`,
      headers: server.owner.headers,
      payload: {
        connection: { kind: 'app', app: 'google-ads', settings: settingsWith(replacementConn) },
        secrets: { apiKey: 'replacement-developer' },
      },
    });
    expect(reenter.statusCode, reenter.body).toBe(200);
    seen.length = 0;
    const reread = await setup(server.owner.headers, replacementConn, fields);
    expect(reread.statusCode, reread.body).toBe(200);
    expect(seen.every((call) => call.developerToken === 'replacement-developer')).toBe(true);

    // An admin may move the source to their own connection, but the stored token is dropped, not carried.
    const takeover = await server.app.inject({
      method: 'PATCH',
      url: `/api/sources/${sourceId}`,
      headers: member.headers,
      payload: { connection: { kind: 'app', app: 'google-ads', settings: settingsWith(memberConn) } },
    });
    expect(takeover.statusCode, takeover.body).toBe(200);
    expect(takeover.json<SourceMeta>().secrets).toEqual([]);
    seen.length = 0;
    const after = await setup(member.headers, memberConn, fields);
    expect(after.statusCode, after.body).toBe(200);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((call) => call.developerToken === undefined)).toBe(true);
  } finally {
    await server.close();
    await kit.stop();
  }
});

it('drops a stored GA4 service account key when the source moves to a connected account', async () => {
  const kit = await startTestPostgres();
  const server = await startServer(kit, 'report_ga4_connection');
  server.ctx.config.oauthApps = {
    ...server.ctx.config.oauthApps,
    'google-analytics': { clientId: 'example-client', clientSecret: 'example-secret' },
  };
  const network: FileNetwork = {
    allowsAddress: () => true,
    check: async () => ({ address: '127.0.0.1', family: 4 }),
    async request(request) {
      const document = request.url.pathname.endsWith('/metadata')
        ? {
            dimensions: [{ apiName: 'eventName' }],
            metrics: [{ apiName: 'sessions', type: 'TYPE_INTEGER' }],
          }
        : { rowCount: 0, metadata: { timeZone: 'UTC' } };
      return {
        url: request.url,
        status: 200,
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
    const headers = server.owner.headers;
    await withTransaction(server.pool, (db) =>
      saveConnection(
        server.ctx,
        db,
        { orgId: server.owner.info.org.id, userId: server.owner.userId },
        'google-analytics',
        { id: 'ga-account', name: 'GA Account', email: null },
        { accessToken: 'ga-token', refreshToken: null, expiresAt: null, scope: '' },
      ),
    );
    const connectionId = (
      await query<{ id: string }>(
        server.pool,
        sql`SELECT id FROM ${ident(server.schemas.app, 'oauth_connections')} WHERE provider = 'google-analytics'`,
      )
    ).rows[0]!.id;
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const serviceAccountJson = JSON.stringify({
      // A throwaway key generated for this test.
      // nosemgrep: generic.secrets.security.detected-google-gcm-service-account.detected-google-gcm-service-account
      type: 'service_account',
      client_email: 'reports@example.iam.gserviceaccount.com',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    });
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/sources',
      headers,
      payload: {
        name: 'GA4 111',
        connection: { kind: 'app', app: 'ga4', settings: { propertyId: '111' } },
        secrets: { serviceAccountJson },
      },
    });
    expect(created.statusCode, created.body).toBe(200);
    const sourceId = created.json<SourceMeta>().id;

    // Switching to a connected account drops the stored key instead of carrying it along.
    const moved = await server.app.inject({
      method: 'PATCH',
      url: `/api/sources/${sourceId}`,
      headers,
      payload: {
        connection: {
          kind: 'app',
          app: 'ga4',
          settings: { propertyId: '111', auth: 'google', connectionId },
        },
      },
    });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(moved.json<SourceMeta>().secrets).toEqual([]);

    // Switching back asks for the key again rather than reviving the dropped one.
    const back = await server.app.inject({
      method: 'PATCH',
      url: `/api/sources/${sourceId}`,
      headers,
      payload: { connection: { kind: 'app', app: 'ga4', settings: { propertyId: '111' } } },
    });
    expect(back.statusCode).toBe(422);
    expect(back.json()).toMatchObject({ error: { messageKey: 'sources.secretsReenter' } });
  } finally {
    await server.close();
    await kit.stop();
  }
});

it('names the connecting person when a report test asks for reconnection', async () => {
  const kit = await startTestPostgres();
  const server = await startServer(kit, 'report_reconnect_name');
  server.ctx.config.oauthApps = {
    ...server.ctx.config.oauthApps,
    'google-analytics': { clientId: 'example-client', clientSecret: 'example-secret' },
  };
  const network: FileNetwork = {
    allowsAddress: () => true,
    check: async () => ({ address: '127.0.0.1', family: 4 }),
    async request(request) {
      return {
        url: request.url,
        status: 401,
        headers: {},
        body: (async function* () {
          yield Buffer.from(JSON.stringify({ error: { status: 'UNAUTHENTICATED' } }));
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
        { id: 'ga-account', name: 'GA Account', email: null },
        { accessToken: 'revoked-token', refreshToken: null, expiresAt: null, scope: '' },
      ),
    );
    const connectionId = (
      await query<{ id: string }>(
        server.pool,
        sql`SELECT id FROM ${ident(server.schemas.app, 'oauth_connections')} WHERE provider = 'google-analytics'`,
      )
    ).rows[0]!.id;
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/sources',
      headers: server.owner.headers,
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
    const tested = await server.app.inject({
      method: 'POST',
      url: `/api/sources/${sourceId}/test`,
      headers: server.owner.headers,
    });
    const body = tested.json();
    expect(body.error?.params?.name ?? body.steps?.[0]?.params?.name).toBe(server.owner.info.user.name);
  } finally {
    await server.close();
    await kit.stop();
  }
});
