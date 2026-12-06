import { describe, expect, it } from 'vitest';
import type { RestConnectorOptions } from '../../rest/connector.js';
import type { ConnectorContext } from '../../types.js';
import { createAppConnector } from '../connector.js';

const property = process.env.RIOSOMA_TEST_GA4_PROPERTY_ID;
const serviceAccount = process.env.RIOSOMA_TEST_GCP_SERVICE_ACCOUNT_KEY;
const developer = process.env.RIOSOMA_TEST_GOOGLE_ADS_DEVELOPER_TOKEN;
const manager = process.env.RIOSOMA_TEST_GOOGLE_ADS_LOGIN_CUSTOMER_ID;
const refresh = process.env.RIOSOMA_TEST_GOOGLE_ADS_OAUTH_REFRESH_TOKEN;
const clientId = process.env.RIOSOMA_TEST_GOOGLE_ADS_OAUTH_CLIENT_ID;
const clientSecret = process.env.RIOSOMA_TEST_GOOGLE_ADS_OAUTH_CLIENT_SECRET;

async function live() {
  const server = (await import(
    new URL('../../../../../apps/server/dist/sources/rest.js', import.meta.url).href
  )) as {
    restConnectorOptions(config: {
      production: boolean;
      automationsAllowPrivateHosts: boolean;
    }): RestConnectorOptions;
  };
  return createAppConnector(
    server.restConnectorOptions({ production: true, automationsAllowPrivateHosts: false }),
  );
}

async function check(source: Awaited<ReturnType<typeof live>>, context: ConnectorContext, level?: string) {
  const fields = await source.reportSetup!(context, { kind: 'fields', level });
  expect(fields.kind === 'fields' && fields.metrics.length).toBeGreaterThan(0);
  const [first] = await source.listObjects(context);
  const report = { kind: 'object' as const, object: { name: first!.name, schema: null } };
  expect((await source.preview(context, report, 1)).rows).toEqual([]);
}

describe.skipIf(!property || !serviceAccount)('Google Analytics 4 live report', () => {
  it('loads fields and runs an empty report', { timeout: 120_000 }, async () => {
    await check(await live(), {
      connection: { kind: 'app', app: 'ga4', settings: { propertyId: property } },
      secrets: { serviceAccountJson: serviceAccount },
    });
  });
});

describe.skipIf(!developer || !refresh || !clientId || !clientSecret)('Google Ads live report', () => {
  it(
    'refreshes a connected account, loads fields, and reads an empty report',
    { timeout: 120_000 },
    async () => {
      const provider = await import(
        new URL('../../../../../apps/server/dist/oauth/google-reports.js', import.meta.url).href
      );
      const { refreshTokens } = await import(
        new URL('../../../../../apps/server/dist/oauth/connections.js', import.meta.url).href
      );
      const tokens = await refreshTokens(
        provider.googleAds,
        { clientId, clientSecret, apiKey: '' },
        {
          accessToken: '',
          refreshToken: refresh,
          expiresAt: null,
          scope: provider.googleAds.scope,
        },
      );
      const source = await live();
      const context: ConnectorContext = {
        connection: {
          kind: 'app',
          app: 'google-ads',
          settings: { loginCustomerId: manager, connectionId: 'live-test' },
        },
        secrets: { apiKey: developer, token: tokens.accessToken },
      };
      const result = await source.reportSetup!(context, { kind: 'accounts' });
      const customerId =
        process.env.RIOSOMA_TEST_GOOGLE_ADS_CUSTOMER_ID ??
        (result.kind === 'accounts' ? result.accounts[0]?.value : undefined);
      expect(customerId).toBeTruthy();
      await check(
        source,
        {
          ...context,
          connection: {
            kind: 'app',
            app: 'google-ads',
            settings: { customerId, loginCustomerId: manager, connectionId: 'live-test' },
          },
        },
        'campaign',
      );
    },
  );
});
