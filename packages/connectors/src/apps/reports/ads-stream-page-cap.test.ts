import { expect, it } from 'vitest';
import type { FileNetwork } from '../../files/network.js';
import type { ConnectorContext, SourceRow, Validators } from '../../types.js';
import { createAppConnector } from '../connector.js';

it('reads all Ads results when each page fits the response cap', async () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({
    segments: { date: '2026-03-08' },
    adGroup: { id: '1' },
    searchTermView: { searchTerm: `kitchen appliance query ${i}` },
    metrics: { impressions: '4', clicks: '1', costMicros: '3', conversions: 0 },
  }));
  const first = rows.slice(0, 5);
  const second = rows.slice(5);
  const pageTokens: Array<string | undefined> = [];
  const network: FileNetwork = {
    allowsAddress: () => true,
    check: async () => ({ address: '127.0.0.1', family: 4 }),
    async request(request) {
      const { query, pageToken } = JSON.parse(request.body ?? '{}');
      const isStream = request.url.pathname.endsWith(':searchStream');
      if (!isStream && !query.includes('customer.time_zone')) pageTokens.push(pageToken);
      const account = { results: [{ customer: { timeZone: 'UTC', currencyCode: 'USD' } }] };
      const chunks = query.includes('customer.time_zone')
        ? [JSON.stringify(isStream ? [account] : account)]
        : isStream
          ? [`[${JSON.stringify({ results: first })},`, `${JSON.stringify({ results: second })}]`]
          : [JSON.stringify(pageToken ? { results: second } : { results: first, nextPageToken: 'next' })];
      for (const chunk of chunks) expect(Buffer.byteLength(chunk)).toBeLessThan(request.maxBytes);
      return {
        url: request.url,
        status: 200,
        headers: {},
        body: (async function* () {
          for (const chunk of chunks) yield Buffer.from(chunk);
        })(),
        close() {},
      };
    },
  };
  const connector = createAppConnector({
    network,
    maxPageBytes: 1024,
    now: () => Date.parse('2026-03-09T08:00:00Z'),
    retries: 0,
  });
  const context: ConnectorContext = {
    connection: {
      kind: 'app',
      app: 'google-ads',
      settings: { customerId: '1234567890', connectionId: 'fixture', windowDays: '1' },
    },
    secrets: { token: 'fixture-access' },
  };
  const object = (await connector.listObjects(context)).find(({ label }) => label === 'search_term_view')!;
  const selection = { kind: 'object' as const, object };
  const [keyColumns] = await connector.keyCandidates(context, object);
  const result: SourceRow[] = [];
  const checkpoints: Validators[] = [];
  for await (const batch of connector.read(context, selection, {
    columns: ['search_term_view.search_term'],
    types: { 'search_term_view.search_term': 'text' },
    keyColumns: keyColumns!,
    onValidators: (state) => checkpoints.push(state),
  })) {
    result.push(...batch);
  }
  expect(result.map(({ values }) => values['search_term_view.search_term'])).toEqual(
    rows.map(({ searchTermView }) => searchTermView.searchTerm),
  );
  expect(pageTokens).toEqual([undefined, 'next']);
  expect(checkpoints).toMatchObject([{ reportRange: { start: '2026-03-08', end: '2026-03-08' } }]);
});
