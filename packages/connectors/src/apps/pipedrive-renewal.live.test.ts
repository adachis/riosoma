import { describe, expect, it } from 'vitest';
import { AppConnection } from '@riosoma/contracts';
import type { RestConnectorOptions } from '../rest/connector.js';
import { createAppConnector } from './connector.js';

const clientId = process.env.RIOSOMA_TEST_PIPEDRIVE_CLIENT_ID;
const clientSecret = process.env.RIOSOMA_TEST_PIPEDRIVE_CLIENT_SECRET;
const refreshToken = process.env.RIOSOMA_TEST_PIPEDRIVE_RENEWAL_REFRESH_TOKEN;
const apiDomain = process.env.RIOSOMA_TEST_PIPEDRIVE_RENEWAL_API_DOMAIN;

describe.skipIf(!clientId || !clientSecret || !refreshToken || !apiDomain)(
  'Pipedrive live token renewal',
  () => {
    it('renews a refused bearer token and reads deals', { timeout: 120_000 }, async () => {
      // Use the same guarded network as the server, including after a change of company host.
      const server = (await import(
        new URL('../../../../apps/server/dist/sources/rest.js', import.meta.url).href
      )) as {
        restConnectorOptions(config: {
          production: boolean;
          automationsAllowPrivateHosts: boolean;
        }): RestConnectorOptions;
      };
      const connector = createAppConnector(
        server.restConnectorOptions({ production: true, automationsAllowPrivateHosts: false }),
      );
      let renewals = 0;
      const preview = await connector.preview(
        {
          connection: AppConnection.parse({
            kind: 'app',
            app: 'pipedrive',
            settings: { connectionId: 'direct-live-renewal' },
          }),
          secrets: { token: 'expired-access-token' },
          accountValues: { apiDomain: apiDomain! },
          async onTokenRenew(failedToken) {
            expect(failedToken).toBe('expired-access-token');
            renewals++;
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
            const answer = (await response.json()) as { access_token: string; api_domain: string };
            return { accessToken: answer.access_token, accountValues: { apiDomain: answer.api_domain } };
          },
        },
        { kind: 'object', object: { schema: null, name: 'deals' } },
        10,
      );
      expect(renewals).toBe(1);
      expect(preview.columns).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'id' })]));
    });
  },
);
