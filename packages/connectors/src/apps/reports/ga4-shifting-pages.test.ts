import { expect, it } from 'vitest';
import type { FileNetwork } from '../../files/network.js';
import type { ConnectorContext, Validators } from '../../types.js';
import { createAppConnector } from '../connector.js';

it('does not checkpoint a GA4 range when rows shift between offset requests', async () => {
  const offsets: string[] = [];
  const row = (channel: number) => ({
    dimensionValues: [{ value: '20260308' }, { value: `channel-${String(channel).padStart(5, '0')}` }],
    metricValues: [{ value: '1' }],
  });
  const network: FileNetwork = {
    allowsAddress: () => true,
    check: async () => ({ address: '127.0.0.1', family: 4 }),
    async request(request) {
      const body = JSON.parse(request.body ?? '{}');
      let document: unknown;
      if (body.offset === undefined) {
        document = { metadata: { timeZone: 'UTC' } };
      } else {
        offsets.push(body.offset);
        // The first row disappears before the next page.  The original last row is still
        // present, but moves to offset 9999, so offset 10000 now returns no rows.
        document =
          body.offset === '0'
            ? { rowCount: 10_001, rows: Array.from({ length: 10_000 }, (_, index) => row(index)) }
            : { rowCount: 10_000 };
      }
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
  const connector = createAppConnector({
    network,
    now: () => Date.parse('2026-03-09T08:00:00Z'),
    retries: 0,
  });
  const ctx: ConnectorContext = {
    connection: {
      kind: 'app',
      app: 'ga4',
      settings: { auth: 'google', connectionId: 'fixture', propertyId: '123456789' },
    },
    secrets: { token: 'fixture-access' },
  };
  const { schema, name } = (await connector.listObjects(ctx))[2]!;
  const target = { kind: 'object' as const, object: { schema, name } };
  const [keyColumns] = await connector.keyCandidates(ctx, target.object);
  const checkpoints: Validators[] = [];
  const keys: string[] = [];
  async function read() {
    for await (const batch of connector.read(ctx, target, {
      keyColumns: keyColumns!,
      columns: ['date'],
      types: { date: 'date' },
      onValidators: (state) => checkpoints.push(state),
    })) {
      keys.push(...batch.map(({ key }) => key));
    }
  }
  const outcome = await read().then(
    () => ({ completed: true }),
    (error: unknown) => ({ completed: false, error }),
  );
  expect(offsets).toContain('10000');
  const publishedIncompleteRange =
    outcome.completed && checkpoints.length > 0 && !keys.some((key) => key.includes('channel-10000'));
  expect(publishedIncompleteRange).toBe(false);
  expect(outcome).toMatchObject({ completed: false, error: { messageKey: 'sources.report.response' } });
  expect(checkpoints).toEqual([]);
});
