import { expect, it } from 'vitest';
import type { FileNetwork } from '../../files/network.js';
import type { ConnectorContext, SourceRow, Validators } from '../../types.js';
import { createAppConnector } from '../connector.js';

it('rejects a saved GA4 report whose keys change when the refresh start moves', async () => {
  let now = Date.parse('2026-03-09T08:00:00Z');
  const network: FileNetwork = {
    allowsAddress: () => true,
    check: async () => ({ address: '127.0.0.1', family: 4 }),
    async request(request) {
      const query = JSON.parse(request.body ?? '{}');
      const start = query.dateRanges[0].startDate;
      const document =
        start === 'yesterday'
          ? { metadata: { timeZone: 'UTC' } }
          : {
              rowCount: 1,
              rows: [
                {
                  dimensionValues: [
                    { value: '20260308' },
                    { value: start === '2026-02-07' ? '0029' : '0003' },
                  ],
                  metricValues: [{ value: '10' }],
                },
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
  const connector = createAppConnector({ network, now: () => now, retries: 0 });
  const context: ConnectorContext = {
    connection: {
      kind: 'app',
      app: 'ga4',
      settings: { propertyId: '111', auth: 'google', connectionId: 'fixture' },
      reports: [{ name: 'By nth day', dimensions: ['nthDay'], metrics: ['sessions'] }],
    },
    secrets: { token: 'fixture-access' },
  };
  const object = (await connector.listObjects(context)).find(({ label }) => label === 'By nth day')!;
  const selection = { kind: 'object' as const, object };
  async function read(since?: Validators) {
    const rows: SourceRow[] = [];
    let validators: Validators | undefined;
    for await (const batch of connector.read(context, selection, {
      columns: ['date', 'nthDay', 'sessions'],
      types: { date: 'date', nthDay: 'text', sessions: 'text' },
      keyColumns: ['date', 'nthDay'],
      since,
      onValidators: (state) => {
        validators = state;
      },
    })) {
      rows.push(...batch);
    }
    return { rows, validators };
  }

  let initial;
  try {
    initial = await read();
  } catch (error) {
    expect(error).toMatchObject({ messageKey: 'sources.report.ga4.relativeDimension' });
    return;
  }
  now = Date.parse('2026-03-10T08:00:00Z');
  const refreshed = await read(initial.validators);
  expect(initial.validators?.reportRange).toEqual({ start: '2026-02-07', end: '2026-03-08' });
  expect(refreshed.validators?.reportRange).toEqual({ start: '2026-03-05', end: '2026-03-09' });
  expect(refreshed.rows.map(({ key }) => key)).toEqual(initial.rows.map(({ key }) => key));
  throw new Error('Expected the saved report to be rejected');
});
