import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AppConnection } from '@riosoma/contracts';
import type { FileNetwork, FileRequest } from '../files/network.js';
import type { Connector, ConnectorContext, SourceRow } from '../types.js';
import { createAppConnector } from './connector.js';
import { recordProjection } from './records.js';
import { zendesk } from './zendesk.js';

const select = (name: string) => ({ kind: 'object', object: { schema: null, name } }) as const;

const clientId = 'sample_source';
const clientSecret = randomBytes(24).toString('hex');
const accessToken = randomBytes(24).toString('hex');

function context(settings: Record<string, string> = {}, secret = clientSecret): ConnectorContext {
  return {
    connection: {
      kind: 'app',
      app: 'zendesk',
      settings: { subdomain: 'https://sample.zendesk.com', clientId, ...settings },
    },
    secrets: { clientSecret: secret },
  };
}

type Answer = (request: FileRequest) => { body: unknown; status?: number; headers?: Record<string, string> };

/** A fake Zendesk that answers from recorded responses, paced fast so tests stay quick. */
function source(
  answer: Answer,
  requestsPerSecond = 100,
  {
    now,
    token = () => ({ body: { access_token: accessToken, token_type: 'bearer', expires_in: 1_800 } }),
  }: { now?: () => number; token?: Answer } = {},
) {
  const network: FileNetwork = {
    allowsAddress: () => true,
    check: async () => ({ address: '127.0.0.1', family: 4 }),
    async request(request) {
      const result = (request.url.pathname === '/oauth/tokens' ? token : answer)(request);
      return {
        status: result.status ?? 200,
        headers: result.headers ?? {},
        url: request.url,
        body: (async function* () {
          yield Buffer.from(JSON.stringify(result.body));
        })(),
        close() {},
      };
    },
  };
  return createAppConnector(
    { network, now, sockets: { connect: async () => {}, handshake: async () => {} } },
    [{ ...zendesk, target: { ...zendesk.target, requestsPerSecond } }],
  );
}

async function readRows(
  connector: Connector,
  name: string,
  columns: string[],
  types: Record<string, string>,
  ctx = context(),
): Promise<SourceRow[]> {
  const rows: SourceRow[] = [];
  for await (const batch of connector.read(ctx, select(name), {
    columns,
    types,
    keyColumns: ['id'],
    batchSize: 100,
  }))
    rows.push(...batch);
  return rows;
}

const ticket = (id: number, status: string, customFields: unknown[] = []) => ({
  id,
  status,
  subject: `Ticket ${id}`,
  custom_fields: customFields,
});

// The export's own next-page address, on the test's Zendesk host, carrying only the cursor.
const afterUrl = (cursor: string) =>
  `https://sample.zendesk.com/api/v2/incremental/tickets/cursor.json?cursor=${cursor}`;

const emptyPage = (name: string) => ({
  body: { [name]: [], meta: { has_more: false }, links: { next: null } },
});

describe('Zendesk preset', () => {
  it('declares every object, next-url paging, and the incremental-export pace', () => {
    expect(zendesk.target.address).toEqual({ setting: 'subdomain', domain: 'zendesk.com' });
    expect(zendesk.target.auth).toEqual({
      method: 'oauth-client',
      grant: 'client_credentials',
      tokenUrl: '{setting:subdomain}/oauth/tokens',
      clientId: '{setting:clientId}',
      clientAuth: 'body',
      scope: 'read',
    });
    // Ten requests a minute is the incremental export's allowance.
    expect(zendesk.target.requestsPerSecond).toBe(10 / 60);
    expect(zendesk.objects.map((object) => object.name)).toEqual([
      'tickets',
      'users',
      'organizations',
      'groups',
      'ticket_fields',
      'ticket_forms',
      'brands',
      'macros',
      'views',
      'satisfaction_ratings',
      'ticket_metrics',
    ]);
    expect(zendesk.objects.every((object) => object.key === 'id' && !('graphql' in object))).toBe(true);
    for (const name of [
      'users',
      'organizations',
      'groups',
      'ticket_fields',
      'brands',
      'macros',
      'views',
      'satisfaction_ratings',
      'ticket_metrics',
    ])
      expect(zendesk.objects.find((object) => object.name === name)).toMatchObject({
        endpoint: {
          path: `/api/v2/${name}.json`,
          records: name,
          query: [{ name: 'page[size]', value: '100' }],
          paging: { style: 'next-url', nextPath: 'links.next' },
        },
      });
    // Ticket forms arrive complete in one answer and have no cursor pagination.
    expect(zendesk.objects.find((object) => object.name === 'ticket_forms')).toMatchObject({
      endpoint: { path: '/api/v2/ticket_forms.json', records: 'ticket_forms', paging: { style: 'none' } },
    });
    expect(zendesk.objects[0]).toMatchObject({
      drop: { path: 'status', values: ['deleted'] },
      endpoint: {
        path: '/api/v2/incremental/tickets/cursor.json',
        records: 'tickets',
        query: [{ name: 'start_time', value: '0' }],
        paging: { style: 'next-url', nextPath: 'after_url' },
      },
    });
    expect(zendesk.lastPage).toEqual({ path: 'end_of_stream', value: true });
  });

  it('exchanges client credentials on the Zendesk host, reuses the bearer token, and renews it after expiry', async () => {
    const secret = `${randomBytes(24).toString('hex')}+&=`;
    const ctx = context({ subdomain: 'sample', clientId }, secret);
    const tokens = [accessToken, randomBytes(24).toString('hex')];
    let now = Date.now();
    let exchanges = 0;
    const authorizations: Array<string | null> = [];
    const connector = source(
      (request) => {
        expect(request.url.origin).toBe('https://sample.zendesk.com');
        expect(request.url.pathname).toBe('/api/v2/users.json');
        authorizations.push(new Headers(request.headers).get('authorization'));
        expect(request.method).toBe('GET');
        expect(request.url.href.includes(secret)).toBe(false);
        expect(tokens.some((token) => request.url.href.includes(token))).toBe(false);
        return emptyPage('users');
      },
      100,
      {
        now: () => now,
        token(request) {
          const headers = new Headers(request.headers);
          expect(request.url.href).toBe('https://sample.zendesk.com/oauth/tokens');
          expect(request.method).toBe('POST');
          expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded');
          expect(headers.has('authorization')).toBe(false);
          expect([...new URLSearchParams(request.body)]).toEqual([
            ['grant_type', 'client_credentials'],
            ['scope', 'read'],
            ['client_id', clientId],
            ['client_secret', secret],
          ]);
          return { body: { access_token: tokens[exchanges++], token_type: 'bearer', expires_in: 120 } };
        },
      },
    );
    expect((await connector.preview(ctx, select('users'), 1)).rows).toEqual([]);
    now += 1_000;
    expect((await connector.preview(ctx, select('users'), 1)).rows).toEqual([]);
    expect(exchanges).toBe(1);
    now += 120_000;
    expect((await connector.preview(ctx, select('users'), 1)).rows).toEqual([]);
    expect(exchanges).toBe(2);
    expect(authorizations).toEqual([`Bearer ${tokens[0]}`, `Bearer ${tokens[0]}`, `Bearer ${tokens[1]}`]);
    expect(Object.keys(ctx.secrets)).toEqual(['clientSecret']);
  });

  it('reports a refused OAuth client when the token endpoint returns 401', async () => {
    let exchanges = 0;
    let reads = 0;
    const connector = source(
      () => {
        reads++;
        return emptyPage('users');
      },
      100,
      {
        token() {
          exchanges++;
          return { status: 401, body: { error: 'invalid_client' } };
        },
      },
    );
    const ctx = context({}, randomBytes(24).toString('hex'));
    const denied = {
      messageKey: 'sources.app.zendesk.deniedClient',
      params: { keyUrl: zendesk.catalog.keyUrl, status: 401 },
    };
    const report = await connector.test(ctx);
    expect(report.ok).toBe(false);
    expect(report.steps.at(-1)).toMatchObject({ ...denied, step: 'authenticate', status: 'failed' });
    await expect(connector.preview(ctx, select('users'), 1)).rejects.toMatchObject(denied);
    expect(exchanges).toBe(2);
    expect(reads).toBe(0);
  });

  it('asks saved API-token sources to reconnect before testing or reading', async () => {
    let requests = 0;
    const answer = () => {
      requests++;
      return emptyPage('users');
    };
    const connector = source(answer, 100, { token: answer });
    const legacy: ConnectorContext = {
      connection: {
        kind: 'app',
        app: 'zendesk',
        settings: { subdomain: 'https://sample.zendesk.com', email: 'agent@example.test' },
      },
      secrets: { password: clientSecret },
    };
    const reconnect = { messageKey: 'sources.app.zendesk.reconnect' };
    const report = await connector.test(legacy);
    expect(report.ok).toBe(false);
    expect(report.steps).toContainEqual(expect.objectContaining({ ...reconnect, status: 'failed' }));
    await expect(readRows(connector, 'users', ['id'], { id: 'number' }, legacy)).rejects.toMatchObject(
      reconnect,
    );
    expect(requests).toBe(0);
  });

  it('normalizes a bare subdomain and validates the address and client identifier', () => {
    const parsed = AppConnection.parse({
      kind: 'app',
      app: 'zendesk',
      settings: { subdomain: 'Sample-Account', clientId },
    });
    expect(parsed.settings.subdomain).toBe('https://sample-account.zendesk.com');
    for (const subdomain of [
      'https://evil.example.test',
      'https://sample.zendesk.com.evil.test',
      'ftp://sample.zendesk.com',
      'https://sample.zendesk.com:8080',
      'https://sample.zendesk.com/admin',
      'https://user:pass@sample.zendesk.com',
    ])
      expect(
        AppConnection.safeParse({ kind: 'app', app: 'zendesk', settings: { subdomain, clientId } }).success,
      ).toBe(false);
    expect(
      AppConnection.safeParse({
        kind: 'app',
        app: 'zendesk',
        settings: { subdomain: 'https://sample.zendesk.com:8080', clientId },
      }).error?.issues[0]?.message,
    ).toBe('sources.app.zendesk.subdomainPort');
    for (const invalid of ['  ', 'x'.repeat(256), `${clientId}\r\nX-Injected: 1`])
      expect(
        AppConnection.safeParse({
          kind: 'app',
          app: 'zendesk',
          settings: { subdomain: 'sample', clientId: invalid },
        }).error?.issues[0]?.message,
      ).toBe('sources.app.zendesk.clientIdInvalid');
    expect(AppConnection.safeParse({ kind: 'app', app: 'zendesk', settings: {} }).success).toBe(false);
  });

  it("follows the export's after_url, drops deleted tickets, and stops at end_of_stream", async () => {
    const queries: Array<{ cursor: string | null; startTime: string | null }> = [];
    const connector = source((request) => {
      const path = request.url.pathname;
      if (path === '/api/v2/ticket_fields.json') return emptyPage('ticket_fields');
      if (path !== '/api/v2/incremental/tickets/cursor.json') throw new Error(`unexpected path ${path}`);
      const cursor = request.url.searchParams.get('cursor');
      queries.push({ cursor, startTime: request.url.searchParams.get('start_time') });
      if (cursor === null)
        return {
          body: {
            tickets: [ticket(1, 'open'), ticket(2, 'deleted')],
            after_cursor: 'c1',
            after_url: afterUrl('c1'),
            end_of_stream: false,
          },
        };
      if (cursor === 'c1')
        return {
          body: {
            tickets: [ticket(3, 'open')],
            after_cursor: 'c2',
            after_url: afterUrl('c2'),
            end_of_stream: true,
          },
        };
      throw new Error(`unexpected cursor ${cursor}`);
    });
    const rows = await readRows(connector, 'tickets', ['id', 'status'], { id: 'number', status: 'text' });
    // The deleted ticket is left out; end_of_stream stops the read before the offered c2 cursor.
    expect(rows.map((row) => row.values.id)).toEqual([1, 3]);
    expect(rows.map((row) => row.values.status)).toEqual(['open', 'open']);
    // The first request starts the export at start_time=0 with no cursor; every later request
    // follows the after_url, carrying only the cursor and no start_time.
    expect(queries).toEqual([
      { cursor: null, startTime: '0' },
      { cursor: 'c1', startTime: null },
    ]);
  });

  it('continues past a page made only of deleted tickets', async () => {
    const connector = source((request) => {
      const path = request.url.pathname;
      if (path === '/api/v2/ticket_fields.json') return emptyPage('ticket_fields');
      const cursor = request.url.searchParams.get('cursor');
      if (cursor === null)
        return {
          body: {
            tickets: [ticket(2, 'deleted')],
            after_cursor: 'c1',
            after_url: afterUrl('c1'),
            end_of_stream: false,
          },
        };
      if (cursor === 'c1')
        return {
          body: {
            tickets: [ticket(3, 'open')],
            after_cursor: 'c2',
            after_url: afterUrl('c2'),
            end_of_stream: true,
          },
        };
      throw new Error(`unexpected cursor ${cursor}`);
    });
    const rows = await readRows(connector, 'tickets', ['id', 'status'], { id: 'number', status: 'text' });
    expect(rows.map((row) => row.values.id)).toEqual([3]);
  });

  it('refuses a repeated after_url instead of reading forever', async () => {
    const connector = source((request) => {
      if (request.url.pathname === '/api/v2/ticket_fields.json') return emptyPage('ticket_fields');
      return {
        body: {
          tickets: [ticket(1, 'open')],
          after_cursor: 'same',
          after_url: afterUrl('same'),
          end_of_stream: false,
        },
      };
    });
    await expect(
      readRows(connector, 'tickets', ['id', 'status'], { id: 'number', status: 'text' }),
    ).rejects.toMatchObject({ messageKey: 'sources.app.pagingLoop' });
  });

  it('refuses an after_url on another host instead of following it', async () => {
    const connector = source((request) => {
      if (request.url.pathname === '/api/v2/ticket_fields.json') return emptyPage('ticket_fields');
      return {
        body: {
          tickets: [ticket(1, 'open')],
          after_cursor: 'c1',
          after_url: 'https://evil.example.test/api/v2/incremental/tickets/cursor.json?cursor=c1',
          end_of_stream: false,
        },
      };
    });
    await expect(
      readRows(connector, 'tickets', ['id', 'status'], { id: 'number', status: 'text' }),
    ).rejects.toMatchObject({ messageKey: 'sources.app.nextElsewhere' });
  });

  it('shows dropdown and multi-select values as option names and skips deleted definitions', () => {
    const ticketsObject = zendesk.objects.find((object) => object.name === 'tickets')!;
    if (!('endpoint' in ticketsObject)) throw new Error('expected a REST object');
    const projection = ticketsObject.projection!;
    const definitions = {
      ticket_fields: [
        {
          id: 10,
          type: 'tagger',
          title: 'Severity',
          custom_field_options: [
            { id: 1, name: 'Low', value: 'low' },
            { id: 2, name: 'High', value: 'high' },
          ],
        },
        {
          id: 20,
          type: 'multiselect',
          title: 'Topics',
          custom_field_options: [
            { id: 3, name: 'Billing', value: 'billing' },
            { id: 4, name: 'Technical', value: 'technical' },
          ],
        },
        { id: 30, type: 'text', title: 'Note' },
        { id: 40, type: 'integer', title: 'Count' },
      ],
    };
    const project = recordProjection(projection, ticketsObject.endpoint, definitions);
    const projected = project({
      tickets: [
        {
          id: 1,
          status: 'open',
          custom_fields: [
            { id: 10, value: 'high' },
            { id: 20, value: ['billing', 'technical'] },
            { id: 30, value: 'hello' },
            { id: 40, value: 42 },
            // A field whose definition was deleted.
            { id: 999, value: 'orphan' },
          ],
        },
      ],
    }) as { tickets: Array<Record<string, unknown>> };
    expect(projected.tickets[0]).toMatchObject({
      '10': 'High',
      '20': 'Billing, Technical',
      '30': 'hello',
      '40': 42,
    });
    // The orphaned answer creates no column and does not fail the read.
    expect(project.columns).not.toContain('999');
    expect(Object.keys(projected.tickets[0]!)).not.toContain('999');
    // Without the skip rule an unknown definition still refuses to misfile the answer.
    const strict = recordProjection(
      { ...projection, unknown: undefined },
      ticketsObject.endpoint,
      definitions,
    );
    expect(() =>
      strict({ tickets: [{ id: 1, custom_fields: [{ id: 999, value: 'orphan' }] }] }),
    ).toThrowError(expect.objectContaining({ messageKey: 'sources.app.records' }));
  });

  it('keeps a stored value whose option was deleted and passes non-list values through', () => {
    const ticketsObject = zendesk.objects.find((object) => object.name === 'tickets')!;
    if (!('endpoint' in ticketsObject)) throw new Error('expected a REST object');
    const project = recordProjection(ticketsObject.projection!, ticketsObject.endpoint, {
      ticket_fields: [
        {
          id: 20,
          type: 'multiselect',
          title: 'Topics',
          custom_field_options: [{ id: 3, name: 'Billing', value: 'billing' }],
        },
        { id: 50, type: 'checkbox', title: 'Urgent' },
      ],
    });
    const projected = project({
      tickets: [
        {
          id: 1,
          custom_fields: [
            { id: 20, value: ['billing', 'removed-tag'] },
            { id: 50, value: true },
          ],
        },
      ],
    }) as { tickets: Array<Record<string, unknown>> };
    expect(projected.tickets[0]).toMatchObject({ '20': 'Billing, removed-tag', '50': true });
  });

  it('reads a suspended user without dropping it', async () => {
    const connector = source((request) => {
      expect(request.url.pathname).toBe('/api/v2/users.json');
      return {
        body: {
          users: [
            { id: 1, name: 'Active', suspended: false },
            { id: 2, name: 'Suspended', suspended: true },
          ],
          meta: { has_more: false },
          links: { next: null },
        },
      };
    });
    const rows = await readRows(connector, 'users', ['id', 'name', 'suspended'], {
      id: 'number',
      name: 'text',
      suspended: 'checkbox',
    });
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.values.id === 2)?.values.suspended).toBe(true);
  });

  it('leaves out an object the role cannot read and names what it needs', async () => {
    const connector = source((request) => {
      const path = request.url.pathname;
      if (path === '/api/v2/brands.json')
        return { status: 403, body: { error: 'Forbidden', description: 'You do not have access.' } };
      if (path === '/api/v2/incremental/tickets/cursor.json')
        return { body: { tickets: [], after_cursor: null, after_url: null, end_of_stream: true } };
      const name = path.replace('/api/v2/', '').replace('.json', '');
      return emptyPage(name);
    });
    const result = await connector.test(context());
    expect(result.ok).toBe(true);
    const skipped = result.steps.filter((step) => step.status === 'skipped' && step.messageKey);
    const brands = skipped.find((step) => step.params?.object === 'brands');
    expect(brands).toMatchObject({
      messageKey: 'sources.app.objectNotAllowed',
      params: { object: 'brands', permission: 'agent', hasPermission: true },
    });
    const objects = await connector.listObjects(context());
    expect(objects.map((object) => object.name)).not.toContain('brands');
    expect(objects.map((object) => object.name)).toContain('users');
  });

  it('waits out a 429 Retry-After and retries the read', async () => {
    let calls = 0;
    const connector = source(() => {
      calls++;
      if (calls === 1)
        return { status: 429, headers: { 'retry-after': '0' }, body: { error: 'Rate limited' } };
      return {
        body: { users: [{ id: 1, name: 'Active' }], meta: { has_more: false }, links: { next: null } },
      };
    });
    const rows = await readRows(connector, 'users', ['id', 'name'], { id: 'number', name: 'text' });
    expect(rows).toHaveLength(1);
    expect(calls).toBe(2);
  });

  it('infers a numeric id when the first pages hold only deleted tickets', async () => {
    const connector = source((request) => {
      if (request.url.pathname === '/api/v2/ticket_fields.json') return emptyPage('ticket_fields');
      const cursor = request.url.searchParams.get('cursor');
      const page = cursor ? Number(cursor.slice(1)) : 0;
      if (page < 10)
        return {
          body: {
            tickets: [ticket(page + 1, 'deleted')],
            after_cursor: `c${page + 1}`,
            after_url: afterUrl(`c${page + 1}`),
            end_of_stream: false,
          },
        };
      return {
        body: {
          tickets: [ticket(100, 'open')],
          after_cursor: 'c11',
          after_url: afterUrl('c11'),
          end_of_stream: true,
        },
      };
    });
    // No declared types, so the id column's type comes from the sample.  Ten pages of only
    // deleted tickets must not settle the sample with nothing typed and turn the id into text.
    const rows = await readRows(connector, 'tickets', ['id', 'status'], {});
    expect(rows.map((row) => row.values.id)).toEqual([100]);
  });

  it('previews tickets after early pages of only deleted tickets', async () => {
    const connector = source((request) => {
      if (request.url.pathname === '/api/v2/ticket_fields.json') return emptyPage('ticket_fields');
      const cursor = request.url.searchParams.get('cursor');
      const page = cursor ? Number(cursor.slice(1)) : 0;
      if (page < 10)
        return {
          body: {
            tickets: [ticket(page + 1, 'deleted')],
            after_cursor: `c${page + 1}`,
            after_url: afterUrl(`c${page + 1}`),
            end_of_stream: false,
          },
        };
      return {
        body: {
          tickets: [ticket(100, 'open')],
          after_cursor: 'c11',
          after_url: afterUrl('c11'),
          end_of_stream: true,
        },
      };
    });
    const preview = await connector.preview(context(), select('tickets'), 5);
    expect(preview.rows).toHaveLength(1);
  });

  it('stops sampling an all-deleted ticket source at the page cap', async () => {
    let pages = 0;
    const connector = source((request) => {
      if (request.url.pathname === '/api/v2/ticket_fields.json') return emptyPage('ticket_fields');
      pages++;
      return {
        body: {
          tickets: [ticket(pages, 'deleted')],
          after_cursor: `c${pages}`,
          after_url: afterUrl(`c${pages}`),
          end_of_stream: false,
        },
      };
    });
    const preview = await connector.preview(context(), select('tickets'), 5);
    expect(preview.rows).toEqual([]);
    // The walk over dropped-only pages stays bounded instead of reading the whole source.
    expect(pages).toBeLessThanOrEqual(100);
  });

  it('keeps ticket field definitions the ticket drop rule would match', async () => {
    const connector = source((request) => {
      if (request.url.pathname === '/api/v2/ticket_fields.json')
        return {
          body: {
            ticket_fields: [{ id: 10, type: 'text', title: 'Legacy', status: 'deleted' }],
            meta: { has_more: false },
            links: { next: null },
          },
        };
      return {
        body: {
          tickets: [{ id: 1, status: 'open', custom_fields: [{ id: 10, value: 'kept' }] }],
          after_cursor: 'c1',
          after_url: afterUrl('c1'),
          end_of_stream: true,
        },
      };
    });
    // The definition's own status is 'deleted', but the ticket drop rule must not reach the
    // definition pages prepare() reads, or field 10's column would never be created.
    const rows = await readRows(connector, 'tickets', ['id', '10'], { id: 'number', '10': 'text' });
    expect(rows[0]!.values['10']).toBe('kept');
  });

  it('reads an unset multi-select as empty, not an empty string', () => {
    const ticketsObject = zendesk.objects.find((object) => object.name === 'tickets')!;
    if (!('endpoint' in ticketsObject)) throw new Error('expected a REST object');
    const project = recordProjection(ticketsObject.projection!, ticketsObject.endpoint, {
      ticket_fields: [
        {
          id: 20,
          type: 'multiselect',
          title: 'Topics',
          custom_field_options: [{ id: 3, name: 'Billing', value: 'billing' }],
        },
      ],
    });
    const projected = project({
      tickets: [{ id: 1, status: 'open', custom_fields: [{ id: 20, value: [] }] }],
    }) as { tickets: Array<Record<string, unknown>> };
    expect(projected.tickets[0]!['20']).toBeNull();
  });

  it('shows a numeric option value as its option name', () => {
    const ticketsObject = zendesk.objects.find((object) => object.name === 'tickets')!;
    if (!('endpoint' in ticketsObject)) throw new Error('expected a REST object');
    const project = recordProjection(ticketsObject.projection!, ticketsObject.endpoint, {
      ticket_fields: [
        {
          id: 60,
          type: 'tagger',
          title: 'Tier',
          custom_field_options: [
            { id: 1, name: 'Gold', value: 1 },
            { id: 2, name: 'Silver', value: 2 },
          ],
        },
      ],
    });
    const projected = project({
      tickets: [{ id: 1, custom_fields: [{ id: 60, value: 2 }] }],
    }) as { tickets: Array<Record<string, unknown>> };
    expect(projected.tickets[0]!['60']).toBe('Silver');
  });

  it('leaves system fields out of the custom-field columns', () => {
    const ticketsObject = zendesk.objects.find((object) => object.name === 'tickets')!;
    if (!('endpoint' in ticketsObject)) throw new Error('expected a REST object');
    const project = recordProjection(ticketsObject.projection!, ticketsObject.endpoint, {
      ticket_fields: [
        { id: 2, type: 'subject', title: 'Subject', removable: false },
        { id: 3, type: 'status', title: 'Status', removable: false },
        { id: 4, type: 'priority', title: 'Priority', removable: false },
        { id: 10, type: 'text', title: 'Legacy', removable: true },
      ],
    });
    // System fields already arrive as the lowercase keep columns, so they create no duplicate
    // capitalized column that would stay empty on every row.
    expect(project.columns).not.toContain('Subject');
    expect(project.columns).not.toContain('Status');
    expect(project.columns).not.toContain('Priority');
    expect(project.columns).toContain('10');
    const projected = project({
      tickets: [{ id: 1, status: 'open', subject: 'Hello', custom_fields: [{ id: 10, value: 'kept' }] }],
    }) as { tickets: Array<Record<string, unknown>> };
    expect(projected.tickets[0]!['10']).toBe('kept');
    expect(projected.tickets[0]!.subject).toBe('Hello');
    expect(Object.keys(projected.tickets[0]!)).not.toContain('Subject');
  });

  it('names custom-field columns by field ID so a reused title never misfiles a value', () => {
    const ticketsObject = zendesk.objects.find((object) => object.name === 'tickets')!;
    if (!('endpoint' in ticketsObject)) throw new Error('expected a REST object');
    const project = (ticketFields: unknown[]) =>
      recordProjection(ticketsObject.projection!, ticketsObject.endpoint, { ticket_fields: ticketFields });
    const ticket = () => ({
      tickets: [
        {
          id: 100,
          status: 'open',
          custom_fields: [
            { id: 11, value: 'Original reference' },
            { id: 22, value: 'Second reference' },
          ],
        },
      ],
    });
    const reference = { id: 11, type: 'text', title: 'Reference', removable: true };
    const caseNumber = { id: 22, type: 'text', title: 'Case number', removable: true };

    // Columns go by the field's stable ID, not by its reusable title.
    const initial = project([reference, caseNumber])(ticket()) as {
      tickets: Array<Record<string, unknown>>;
    };
    expect(initial.tickets[0]).toMatchObject({ '11': 'Original reference', '22': 'Second reference' });

    // Field 11 is deleted and field 22 takes over its title.  The saved table still reads both
    // columns by their field IDs.
    const after = project([{ ...caseNumber, title: 'Reference' }])(ticket()) as {
      tickets: Array<Record<string, unknown>>;
    };
    const [row] = after.tickets;
    // The renamed field keeps its own column instead of moving into the deleted field's.
    expect(row!['22']).toBe('Second reference');
    expect(row!['11']).toBeUndefined();
    expect(Object.keys(row!)).not.toContain('11');
  });

  it('carries the current title as the column label while the name stays the field ID', () => {
    const ticketsObject = zendesk.objects.find((object) => object.name === 'tickets')!;
    if (!('endpoint' in ticketsObject)) throw new Error('expected a REST object');
    const project = (ticketFields: unknown[]) =>
      recordProjection(ticketsObject.projection!, ticketsObject.endpoint, { ticket_fields: ticketFields });
    const reference = { id: 11, type: 'text', title: 'Reference', removable: true };
    const caseNumber = { id: 22, type: 'text', title: 'Case number', removable: true };
    const initial = project([reference, caseNumber]);
    expect(initial.columns).toContain('22');
    expect(initial.labels.get('22')).toBe('Case number');
    expect(initial.labels.get('11')).toBe('Reference');
    // Keep columns are known by their own names, so they carry no label.
    expect(initial.labels.has('subject')).toBe(false);
    // A renamed field keeps its ID-named column and gains the new title as its label.
    const after = project([{ ...caseNumber, title: 'Reference' }]);
    expect(after.labels.get('22')).toBe('Reference');
    expect(after.labels.has('11')).toBe(false);
    // Without the label setting, a projection offers no labels at all.
    const plain = recordProjection(
      { ...ticketsObject.projection!, labelFrom: undefined },
      ticketsObject.endpoint,
      { ticket_fields: [caseNumber] },
    );
    expect(plain.columns).toContain('22');
    expect(plain.labels.size).toBe(0);
  });

  it('describes ID-named columns with their current title, through a rename and a deletion', async () => {
    let fields: unknown[] = [
      { id: 11, type: 'text', title: 'Reference', removable: true },
      { id: 22, type: 'text', title: 'Case number', removable: true },
    ];
    const connector = source((request) => {
      if (request.url.pathname === '/api/v2/ticket_fields.json')
        return { body: { ticket_fields: fields, meta: { has_more: false }, links: { next: null } } };
      return {
        body: {
          tickets: [
            ticket(100, 'open', [
              { id: 11, value: 'Original reference' },
              { id: 22, value: 'Second reference' },
            ]),
          ],
          after_cursor: 'c1',
          after_url: afterUrl('c1'),
          end_of_stream: true,
        },
      };
    });
    const initial = await connector.describe(context(), select('tickets'));
    expect(initial.find((column) => column.name === '22')).toMatchObject({
      name: '22',
      label: 'Case number',
    });
    expect(initial.find((column) => column.name === '11')).toMatchObject({ name: '11', label: 'Reference' });
    // A column without a label stays exactly as it was: no label property at all.
    expect(initial.find((column) => column.name === 'subject')).not.toHaveProperty('label');

    // Field 22 is renamed to the deleted field 11's title.  The column keeps its ID, takes the
    // new title as its label, and the deleted field's column is gone rather than filled anew.
    fields = [{ id: 22, type: 'text', title: 'Reference', removable: true }];
    const after = await connector.describe(context(), select('tickets'));
    expect(after.find((column) => column.name === '22')).toMatchObject({ name: '22', label: 'Reference' });
    expect(after.some((column) => column.name === '11')).toBe(false);
    // The ticket still carries an answer for the deleted field; it is left out, not misfiled.
    const rows = await readRows(connector, 'tickets', ['id', '22'], { id: 'number', '22': 'text' });
    expect(rows[0]!.values['22']).toBe('Second reference');
    expect(Object.keys(rows[0]!.values)).not.toContain('11');
  });
});

describe('Zendesk access probe page budget', () => {
  it('reads at most one raw ticket page when listObjects probes access, even if all are deleted', async () => {
    let ticketPages = 0;
    const connector = source((request) => {
      const path = request.url.pathname;
      if (path === '/api/v2/ticket_fields.json') return emptyPage('ticket_fields');
      if (path === '/api/v2/incremental/tickets/cursor.json') {
        ticketPages++;
        return {
          body: {
            tickets: [ticket(ticketPages, 'deleted')],
            after_cursor: `c${ticketPages}`,
            after_url: afterUrl(`c${ticketPages}`),
            end_of_stream: false,
          },
        };
      }
      return emptyPage(path.replace('/api/v2/', '').replace('.json', ''));
    });
    const objects = await connector.listObjects(context());
    expect(objects.map((object) => object.name)).toContain('tickets');
    // The probe proves access with a single page; it must not walk deleted-only pages to the cap.
    expect(ticketPages).toBe(1);
  });

  it('does not time out the access probe under a tight rate limit when early pages are all deleted', async () => {
    const connector = source((request) => {
      const path = request.url.pathname;
      if (path === '/api/v2/ticket_fields.json') return emptyPage('ticket_fields');
      if (path === '/api/v2/incremental/tickets/cursor.json') {
        const cursor = request.url.searchParams.get('cursor');
        const page = cursor ? Number(cursor.slice(1)) : 0;
        return {
          body: {
            tickets: [ticket(page + 1, 'deleted')],
            after_cursor: `c${page + 1}`,
            after_url: afterUrl(`c${page + 1}`),
            end_of_stream: false,
          },
        };
      }
      return emptyPage(path.replace('/api/v2/', '').replace('.json', ''));
    }, 2);
    // One paced page fits the probe's deadline; scanning deleted-only pages to the cap would not.
    const objects = await connector.listObjects({ ...context(), timeoutMs: 2_000 });
    expect(objects.map((object) => object.name)).toContain('tickets');
  });
});
