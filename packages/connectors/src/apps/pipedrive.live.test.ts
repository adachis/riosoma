import { describe, expect, it } from 'vitest';
import { AppConnection } from '@riosoma/contracts';
import { createAppConnector } from './connector.js';
import type { RestConnectorOptions } from '../rest/connector.js';
import type { ConnectorContext } from '../types.js';

const clientId = process.env.RIOSOMA_TEST_PIPEDRIVE_CLIENT_ID;
const clientSecret = process.env.RIOSOMA_TEST_PIPEDRIVE_CLIENT_SECRET;
const refreshToken = process.env.RIOSOMA_TEST_PIPEDRIVE_REFRESH_TOKEN;

describe.skipIf(!clientId || !clientSecret || !refreshToken)('Pipedrive live connected account', () => {
  it(
    'refreshes the token and reads one page of deals from the company host',
    { timeout: 120_000 },
    async () => {
      // Load the built server's options only inside an enabled live check, keeping its guard intact.
      const server = (await import(
        new URL('../../../../apps/server/dist/sources/rest.js', import.meta.url).href
      )) as {
        restConnectorOptions(config: {
          production: boolean;
          automationsAllowPrivateHosts: boolean;
        }): RestConnectorOptions;
      };
      const response = await fetch('https://oauth.pipedrive.com/oauth/token', {
        method: 'POST',
        headers: {
          authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken! }),
      });
      expect(response.status).toBe(200);
      const answer = (await response.json()) as { access_token?: string; api_domain?: string };
      expect(typeof answer.access_token).toBe('string');
      expect(typeof answer.api_domain).toBe('string');
      const connector = createAppConnector(
        server.restConnectorOptions({ production: true, automationsAllowPrivateHosts: false }),
      );
      const context: ConnectorContext = {
        connection: AppConnection.parse({
          kind: 'app',
          app: 'pipedrive',
          settings: { connectionId: 'direct-live-account' },
        }),
        secrets: { token: answer.access_token! },
        accountValues: { apiDomain: answer.api_domain! },
        timeoutMs: 30_000,
      };
      const preview = await connector.preview(
        context,
        { kind: 'object', object: { schema: null, name: 'deals' } },
        10,
      );
      expect(Array.isArray(preview.columns)).toBe(true);
      expect(preview.columns.length).toBeGreaterThan(0);
      expect(preview.rows.every((row) => row.length === preview.columns.length)).toBe(true);
    },
  );
});
