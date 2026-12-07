import type * as Timers from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import type { FileNetwork } from '../files/network.js';
import type { ConnectorContext } from '../types.js';
import { createAppConnector } from './connector.js';
import { zendesk } from './zendesk.js';

// The preset's ten-requests-a-minute pace is simulated by advancing a fake clock through each
// pace wait, so the preview and describe deadlines can be tested without waiting out real
// six-second gaps.
const clock = vi.hoisted(() => ({ now: Date.now() }));
vi.mock('node:timers/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof Timers>()),
  setTimeout: async (delay: number, value?: unknown) => {
    clock.now += delay;
    return value;
  },
}));

/** 501 users at the requested 100 a page: six paced requests, the last leaving a full 30 seconds
 * after the first, even though the first page already held all 100 preview rows. */
function pacedUsers(): FileNetwork {
  return {
    allowsAddress: () => true,
    check: async () => ({ address: '127.0.0.1', family: 4 }),
    async request({ url }) {
      const token = url.pathname === '/oauth/tokens';
      const offset = Number(url.searchParams.get('page[after]') ?? '0');
      const nextOffset = offset + 100;
      const next = new URL(url);
      next.searchParams.set('page[after]', String(nextOffset));
      const document = {
        users: Array.from({ length: Math.min(100, 501 - offset) }, (_, index) => ({
          id: offset + index + 1,
          name: `User ${offset + index + 1}`,
        })),
        meta: { has_more: nextOffset < 501 },
        links: { next: nextOffset < 501 ? next.href : null },
      };
      return {
        status: 200,
        headers: {},
        url,
        body: (async function* () {
          yield Buffer.from(
            JSON.stringify(token ? { access_token: 'synthetic-access', expires_in: 1_800 } : document),
          );
        })(),
        close() {},
      };
    },
  };
}

function context(): ConnectorContext {
  return {
    connection: {
      kind: 'app',
      app: 'zendesk',
      settings: { subdomain: 'preview-deadline', clientId: 'preview_deadline' },
    },
    secrets: { clientSecret: 'synthetic-client-secret' },
    timeoutMs: 30_000,
  };
}

const users = { kind: 'object', object: { schema: null, name: 'users' } } as const;

function connector() {
  return createAppConnector(
    { network: pacedUsers(), sockets: { connect: async () => {}, handshake: async () => {} } },
    [zendesk],
  );
}

it('previews a full first page of Zendesk users at the preset pace without timing out', async () => {
  const now = vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
  try {
    const preview = await connector().preview(context(), users, 100);
    expect(preview.rows).toHaveLength(100);
  } finally {
    now.mockRestore();
  }
});

it('describes Zendesk users at the preset pace, so a scheduled sync is not blocked', async () => {
  const now = vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
  try {
    const columns = await connector().describe(context(), users);
    expect(columns.map((column) => column.name)).toEqual(expect.arrayContaining(['id', 'name']));
  } finally {
    now.mockRestore();
  }
});
