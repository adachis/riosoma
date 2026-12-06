import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { GOOGLE_ANALYTICS_READ_SCOPE, type SourceReport } from '@riosoma/contracts';
import type { FileNetwork, FileRequest } from '../../files/network.js';
import { serviceAccount } from '../../service-account.test-helpers.js';
import {
  ConnectorError,
  type Connector,
  type ConnectorContext,
  type SourceRow,
  type Validators,
} from '../../types.js';
import { createAppConnector } from '../connector.js';
import { fromMicros } from './google-ads.js';

type Answer = { document?: unknown; raw?: string; status?: number; headers?: Record<string, string> };
const now = Date.parse('2026-03-09T08:00:00Z');

function connector(
  answer: (request: FileRequest) => Answer,
  options: { now?: () => number; retries?: number } = {},
) {
  const network: FileNetwork = {
    allowsAddress: () => true,
    check: async () => ({ address: '127.0.0.1', family: 4 }),
    async request(request) {
      const { document, raw, status = 200, headers = {} } = answer(request);
      return {
        url: request.url,
        status,
        headers,
        body: (async function* () {
          yield Buffer.from(raw ?? JSON.stringify(document));
        })(),
        close() {},
      };
    },
  };
  return createAppConnector({ network, now: () => now, retries: 0, ...options });
}

function context(app: string, settings: Record<string, string>, reports?: SourceReport[]): ConnectorContext {
  return {
    connection: { kind: 'app', app, settings, reports },
    secrets: { token: 'fixture-access', ...(app === 'google-ads' ? { apiKey: 'fixture-developer' } : {}) },
  };
}

function json(request: FileRequest): Record<string, unknown> {
  expect(request.headers['content-type']).toBe('application/json');
  return JSON.parse(request.body ?? '{}');
}

async function select(source: Connector, ctx: ConnectorContext, index = 0) {
  const { name, schema } = (await source.listObjects(ctx))[index]!;
  return { kind: 'object' as const, object: { name, schema } };
}

async function read(
  source: Connector,
  ctx: ConnectorContext,
  since?: Validators,
  index = 0,
  chosen: Record<string, string> = {},
) {
  const target = await select(source, ctx, index);
  const [keyColumns] = await source.keyCandidates(ctx, target.object);
  const columns = await source.describe(ctx, target);
  const rows: SourceRow[] = [];
  let validators: Validators | undefined;
  for await (const batch of source.read(ctx, target, {
    columns: columns.map(({ name }) => name),
    types: {
      ...Object.fromEntries(columns.map(({ name, suggested }) => [name, suggested!.type])),
      ...chosen,
    },
    keyColumns: keyColumns!,
    since,
    onValidators: (state) => {
      validators = state;
    },
  }))
    rows.push(...batch);
  return { rows, validators };
}

const metadata = {
  dimensions: [{ apiName: 'sessionDefaultChannelGroup', uiName: 'Session channel' }, { apiName: 'date' }],
  metrics: ['sessions', 'totalUsers'].map((apiName) => ({ apiName, type: 'TYPE_INTEGER' })),
};
const gaRow = (date: string, channel: string, sessions: string) => ({
  dimensionValues: [{ value: date }, { value: channel }],
  metricValues: [{ value: sessions }, { value: '0' }],
});

describe('Google Analytics daily reports', () => {
  it('signs a service account assertion and reads an empty report with a declared schema', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const ctx = context('ga4', { propertyId: '107' });
    ctx.secrets = {
      serviceAccountJson: JSON.stringify(
        serviceAccount({
          client_email: 'reports@example.iam.gserviceaccount.com',
          private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        }),
      ),
    };
    let tokenExchanges = 0;
    const source = connector((request) => {
      if (request.url.hostname === 'oauth2.googleapis.com') {
        tokenExchanges++;
        expect(request.method).toBe('POST');
        const form = new URLSearchParams(request.body);
        expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
        const [header, claims, signature] = form.get('assertion')!.split('.');
        expect(
          verify(
            'RSA-SHA256',
            Buffer.from(`${header}.${claims}`),
            publicKey,
            Buffer.from(signature!, 'base64url'),
          ),
        ).toBe(true);
        expect(JSON.parse(Buffer.from(claims!, 'base64url').toString())).toMatchObject({
          aud: 'https://oauth2.googleapis.com/token',
          iss: 'reports@example.iam.gserviceaccount.com',
          scope: GOOGLE_ANALYTICS_READ_SCOPE,
        });
        return { document: { access_token: 'fixture-token', expires_in: 3600 } };
      }
      expect(request.headers.authorization).toBe('Bearer fixture-token');
      return {
        document: request.url.pathname.endsWith('/metadata')
          ? metadata
          : {
              rowCount: 0,
              metadata: { timeZone: 'America/Los_Angeles' },
            },
      };
    });
    const preview = await source.preview(ctx, await select(source, ctx), 20);
    expect(preview.columns.map(({ name }) => name)).toEqual([
      'date',
      'sessionDefaultChannelGroup',
      'sessions',
      'totalUsers',
    ]);
    expect(preview.rows).toEqual([]);
    expect(tokenExchanges).toBe(1);
  });

  it('uses calendar dates through daylight saving time and refreshes the range when the property time zone changes', async () => {
    const ctx = context('ga4', { propertyId: '108', connectionId: 'fixture', auth: 'google' });
    let clock = now;
    let zone = 'America/Los_Angeles';
    let sessions = '9007199254740993';
    let grouped = true;
    const ranges: unknown[] = [];
    const source = connector(
      (request) => {
        if (request.url.pathname.endsWith('/metadata')) return { document: metadata };
        const body = json(request);
        const dates = body.dateRanges as { startDate: string; endDate: string }[];
        if (dates[0]!.startDate === 'yesterday') return { document: { metadata: { timeZone: zone } } };
        ranges.push(dates);
        if (body.offset === '0')
          return {
            document: {
              rowCount: grouped ? 3 : 2,
              rows: [gaRow('20260308', grouped ? '(other)' : 'Direct', sessions)],
              metadata: { dataLossFromOtherRow: grouped },
            },
          };
        expect(body.offset).toBe('1');
        return {
          document: {
            rowCount: grouped ? 3 : 2,
            rows: [gaRow('20260308', 'Organic', '0'), ...(grouped ? [gaRow('(other)', '(other)', '5')] : [])],
          },
        };
      },
      { now: () => clock },
    );
    // Counts this large keep every digit only in a text field, which a person chooses instead of a number.
    const asText = { sessions: 'text', totalUsers: 'text' };
    const inexact = await read(source, ctx, undefined, 0, asText);
    expect(inexact.rows.map((row) => row.values)).toEqual([
      {
        date: '2026-03-08',
        sessionDefaultChannelGroup: '(other)',
        sessions: '9007199254740993',
        totalUsers: '0',
      },
      { date: '2026-03-08', sessionDefaultChannelGroup: 'Organic', sessions: '0', totalUsers: '0' },
    ]);
    expect(inexact.validators).toBeUndefined();
    grouped = false;
    ranges.length = 0;
    const first = await read(source, ctx, undefined, 0, asText);
    expect(ranges[0]).toEqual([{ startDate: '2026-02-07', endDate: '2026-03-08' }]);
    clock = Date.parse('2026-03-11T02:00:00Z');
    sessions = '9007199254740995';
    const next = await read(source, ctx, first.validators, 0, asText);
    expect(next.rows[0]).toMatchObject({ key: first.rows[0]!.key, values: { sessions } });
    expect(ranges[2]).toEqual([{ startDate: '2026-03-05', endDate: '2026-03-09' }]);
    zone = 'Asia/Tokyo';
    await read(source, ctx, next.validators, 0, asText);
    expect(ranges[4]).toEqual([{ startDate: '2026-02-09', endDate: '2026-03-10' }]);
  });

  it.each(['nthDay', 'nthWeek', 'nthMonth', 'nthYear', 'nthHour', 'nthMinute'])(
    'rejects %s as a custom GA4 report key during setup',
    async (dimension) => {
      const ctx = context('ga4', { propertyId: '111', connectionId: 'fixture', auth: 'google' });
      const source = connector((request) => ({
        document: request.url.pathname.endsWith('/metadata')
          ? { dimensions: [{ apiName: dimension }], metrics: [{ apiName: 'sessions' }] }
          : {},
      }));
      await expect(
        source.reportSetup!(ctx, {
          kind: 'validate',
          report: { name: 'Relative dates', dimensions: [dimension], metrics: ['sessions'] },
        }),
      ).rejects.toMatchObject({ messageKey: 'sources.report.ga4.relativeDimension' });
    },
  );

  it.each([400, 200])('explains incompatible fields during setup (HTTP %d)', async (status) => {
    const ctx = context('ga4', { propertyId: '109', connectionId: 'fixture', auth: 'google' });
    const source = connector((request) =>
      request.url.pathname.endsWith('/metadata')
        ? { document: metadata }
        : {
            status,
            document:
              status === 400
                ? { error: { status: 'INVALID_ARGUMENT' } }
                : { dimensionCompatibilities: [{ compatibility: 'INCOMPATIBLE' }] },
          },
    );
    await expect(
      source.reportSetup!(ctx, {
        kind: 'validate',
        report: { name: 'Custom', dimensions: ['sessionDefaultChannelGroup'], metrics: ['sessions'] },
      }),
    ).rejects.toMatchObject({ messageKey: 'sources.report.fields' });
  });

  it('reads an ordinary report refusal as a failed test step, not a thrown error', async () => {
    const refused = connector(() => ({ status: 400, document: { error: { status: 'INVALID_ARGUMENT' } } }));
    await expect(
      refused.test(context('ga4', { propertyId: '111', auth: 'google', connectionId: 'fixture' })),
    ).resolves.toMatchObject({
      ok: false,
      steps: [expect.objectContaining({ status: 'failed', messageKey: 'sources.report.fields' })],
    });
  });

  it('keeps the connecting person name on a reconnect refusal from test()', async () => {
    const source = connector(() => ({
      status: 401,
      document: { error: { status: 'UNAUTHENTICATED' } },
    }));
    const ctx: ConnectorContext = {
      connection: {
        kind: 'app',
        app: 'ga4',
        settings: { propertyId: '111', auth: 'google', connectionId: 'fixture' },
      },
      secrets: { token: 'expired-token' },
      onAuthRefused: async () => {
        throw new ConnectorError('sources.app.reconnect', undefined, { name: 'Owner' });
      },
    };
    await expect(source.test(ctx)).resolves.toMatchObject({
      ok: false,
      steps: [
        expect.objectContaining({
          status: 'failed',
          messageKey: 'sources.app.reconnect',
          params: { name: 'Owner' },
        }),
      ],
    });
  });

  it('refuses the renewed bearer when the report still returns HTTP 401', async () => {
    const sent: (string | undefined)[] = [];
    const source = connector((request) => {
      sent.push(request.headers.authorization);
      return { status: 401, document: { error: { status: 'UNAUTHENTICATED' } } };
    });
    const onTokenRenew = vi.fn(async () => ({ accessToken: 'renewed-token' }));
    const onAuthRefused = vi.fn(async () => {
      throw new ConnectorError('sources.app.reconnect');
    });
    const ctx = {
      ...context('ga4', { propertyId: '111', auth: 'google', connectionId: 'fixture' }),
      onTokenRenew,
      onAuthRefused,
    };

    await expect(source.reportSetup!(ctx, { kind: 'fields' })).rejects.toMatchObject({
      messageKey: 'sources.app.reconnect',
    });
    expect(sent).toEqual(['Bearer fixture-access', 'Bearer renewed-token']);
    expect(onTokenRenew).toHaveBeenCalledExactlyOnceWith('fixture-access');
    expect(onAuthRefused).toHaveBeenCalledExactlyOnceWith('renewed-token');
  });

  it('retries the same offset after a quota response and publishes a checkpoint only after the last page', async () => {
    const ctx = context('ga4', { propertyId: '110', connectionId: 'fixture', auth: 'google' });
    const offsets: unknown[] = [];
    let recover = true;
    const source = connector(
      (request) => {
        const body = json(request);
        if (body.offset === undefined) return { document: { metadata: { timeZone: 'UTC' } } };
        offsets.push(body.offset);
        if (body.offset === '0')
          return { document: { rowCount: 2, rows: [gaRow('20260308', 'Organic', '5')] } };
        if (!recover || offsets.length === 2)
          return {
            status: 429,
            headers: { 'retry-after': '0' },
            document: { error: { status: 'RESOURCE_EXHAUSTED' } },
          };
        return { document: { rowCount: 2, rows: [gaRow('20260308', 'Direct', '5')] } };
      },
      { retries: 1 },
    );
    const target = await select(source, ctx);
    const [keyColumns] = await source.keyCandidates(ctx, target.object);
    let checkpoint: Validators | undefined;
    const options = {
      keyColumns: keyColumns!,
      columns: ['date'],
      types: { date: 'date' },
      batchSize: 1,
      onValidators: (state: Validators) => {
        checkpoint = state;
      },
    };
    const good = source.read(ctx, target, options)[Symbol.asyncIterator]();
    expect((await good.next()).done).toBe(false);
    expect(checkpoint).toBeUndefined();
    expect((await good.next()).done).toBe(false);
    expect((await good.next()).done).toBe(true);
    expect(offsets).toEqual(['0', '1', '1']);
    expect(checkpoint?.reportRange?.end).toBe('2026-03-08');
    recover = false;
    checkpoint = undefined;
    const failed = source.read(ctx, target, options)[Symbol.asyncIterator]();
    await failed.next();
    await expect(failed.next()).rejects.toMatchObject({ messageKey: 'sources.rest.rateLimited' });
    expect(checkpoint).toBeUndefined();
  });
});

describe('Google Ads daily reports', () => {
  const customerSettings = { customerId: '204', connectionId: 'fixture' };
  const devicesReport: SourceReport = {
    name: 'Devices',
    level: 'campaign',
    dimensions: ['segments.device'],
    metrics: ['metrics.clicks'],
  };

  it('gives saved reports distinct identities for different login customers', async () => {
    const source = createAppConnector();
    const first = context('google-ads', { ...customerSettings, loginCustomerId: '903' }, [devicesReport]);
    const second = context('google-ads', { ...customerSettings, loginCustomerId: '904' }, [devicesReport]);
    const direct = context('google-ads', customerSettings, [devicesReport]);
    const saved = await select(source, first, 3);

    expect((await select(source, second, 3)).object.name).not.toBe(saved.object.name);
    expect((await select(source, direct, 3)).object.name).not.toBe(saved.object.name);
    await expect(source.keyCandidates(second, saved.object)).rejects.toMatchObject({
      messageKey: 'sources.report.missing',
    });
    await expect(source.keyCandidates(first, saved.object)).resolves.toEqual([
      ['date', 'campaign.id', 'segments.device'],
    ]);
  });

  it('keeps the existing report identity without a login customer', async () => {
    const source = createAppConnector();
    const direct = context('google-ads', customerSettings, [devicesReport]);
    const blank = context('google-ads', { ...customerSettings, loginCustomerId: '' }, [devicesReport]);
    const saved = { schema: null, name: 'custom-4004301cf11b2a4bd1b94ce0' };

    expect((await select(source, direct, 3)).object).toEqual(saved);
    expect((await select(source, blank, 3)).object).toEqual(saved);
    await expect(source.keyCandidates(direct, saved)).resolves.toEqual([
      ['date', 'campaign.id', 'segments.device'],
    ]);
  });

  it.each([
    [403, { status: 'PERMISSION_DENIED' }],
    [
      400,
      {
        status: 'FAILED_PRECONDITION',
        details: [{ errors: [{ errorCode: { authorizationError: 'CUSTOMER_NOT_ENABLED' } }] }],
      },
    ],
  ])('lists other readable customers when an advertised account returns HTTP %d', async (status, error) => {
    const ctx = context('google-ads', { connectionId: 'fixture' });
    const source = connector((request) => {
      expect(request.headers['developer-token']).toBe('fixture-developer');
      expect(request.headers['login-customer-id']).toBeUndefined();
      if (request.url.pathname.endsWith('listAccessibleCustomers'))
        return { document: { resourceNames: ['customers/1', 'customers/2'] } };
      return request.url.pathname.includes('/1/')
        ? { status, document: { error } }
        : { document: [{ results: [{ customer: { id: '2', descriptiveName: 'Store' } }] }] };
    });
    await expect(source.reportSetup!(ctx, { kind: 'accounts' })).resolves.toEqual({
      kind: 'accounts',
      accounts: [{ value: '2', label: 'Store (2)' }],
    });
  });

  it('loads paginated field metadata and uses GAQL validation without streaming a custom report', async () => {
    const ctx = context('google-ads', { connectionId: 'fixture', customerId: '201', loginCustomerId: '901' });
    const source = connector((request) => {
      expect(request.headers['login-customer-id']).toBe('901');
      if (request.url.pathname.endsWith('/googleAdsFields/campaign')) {
        expect(request.method).toBe('GET');
        return {
          document: {
            metrics: ['metrics.clicks'],
            segments: ['segments.date', 'segments.device'],
            attributeResources: ['customer'],
          },
        };
      }
      const body = json(request);
      if (request.url.pathname.endsWith('googleAdsFields:search')) {
        return body.pageToken
          ? {
              document: {
                results: [
                  {
                    name: 'metrics.clicks',
                    dataType: 'INT64',
                    category: 'METRIC',
                  },
                  { name: 'metrics.phone_calls', dataType: 'INT64', category: 'METRIC' },
                ],
              },
            }
          : {
              document: {
                results: [
                  { name: 'segments.device', dataType: 'ENUM', category: 'SEGMENT' },
                  { name: 'segments.date', dataType: 'DATE', category: 'SEGMENT' },
                  { name: 'customer.descriptive_name', dataType: 'STRING', category: 'ATTRIBUTE' },
                  { name: 'ad_group.name', dataType: 'STRING', category: 'ATTRIBUTE' },
                  { name: 'campaign.id', dataType: 'INT64', category: 'ATTRIBUTE' },
                ],
                nextPageToken: 'metadata-page',
              },
            };
      }
      expect(request.url.pathname).toContain('/customers/201/googleAds:search');
      expect(body).toMatchObject({
        validateOnly: true,
        query: expect.stringContaining('campaign.id, segments.device, metrics.clicks FROM campaign'),
      });
      return { status: 400, document: { error: { status: 'INVALID_ARGUMENT' } } };
    });
    await expect(source.reportSetup!(ctx, { kind: 'fields', level: 'campaign' })).resolves.toEqual({
      kind: 'fields',
      dimensions: [{ name: 'segments.device' }, { name: 'customer.descriptive_name' }],
      metrics: [{ name: 'metrics.clicks', kind: 'integer' }],
    });
    await expect(
      source.reportSetup!(ctx, {
        kind: 'validate',
        report: {
          name: 'Devices',
          level: 'campaign',
          dimensions: ['segments.device'],
          metrics: ['metrics.clicks'],
        },
      }),
    ).rejects.toMatchObject({ messageKey: 'sources.report.fields' });
  });

  const adsMetrics = ['metrics.impressions', 'metrics.clicks', 'metrics.cost_micros', 'metrics.conversions'];
  const adsContext = () =>
    context('google-ads', { customerId: '202', connectionId: 'fixture', windowDays: '2' });
  const adsRow = (metrics: string) =>
    `{"results":[{"segments":{"date":"2026-03-08"},"campaign":{"id":"13"},"metrics":${metrics}}]}`;
  function adsSource(raw: string) {
    return connector((request) => {
      if (request.url.pathname.endsWith('/googleAdsFields/campaign'))
        return { document: { metrics: adsMetrics } };
      const body = json(request);
      if (request.url.pathname.endsWith('googleAdsFields:search'))
        return {
          document: {
            results: adsMetrics.map((name) => ({
              name,
              category: 'METRIC',
              dataType: name.endsWith('conversions') ? 'DOUBLE' : 'INT64',
            })),
          },
        };
      if (String(body.query).includes('FROM customer'))
        return {
          document: [{ results: [{ customer: { timeZone: 'America/Los_Angeles', currencyCode: 'JPY' } }] }],
        };
      expect(String(body.query)).toContain("segments.date BETWEEN '2026-03-07' AND '2026-03-08'");
      expect(request.url.pathname).toBe('/v26/customers/202/googleAds:search');
      return { raw };
    });
  }

  it('uses the account date and currency and keeps the exact cost and integers in text fields', async () => {
    const ctx = adsContext();
    const source = adsSource(
      adsRow(
        '{"impressions":9007199254740993,"clicks":"0","costMicros":"9007199254740993","conversions":1.5}',
      ),
    );
    const asText = { 'metrics.impressions': 'text', 'metrics.clicks': 'text' };
    expect((await read(source, ctx, undefined, 0, asText)).rows).toEqual([
      {
        key: JSON.stringify(['2026-03-08', JSON.stringify('13')]),
        values: {
          date: '2026-03-08',
          'campaign.id': '13',
          'metrics.clicks': '0',
          'metrics.impressions': '9007199254740993',
          'metrics.cost_micros': '9007199254.740993',
          'metrics.conversions': 1.5,
          currency_code: 'JPY',
        },
      },
    ]);
    expect(['0', '1', '-1', '1230000', '10000000', '1500000.5'].map(fromMicros)).toEqual([
      '0',
      '0.000001',
      '-0.000001',
      '1.23',
      '10',
      '1.5000005',
    ]);
  });

  it('suggests numbers for whole-number metrics and exact text for micros, offering the other kind', async () => {
    const ctx = adsContext();
    const source = adsSource(adsRow('{}'));
    const columns = await source.describe(ctx, await select(source, ctx));
    const offered = Object.fromEntries(
      columns.map(({ name, suggested, alternatives }) => [name, { suggested, alternatives }]),
    );
    const wholeNumber = {
      suggested: { type: 'number', options: { precision: 0 } },
      alternatives: ['text', 'longText'],
    };
    expect(offered).toMatchObject({
      'campaign.id': { suggested: { type: 'text', options: {} }, alternatives: ['longText'] },
      'metrics.impressions': wholeNumber,
      'metrics.clicks': wholeNumber,
      'metrics.cost_micros': {
        suggested: { type: 'text', options: {} },
        alternatives: ['number', 'longText'],
      },
      'metrics.conversions': {
        suggested: { type: 'number', options: { precision: null } },
        alternatives: ['longText'],
      },
    });
  });

  it('reads whole numbers as numbers, converts micros to a number when chosen, and refuses to round', async () => {
    const ctx = adsContext();
    const safe = adsSource(
      adsRow('{"impressions":"12","clicks":0,"costMicros":"1500000","conversions":1.5}'),
    );
    expect((await read(safe, ctx)).rows[0]!.values).toMatchObject({
      'metrics.impressions': 12,
      'metrics.clicks': 0,
      'metrics.cost_micros': '1.5',
      'metrics.conversions': 1.5,
    });
    expect(
      (await read(safe, ctx, undefined, 0, { 'metrics.cost_micros': 'number' })).rows[0]!.values,
    ).toMatchObject({
      'metrics.cost_micros': 1.5,
    });
    const unsafe = adsSource(
      adsRow('{"impressions":9007199254740993,"clicks":"0","costMicros":"0","conversions":0}'),
    );
    await expect(read(unsafe, ctx)).rejects.toMatchObject({ messageKey: 'sources.report.precision' });
  });

  it('expands scientific micros notation into exact decimal text', () => {
    expect(
      [
        '1.5e7',
        '-1.5e7',
        '1.5E+7',
        '0e0',
        '-0',
        '-0.000000',
        '5e-7',
        '2.5e-1',
        '1.2345678e6',
        '1.0000005e6',
        '-1.23456789e2',
        '9007199254740993e6',
        '1e30',
      ].map(fromMicros),
    ).toEqual([
      '15',
      '-15',
      '15',
      '0',
      '0',
      '0',
      '0.0000000000005',
      '0.00000025',
      '1.2345678',
      '1.0000005',
      '-0.000123456789',
      '9007199254740993',
      '1000000000000000000000000',
    ]);
    for (const value of ['1e', '1.2.3', 'micros', '1e999999999999999999999', '1e2000'])
      expect(() => fromMicros(value)).toThrow(
        expect.objectContaining({ messageKey: 'sources.report.response' }),
      );
  });

  it('lists reporting customers through a manager and checkpoints an empty Search result', async () => {
    const settings = { connectionId: 'fixture', customerId: '204', loginCustomerId: '903', windowDays: '2' };
    const source = connector((request) => {
      expect(request.headers['developer-token']).toBeUndefined();
      if (request.url.pathname.endsWith('listAccessibleCustomers')) {
        expect(request.headers['login-customer-id']).toBeUndefined();
        return { document: { resourceNames: ['customers/903'] } };
      }
      expect(request.headers['login-customer-id']).toBe('903');
      const { query } = json(request);
      if (request.url.pathname.includes('/903/')) {
        expect(request.url.pathname).toBe('/v26/customers/903/googleAds:searchStream');
        expect(query).toContain('FROM customer_client WHERE customer_client.manager = FALSE');
        return { document: [{ results: [{ customerClient: { id: '204', descriptiveName: 'Empty' } }] }] };
      }
      if (String(query).includes('FROM customer')) {
        expect(request.url.pathname).toBe('/v26/customers/204/googleAds:searchStream');
        return { document: [{ results: [{ customer: { currencyCode: 'USD', timeZone: 'UTC' } }] }] };
      }
      expect(query).toContain("FROM campaign WHERE segments.date BETWEEN '2026-03-07' AND '2026-03-08'");
      expect(request.url.pathname).toBe('/v26/customers/204/googleAds:search');
      return { document: { fieldMask: 'segments.date,campaign.id,metrics.clicks' } };
    });
    const ctx = { ...context('google-ads', settings), secrets: { token: 'fixture-access' } };
    await expect(source.reportSetup!(ctx, { kind: 'accounts' })).resolves.toEqual({
      kind: 'accounts',
      accounts: [{ value: '204', label: 'Empty (204)' }],
    });
    const target = await select(source, ctx);
    const [keyColumns] = await source.keyCandidates(ctx, target.object);
    const checkpoints: Validators[] = [];
    const batches = source.read(ctx, target, {
      columns: ['date'],
      types: { date: 'date' },
      keyColumns: keyColumns!,
      onValidators: (state) => checkpoints.push(state),
    });
    expect(await batches[Symbol.asyncIterator]().next()).toMatchObject({ done: true });
    expect(checkpoints).toMatchObject([{ reportRange: { start: '2026-03-07', end: '2026-03-08' } }]);
  });
});
