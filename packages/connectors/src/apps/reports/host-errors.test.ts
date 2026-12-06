import { describe, expect, it, vi } from 'vitest';
import { AppError } from '@riosoma/contracts';
import type { FileNetwork } from '../../files/network.js';
import type { ConnectorContext } from '../../types.js';
import { createAppConnector } from '../connector.js';

// The connector contract run leaves this file out.  The server's own errors pass through a connector
// unchanged, and the contract's typed-failure check covers only the errors a connector raises itself.

function refusing(): FileNetwork {
  return {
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
}

describe('report sources and the server', () => {
  it('pass a failed sign-in renewal from test() through instead of a generic report response', async () => {
    const source = createAppConnector({ network: refusing(), retries: 0 });
    // The server answers a renewal it cannot complete with this error.
    const unavailable = new AppError('unavailable', 'sources.app.read');
    const onTokenRenew = vi.fn(async (): Promise<never> => {
      throw unavailable;
    });
    const ctx: ConnectorContext = {
      connection: {
        kind: 'app',
        app: 'ga4',
        settings: { propertyId: '111', auth: 'google', connectionId: 'fixture' },
      },
      secrets: { token: 'expired-token' },
      onTokenRenew,
    };
    await expect(source.test(ctx)).rejects.toBe(unavailable);
    expect(onTokenRenew).toHaveBeenCalledExactlyOnceWith('expired-token');
  });
});
