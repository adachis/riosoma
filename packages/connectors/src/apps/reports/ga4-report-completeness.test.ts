import { expect, it, vi } from 'vitest';
import type { FileNetwork } from '../../files/network.js';
import type { ConnectorContext, SourceRow } from '../../types.js';
import { createAppConnector } from '../connector.js';

it.each([
  ['thresholded', 'activeUsers', 'sources.report.thresholded', { subjectToThresholding: true }],
  [
    'sampled',
    'sessions',
    'sources.report.sampled',
    { samplingMetadatas: [{ samplesReadCount: '100', samplingSpaceSize: '1000' }] },
  ],
  ['grouped', 'sessions', 'sources.report.grouped', { dataLossFromOtherRow: true }],
] as const)(
  'warns and withholds the range for %s GA4 data',
  async (_label, metric, messageKey, reportMetadata) => {
    const network: FileNetwork = {
      allowsAddress: () => true,
      check: async () => ({ address: '127.0.0.1', family: 4 }),
      async request(request) {
        const isMetadata = request.url.pathname.endsWith('/metadata');
        const query = JSON.parse(request.body ?? '{}');
        const document = isMetadata
          ? { dimensions: [{ apiName: 'city' }], metrics: [{ apiName: metric, type: 'TYPE_INTEGER' }] }
          : query.dateRanges[0].startDate === 'yesterday'
            ? { metadata: { timeZone: 'UTC' } }
            : {
                metadata: { timeZone: 'UTC', ...reportMetadata },
                rowCount: 1,
                rows: [
                  {
                    dimensionValues: [{ value: '20260308' }, { value: 'London' }],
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
    const connector = createAppConnector({
      network,
      now: () => Date.parse('2026-03-09T08:00:00Z'),
      retries: 0,
    });
    const context: ConnectorContext = {
      connection: {
        kind: 'app',
        app: 'ga4',
        settings: { propertyId: '111', auth: 'google', connectionId: 'fixture' },
        reports: [{ name: 'By city', dimensions: ['city'], metrics: [metric] }],
      },
      secrets: { token: 'fixture-access' },
    };
    const object = (await connector.listObjects(context)).find(({ label }) => label === 'By city')!;
    const selection = { kind: 'object' as const, object };
    const preview = await connector.preview(context, selection, 20);
    expect(preview.rows).toEqual([['2026-03-08', 'London', 10]]);
    expect.soft(preview.columns.flatMap(({ notes }) => notes ?? [])).toContainEqual({ messageKey });

    const rows: SourceRow[] = [];
    const onValidators = vi.fn();
    const onWarning = vi.fn();
    for await (const batch of connector.read(context, selection, {
      keyColumns: ['date', 'city'],
      columns: ['date', 'city', metric],
      types: { date: 'date', city: 'text', [metric]: 'number' },
      onValidators,
      onWarning,
    })) {
      rows.push(...batch);
    }
    expect(rows.map(({ values }) => values)).toEqual([{ date: '2026-03-08', city: 'London', [metric]: 10 }]);
    expect.soft(onValidators).not.toHaveBeenCalled();
    expect(onWarning).toHaveBeenCalledExactlyOnceWith(messageKey);
  },
);
