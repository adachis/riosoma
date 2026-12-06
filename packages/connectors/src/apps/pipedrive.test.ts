import { describe, expect, it, vi } from 'vitest';
import type { FileNetwork } from '../files/network.js';
import { ConnectorError, type ConnectorContext, type SourceRow } from '../types.js';
import { createAppConnector } from './connector.js';
import { pipedrive } from './pipedrive.js';

const context: ConnectorContext = {
  connection: { kind: 'app', app: 'pipedrive', settings: {} },
  secrets: { apiKey: 'test-personal-key' },
};
const select = (name: string) => ({ kind: 'object', object: { schema: null, name } }) as const;

function success(data: unknown, additional_data?: object) {
  return { body: { success: true, data, additional_data } };
}

function mock(reply: (url: URL) => { status?: number; body: unknown; headers?: Record<string, string> }) {
  const urls: URL[] = [];
  const network: FileNetwork = {
    allowsAddress: () => true,
    check: async () => ({ address: '127.0.0.1', family: 4 }),
    async request(request) {
      expect(request.method).toBe('GET');
      expect(request.headers['x-api-token']).toBe(context.secrets.apiKey);
      expect(request.url.origin).toBe('https://api.pipedrive.com');
      expect(request.url.searchParams.has('api_token')).toBe(false);
      urls.push(request.url);
      const response = reply(request.url);
      return {
        status: response.status ?? 200,
        headers: response.headers ?? {},
        url: request.url,
        body: (async function* () {
          yield Buffer.from(JSON.stringify(response.body));
        })(),
        close() {},
      };
    },
  };
  const connector = createAppConnector(
    { network, sockets: { connect: async () => {}, handshake: async () => {} } },
    [{ ...pipedrive, target: { ...pipedrive.target, requestsPerSecond: 100 } }],
  );
  const read = async (
    name: string,
    columns = ['id'],
    types: Record<string, string> = { id: 'number' },
    key = 'id',
  ) => {
    const rows: SourceRow[] = [];
    for await (const batch of connector.read(context, select(name), {
      columns,
      types,
      keyColumns: [key],
      batchSize: 3,
    }))
      rows.push(...batch);
    return rows.map((row) => row.values);
  };
  return { connector, read, urls };
}

const field = (field_code: string, field_name: string, field_type = 'varchar', options?: object[]) => ({
  field_code,
  field_name,
  field_type,
  options,
});

describe('Pipedrive app source', () => {
  it('offers documented records, keeps empty lists, and reports refusals alongside successful reads', async () => {
    const { connector, urls } = mock((url) => {
      switch (url.pathname) {
        case '/v1/users/me':
          return success({ id: 1, company_id: 2 });
        case '/v1/notes':
          return { status: 403, body: { success: false, error: 'external permission message' } };
        case '/api/v2/projects':
          return { status: 415, body: { success: false, error: 'feature is not enabled' } };
        case '/api/v2/projects/archived':
          return { status: 404, body: { success: false, error: 'resource unavailable' } };
        case '/v1/goals/find':
          return success({ goals: [{ id: 'goal-1', title: 'Quarterly renewals' }] });
        case '/api/v2/pipelines':
          return success([{ id: 7, name: 'Sales' }]);
        default:
          return success(null);
      }
    });
    const result = await connector.test(context);
    expect(result.ok).toBe(true);
    expect(result.steps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: 'skipped',
          messageKey: 'sources.app.objectNotAllowed',
          params: { object: 'notes', hasPermission: true, permission: 'deals:read' },
        }),
        expect.objectContaining({
          status: 'skipped',
          messageKey: 'sources.app.objectNotAllowed',
          params: {
            object: 'projects',
            hasPermission: true,
            permission: 'projects:read',
            permissionMessageId: 'sources.app.pipedrive.projectsAccess',
          },
        }),
      ]),
    );
    expect(JSON.stringify(result)).not.toContain('external permission message');
    const objects = await connector.listObjects(context);
    const names = objects.map(({ name }) => name);
    expect(names).toEqual(
      expect.arrayContaining([
        'pipelines',
        'stages',
        'leads',
        'leadLabels',
        'users',
        'files',
        'callLogs',
        'goals',
        'tasks',
        'filters',
        'productVariations',
      ]),
    );
    expect(names).not.toContain('notes');
    expect(names).not.toContain('projects');
    expect(names).not.toContain('archivedProjects');
    expect(await connector.keyCandidates(context, select('tasks').object)).toEqual([['id']]);
    expect(await connector.preview(context, select('tasks'), 3)).toMatchObject({ rows: [], rowEstimate: 0 });
    expect(await connector.preview(context, select('goals'), 3)).toMatchObject({
      rows: [['goal-1', 'Quarterly renewals']],
    });
    expect(urls.some((url) => /\/files\/.*\/download$/.test(url.pathname))).toBe(false);
    expect(pipedrive.target.requestsPerSecond).toBeLessThanOrEqual(10);
  });

  it('treats a plan 402 on projects as an unavailable object, not a failed connection', async () => {
    const { connector, read } = mock((url) => {
      switch (url.pathname) {
        case '/v1/users/me':
          return success({ id: 1, company_id: 2 });
        case '/api/v2/projects':
        case '/api/v2/projects/archived':
          return { status: 402, body: { success: false, error: 'Projects is a paid add-on' } };
        case '/api/v2/deals':
          return success([{ id: 1, title: 'First' }]);
        default:
          return success(null);
      }
    });
    const result = await connector.test(context);
    expect(result.ok).toBe(true);
    expect(result.steps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: 'skipped',
          messageKey: 'sources.app.objectNotAllowed',
          params: {
            object: 'projects',
            hasPermission: true,
            permission: 'projects:read',
            permissionMessageId: 'sources.app.pipedrive.projectsAccess',
          },
        }),
      ]),
    );
    expect(JSON.stringify(result)).not.toContain('paid add-on');
    const names = (await connector.listObjects(context)).map(({ name }) => name);
    expect(names).not.toContain('projects');
    expect(names).not.toContain('archivedProjects');
    expect(names).toContain('deals');
    expect(await read('deals')).toEqual([{ id: 1 }]);
  });

  it('keeps projects readable when the plan refuses the project definitions with a 402', async () => {
    const { connector } = mock((url) => {
      if (url.pathname === '/api/v2/projectFields')
        return { status: 402, body: { success: false, error: 'Projects is a paid add-on' } };
      if (url.pathname === '/api/v2/projects') return success([{ id: 9, title: 'Launch' }]);
      return success(null);
    });
    const preview = await connector.preview(context, select('projects'), 5);
    expect(preview.rows).toHaveLength(1);
    expect(preview.columns.map(({ name }) => name)).toEqual(expect.arrayContaining(['id', 'title']));
  });

  it('still fails the connection test when the credential check itself answers 402', async () => {
    const { connector } = mock((url) => {
      if (url.pathname === '/v1/users/me')
        return { status: 402, body: { success: false, error: 'payment required' } };
      return success(null);
    });
    const result = await connector.test(context);
    expect(result.ok).toBe(false);
    expect(result.steps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          step: 'authenticate',
          status: 'failed',
          messageKey: 'sources.app.pipedrive.deniedToken',
        }),
      ]),
    );
  });

  it('uses next_start even on a short page and stops at a full final v1 page', async () => {
    const { read, urls } = mock((url) => {
      expect(url.pathname).toBe('/v1/files');
      expect(url.searchParams.get('limit')).toBe('100');
      const start = url.searchParams.get('start');
      if (start === '0')
        return success([{ id: 1 }], { pagination: { more_items_in_collection: true, next_start: 43 } });
      expect(start).toBe('43');
      return success(
        Array.from({ length: 100 }, (_, index) => ({ id: index + 2 })),
        {
          pagination: { more_items_in_collection: false, next_start: 143 },
        },
      );
    });
    expect(await read('files')).toEqual(Array.from({ length: 101 }, (_, index) => ({ id: index + 1 })));
    expect(urls.map((url) => url.searchParams.get('start'))).toEqual(['0', '43']);
  });

  it('stops a repeated v2 cursor before requesting the same page again', async () => {
    const { read, urls } = mock((url) =>
      success([{ id: url.searchParams.has('cursor') ? 2 : 1 }], { next_cursor: 'repeat' }),
    );
    await expect(read('stages')).rejects.toMatchObject({ messageKey: 'sources.app.pagingLoop' });
    expect(urls.map((url) => url.searchParams.get('cursor'))).toEqual([null, 'repeat']);
  });

  it('reads all definition pages and projects labels, amounts, currency, and dates', async () => {
    const choice = 'a'.repeat(40);
    const set = 'b'.repeat(40);
    const money = 'c'.repeat(40);
    const date = 'd'.repeat(40);
    const unknown = 'e'.repeat(40);
    const unused = 'f'.repeat(40);
    const { connector, read, urls } = mock((url) => {
      if (url.pathname === '/api/v2/dealFields') {
        if (url.searchParams.has('cursor'))
          return success([
            field(set, 'Status', 'set', [{ id: 2, label: 'Renewal' }]),
            field(date, 'Review date', 'date'),
            field(unused, 'Unused'),
          ]);
        return success(
          [
            field('id', 'ID'),
            field(choice, 'Status', 'enum', [{ id: 1, label: 'Qualified' }]),
            field(money, 'Budget', 'monetary'),
          ],
          { next_cursor: 'definitions-2' },
        );
      }
      expect(url.pathname).toBe('/api/v2/deals');
      return success([
        {
          id: 1,
          title: 'First',
          custom_fields: {
            [choice]: 1,
            [set]: [2, 9],
            [money]: { value: 124.25, currency: 'EUR' },
            [date]: '2026-10-15',
            [unknown]: 'Retained',
          },
        },
        { id: 2, title: 'Second', custom_fields: { [choice]: 999 } },
      ]);
    });
    const status = `custom_fields_by_id.${choice}`;
    const tags = `custom_fields_by_id.${set}`;
    const budget = `custom_fields_by_id.${money}`;
    const currency = `${budget}_currency`;
    const review = `custom_fields_by_id.${date}`;
    const orphan = `custom_fields_by_id.${unknown}`;
    const blank = `custom_fields_by_id.${unused}`;
    const preview = await connector.preview(context, select('deals'), 3);
    expect(preview.columns.map(({ name }) => name)).toEqual(
      expect.arrayContaining([status, tags, budget, currency, review, orphan, blank]),
    );
    expect(preview.columns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: status, label: `custom_fields.Status (${choice})` }),
        expect.objectContaining({ name: tags, label: `custom_fields.Status (${set})` }),
        expect.objectContaining({ name: budget, label: 'custom_fields.Budget' }),
        expect.objectContaining({ name: currency, label: 'custom_fields.Budget (currency)' }),
        expect.objectContaining({ name: review, label: 'custom_fields.Review date' }),
        expect.objectContaining({ name: blank, label: 'custom_fields.Unused' }),
      ]),
    );
    expect(preview.columns.find(({ name }) => name === budget)?.suggested?.type).toBe('number');
    expect(preview.columns.find(({ name }) => name === review)?.suggested?.type).toBe('date');
    expect(preview.columns.some(({ name }) => name === `custom_fields.${choice}`)).toBe(false);
    expect(
      await read('deals', ['id', status, tags, budget, currency, review, orphan, blank], {
        id: 'number',
        [budget]: 'number',
        [review]: 'date',
      }),
    ).toEqual([
      {
        id: 1,
        [status]: 'Qualified',
        [tags]: 'Renewal, 9',
        [budget]: 124.25,
        [currency]: 'EUR',
        [review]: '2026-10-15',
        [orphan]: 'Retained',
        [blank]: null,
      },
      {
        id: 2,
        [status]: '999',
        [tags]: null,
        [budget]: null,
        [currency]: null,
        [review]: null,
        [orphan]: null,
        [blank]: null,
      },
    ]);
    expect(await read('deals', ['id', `custom_fields.${choice}`])).toEqual([
      { id: 1, [`custom_fields.${choice}`]: 1 },
      { id: 2, [`custom_fields.${choice}`]: 999 },
    ]);
    expect(
      urls
        .filter((url) => url.pathname === '/api/v2/dealFields')
        .map((url) => url.searchParams.get('cursor')),
    ).toEqual([null, 'definitions-2', null, 'definitions-2', null, 'definitions-2']);
  });

  it.each([
    ['persons', 'personFields'],
    ['organizations', 'organizationFields'],
    ['activities', 'activityFields'],
    ['products', 'productFields'],
    ['projects', 'projectFields'],
  ])('uses the corresponding definitions for %s even when it has no rows', async (object, definitions) => {
    const { connector, urls } = mock((url) =>
      url.pathname.endsWith(definitions) ? success([field('a'.repeat(40), 'Custom label')]) : success(null),
    );
    expect(await connector.preview(context, select(object), 3)).toMatchObject({
      columns: [{ name: `custom_fields_by_id.${'a'.repeat(40)}`, label: 'custom_fields.Custom label' }],
      rows: [],
      rowEstimate: 0,
    });
    expect(urls.map((url) => url.pathname)).toEqual([`/api/v2/${definitions}`, `/api/v2/${object}`]);
  });

  it('keeps built-in columns first when custom fields exceed the column cap', async () => {
    const definitions = Array.from({ length: 502 }, (_, index) =>
      field(index.toString(16).padStart(40, '0'), `Custom ${index}`),
    );
    const { connector } = mock((url) => {
      if (url.pathname === '/api/v2/dealFields')
        return url.searchParams.has('cursor')
          ? success(definitions.slice(500))
          : success(definitions.slice(0, 500), { next_cursor: 'more-fields' });
      expect(url.pathname).toBe('/api/v2/deals');
      return url.searchParams.has('cursor')
        ? success([{ id: 2, title: 'Second', owner_id: 7 }])
        : success([{ custom_fields: { [definitions[0]!.field_code]: 'Kept' }, id: 1, title: 'First' }], {
            next_cursor: 'more-deals',
          });
    });

    const preview = await connector.preview(context, select('deals'), 2);
    expect(preview.columns).toHaveLength(500);
    expect(preview.columns.filter(({ name }) => !name.startsWith('custom_fields_by_id.'))).toMatchObject([
      { name: 'id' },
      { name: 'title' },
      { name: 'owner_id' },
    ]);
    expect(preview.columns.slice(0, 3).map(({ name }) => name)).toEqual(['id', 'title', 'owner_id']);
    expect(preview.columns[3]?.label).toBe('custom_fields.Custom 0');
    expect(preview.rows.map((row) => row.slice(0, 4))).toEqual([
      [1, 'First', null, 'Kept'],
      [2, 'Second', 7, null],
    ]);
    expect(preview.columns.flatMap(({ notes }) => notes ?? [])).toContainEqual({
      messageKey: 'sources.app.pipedrive.customColumnsDropped',
    });
  });

  it('maps v1 lead fields at the record root and follows flat lead pagination', async () => {
    const budget = 'a'.repeat(40);
    const tags = 'b'.repeat(40);
    const { read, urls } = mock((url) => {
      if (url.pathname === '/api/v2/dealFields')
        return success([
          field(budget, 'Budget', 'monetary'),
          field(tags, 'Tags', 'set', [{ id: 1, label: 'Hot' }]),
        ]);
      expect(url.pathname).toBe('/v1/leads/archived');
      return url.searchParams.get('start') === '0'
        ? success([{ id: 'aa', [budget]: '42.50', [`${budget}_currency`]: 'USD', [tags]: '1,2' }], {
            more_items_in_collection: true,
          })
        : success([{ id: 'bb' }], { more_items_in_collection: false });
    });
    const amountColumn = `custom_fields_by_id.${budget}`;
    const currencyColumn = `${amountColumn}_currency`;
    const tagsColumn = `custom_fields_by_id.${tags}`;
    expect(
      await read('archivedLeads', ['id', amountColumn, currencyColumn, tagsColumn], {
        id: 'text',
        [amountColumn]: 'number',
      }),
    ).toEqual([
      {
        id: 'aa',
        [amountColumn]: 42.5,
        [currencyColumn]: 'USD',
        [tagsColumn]: 'Hot, 2',
      },
      {
        id: 'bb',
        [amountColumn]: null,
        [currencyColumn]: null,
        [tagsColumn]: null,
      },
    ]);
    expect(urls.map((url) => url.searchParams.get('start'))).toEqual([null, '0', '1']);
  });

  it('reads variation pages across product pages, including products with no variations', async () => {
    const { read, urls } = mock((url) => {
      if (url.pathname === '/api/v2/products')
        return url.searchParams.has('cursor')
          ? success([{ id: 3 }])
          : success([{ id: 1 }, { id: 2 }], { next_cursor: 'products-2' });
      if (url.pathname === '/api/v2/products/1/variations') return success(null);
      if (url.pathname === '/api/v2/products/2/variations')
        return url.searchParams.has('cursor')
          ? success([{ id: 22, product_id: 2 }])
          : success([{ id: 21, product_id: 2 }], { next_cursor: 'variations-2' });
      expect(url.pathname).toBe('/api/v2/products/3/variations');
      return success([{ id: 31, product_id: 3 }]);
    });
    expect(
      await read('productVariations', ['id', 'product_id'], { id: 'number', product_id: 'number' }),
    ).toEqual([
      { id: 21, product_id: 2 },
      { id: 22, product_id: 2 },
      { id: 31, product_id: 3 },
    ]);
    expect(urls).toHaveLength(6);
  });

  it('previews child records even when the first parents have none', async () => {
    const { connector } = mock((url) => {
      if (url.pathname === '/api/v2/products')
        return success(Array.from({ length: 11 }, (_, index) => ({ id: index + 1 })));
      if (url.pathname === '/api/v2/products/11/variations')
        return success([{ id: 99, product_id: 11, name: 'XL' }]);
      return success(null);
    });
    const preview = await connector.preview(context, select('productVariations'), 10);
    expect(preview.columns.map(({ name }) => name)).toContain('name');
    expect(preview.rows).toHaveLength(1);
  });

  it('describes empty and sparse child lists with their known columns', async () => {
    const { connector } = mock((url) => {
      if (url.pathname === '/api/v2/products' || url.pathname === '/api/v2/deals')
        return success([{ id: 1 }]);
      if (url.pathname === '/api/v2/products/1/variations') return success([{ id: 2 }]);
      return success(null);
    });

    const followers = await connector.preview(context, select('dealFollowers'), 10);
    expect(followers.rows).toEqual([]);
    expect(followers.columns.map(({ name }) => name)).toEqual(
      expect.arrayContaining(['link_id', 'deal_id', 'user_id']),
    );

    const variations = await connector.describe(context, select('productVariations'));
    expect(variations.map(({ name }) => name)).toEqual(expect.arrayContaining(['id', 'product_id', 'name']));
  });

  it('bounds empty child probes while previewing childless parents', async () => {
    const { connector, urls } = mock((url) =>
      url.pathname === '/api/v2/products'
        ? success(Array.from({ length: 500 }, (_, index) => ({ id: index + 1 })))
        : success(null),
    );
    const preview = await connector.preview(context, select('productVariations'), 10);
    expect(preview.rows).toEqual([]);
    expect(preview.columns.map(({ name }) => name)).toContain('product_id');
    expect(preview.rowEstimate).toBeNull();
    expect(urls.filter((url) => url.pathname.endsWith('/variations'))).toHaveLength(100);
  });

  it('hides child objects whose required scope was refused when every parent is empty', async () => {
    const { connector } = mock((url) => {
      if (url.pathname === '/api/v2/products' || url.pathname === '/api/v2/deals/products')
        return { status: 403, body: { success: false, error: 'forbidden' } };
      if (url.pathname === '/v1/goals/find') return success({ goals: [] });
      return success([]);
    });
    const names = (await connector.listObjects(context)).map(({ name }) => name);
    expect(names).not.toContain('dealProducts');
    expect(names).not.toContain('productVariations');
    expect(names).toContain('dealDiscounts');
  });

  it('skips a plan-gated child when empty parents leave the plan unproven', async () => {
    const { connector } = mock((url) => {
      if (url.pathname === '/v1/users/me') return success({ id: 1, company_id: 2 });
      if (url.pathname === '/v1/goals/find') return success({ goals: [] });
      return success([]);
    });
    const result = await connector.test(context);
    expect(result.ok).toBe(true);
    expect(result.steps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: 'skipped',
          messageKey: 'sources.app.objectNotAllowed',
          params: expect.objectContaining({
            object: 'dealInstallments',
            permissionMessageId: 'sources.app.pipedrive.installmentsAccess',
          }),
        }),
      ]),
    );
    const names = (await connector.listObjects(context)).map(({ name }) => name);
    expect(names).not.toContain('dealInstallments');
    expect(names).toContain('dealDiscounts');
    expect(names).toContain('projectGroups');
  });

  it('keeps leads readable when the deal definitions endpoint is refused', async () => {
    const { connector } = mock((url) => {
      if (url.pathname === '/api/v2/dealFields')
        return { status: 403, body: { success: false, error: 'deals:read required' } };
      if (url.pathname === '/v1/leads') return success([{ id: 'lead-1', title: 'Inbound' }]);
      return success(null);
    });
    const preview = await connector.preview(context, select('leads'), 5);
    expect(preview.rows).toHaveLength(1);
    expect(preview.columns.map(({ name }) => name)).toEqual(expect.arrayContaining(['id', 'title']));
  });

  it('keeps activities readable when the activity definitions endpoint is unavailable', async () => {
    const { connector } = mock((url) => {
      if (url.pathname === '/api/v2/activityFields')
        return { status: 415, body: { success: false, error: 'feature is not enabled' } };
      if (url.pathname === '/api/v2/activities') return success([{ id: 5, subject: 'Call' }]);
      return success(null);
    });
    const preview = await connector.preview(context, select('activities'), 5);
    expect(preview.rows).toHaveLength(1);
    expect(preview.columns.map(({ name }) => name)).toEqual(expect.arrayContaining(['id', 'subject']));
  });

  it('still fails a lead read when the definitions endpoint errors with a non-refusal status', async () => {
    const { connector } = mock((url) => {
      if (url.pathname === '/api/v2/dealFields')
        return { status: 400, body: { success: false, error: 'bad request' } };
      if (url.pathname === '/v1/leads') return success([{ id: 'lead-1', title: 'Inbound' }]);
      return success(null);
    });
    await expect(connector.preview(context, select('leads'), 5)).rejects.toMatchObject({
      messageKey: 'sources.app.status',
    });
  });

  it('batches active and archived deal IDs for line items', async () => {
    const { read, urls } = mock((url) => {
      if (url.pathname === '/api/v2/deals')
        return success(Array.from({ length: 102 }, (_, index) => ({ id: index + 1 })));
      if (url.pathname === '/api/v2/deals/archived') return success([{ id: 103 }]);
      expect(url.pathname).toBe('/api/v2/deals/products');
      const ids = url.searchParams.get('deal_ids')!.split(',');
      return success(ids.map((id) => ({ id: Number(id), deal_id: Number(id) })));
    });
    expect(await read('dealProducts')).toHaveLength(103);
    expect(
      urls
        .filter((url) => url.pathname === '/api/v2/deals/products')
        .map((url) => url.searchParams.get('deal_ids')!.split(',').length),
    ).toEqual([100, 2, 1]);
  });

  it('keys follower links by both parent and user', async () => {
    const { read } = mock((url) =>
      url.pathname === '/api/v2/products'
        ? success([{ id: 1 }, { id: 2 }])
        : success([{ user_id: 10, add_time: '2026-09-24T07:00:00Z' }]),
    );
    expect(
      await read(
        'productFollowers',
        ['link_id', 'product_id', 'user_id'],
        { product_id: 'number', user_id: 'number' },
        'link_id',
      ),
    ).toEqual([
      { link_id: '["1","10"]', product_id: 1, user_id: 10 },
      { link_id: '["2","10"]', product_id: 2, user_id: 10 },
    ]);
  });

  it.each([
    'activityFields',
    'dealFields',
    'personFields',
    'organizationFields',
    'productFields',
    'projectFields',
  ])('keys %s by field_code, which v2 definitions carry instead of id', async (name) => {
    const { connector } = mock(() => success([field('title', 'Title')]));
    expect(await connector.keyCandidates(context, select(name).object)).toEqual([['field_code']]);
  });

  it('reads field definitions under their field_code key', async () => {
    const { connector } = mock(() => success([field('title', 'Title')]));
    const keys = await connector.keyCandidates(context, select('dealFields').object);
    expect(keys).toEqual([['field_code']]);
    const rows: SourceRow[] = [];
    for await (const batch of connector.read(context, select('dealFields'), {
      columns: ['field_code', 'field_name'],
      types: { field_code: 'text', field_name: 'text' },
      keyColumns: keys[0]!,
      batchSize: 10,
    }))
      rows.push(...batch);
    expect(rows.map((row) => row.key)).toEqual(['["title"]']);
    expect(rows.map((row) => row.values)).toEqual([{ field_code: 'title', field_name: 'Title' }]);
  });

  it('uses the shared Retry-After behavior for Pipedrive throttling', async () => {
    let attempt = 0;
    const { read } = mock(() =>
      attempt++ === 0
        ? { status: 429, headers: { 'retry-after': '0' }, body: { success: false } }
        : success([{ id: 1 }]),
    );
    expect(await read('users')).toEqual([{ id: 1 }]);
    expect(attempt).toBe(2);
  });
});

/** A connected account reads the company's own host with its bearer token, never the API key. */
function connected(
  reply: (url: URL, token: string) => { status?: number; body: unknown; headers?: Record<string, string> },
  accountValues: Record<string, string> = { apiDomain: 'https://acme.pipedrive.com' },
) {
  const urls: URL[] = [];
  const tokens: string[] = [];
  const network: FileNetwork = {
    allowsAddress: () => true,
    check: async () => ({ address: '127.0.0.1', family: 4 }),
    async request(request) {
      expect(request.method).toBe('GET');
      expect(request.url.origin).toBe('https://acme.pipedrive.com');
      expect(request.headers['x-api-token']).toBeUndefined();
      expect(request.url.searchParams.has('api_token')).toBe(false);
      urls.push(request.url);
      const token = String(request.headers.authorization ?? '');
      tokens.push(token);
      const response = reply(request.url, token);
      return {
        status: response.status ?? 200,
        headers: response.headers ?? {},
        url: request.url,
        body: (async function* () {
          yield Buffer.from(JSON.stringify(response.body));
        })(),
        close() {},
      };
    },
  };
  const connector = createAppConnector(
    { network, sockets: { connect: async () => {}, handshake: async () => {} } },
    [{ ...pipedrive, target: { ...pipedrive.target, requestsPerSecond: 100 } }],
  );
  const context: ConnectorContext = {
    connection: { kind: 'app', app: 'pipedrive', settings: { connectionId: 'own-account' } },
    secrets: { token: 'connected-access-token' },
    accountValues,
  };
  const read = async (name: string, columns = ['id']) => {
    const rows: SourceRow[] = [];
    for await (const batch of connector.read(context, select(name), {
      columns,
      types: Object.fromEntries(columns.map((column) => [column, 'number'])),
      keyColumns: ['id'],
      batchSize: 3,
    }))
      rows.push(...batch);
    return rows.map((row) => row.values);
  };
  return { connector, context, read, urls, tokens };
}

describe('Pipedrive connected account', () => {
  it('reads deals and v1 records from the company host with the bearer token', async () => {
    const { connector, context, read, urls, tokens } = connected((url) => {
      switch (url.pathname) {
        case '/api/v1/users/me':
          return success({ id: 7, company_id: 2 });
        case '/api/v2/deals':
          return success([{ id: 1, title: 'First' }]);
        case '/api/v1/notes':
          return success([{ id: 2 }]);
        default:
          return success(null);
      }
    });
    expect((await connector.test(context)).ok).toBe(true);
    expect(urls[0]!.pathname).toBe('/api/v1/users/me');
    expect(await read('deals')).toEqual([{ id: 1 }]);
    expect(await read('notes')).toEqual([{ id: 2 }]);
    expect(urls.some((url) => url.pathname === '/api/v2/deals')).toBe(true);
    expect(urls.some((url) => url.pathname === '/api/v1/notes')).toBe(true);
    expect(urls.every((url) => url.pathname.startsWith('/api/'))).toBe(true);
    expect(tokens.every((token) => token === 'Bearer connected-access-token')).toBe(true);
  });

  it('accepts the validated origin with a trailing slash', async () => {
    const { read, urls } = connected(() => success([{ id: 1 }]), {
      apiDomain: 'https://acme.pipedrive.com/',
    });
    expect(await read('users')).toEqual([{ id: 1 }]);
    expect(urls[0]!.pathname).toBe('/api/v1/users');
  });

  it.each([
    'http://acme.pipedrive.com',
    'https://pipedrive.com.evil.example',
    'https://evilpipedrive.com',
    'https://pipedrive.com',
    'https://acme.pipedrive.com:443',
    'https://acme.pipedrive.com/path',
    'https://acme.pipedrive.com?q=x',
    'https://acme.pipedrive.com#fragment',
    'https://user:pass@acme.pipedrive.com',
    'not an address',
  ])('refuses the untrusted company address %s', async (domain) => {
    const { connector, context, urls } = connected(() => success(null), { apiDomain: domain });
    await expect(connector.listObjects(context)).rejects.toMatchObject({
      messageKey: 'sources.app.address',
    });
    expect(urls).toEqual([]);
  });

  it('requires the company address the connection keeps', async () => {
    const { connector, context } = connected(() => success(null), {});
    await expect(connector.listObjects(context)).rejects.toMatchObject({
      messageKey: 'sources.app.accountValues',
    });
  });

  it('refreshes the access token once after a 401 and retries the request', async () => {
    let refused = true;
    const { context, read, tokens } = connected(() => {
      if (refused) {
        refused = false;
        return { status: 401, body: { success: false } };
      }
      return success([{ id: 1 }]);
    });
    context.onTokenRenew = vi.fn(async () => ({ accessToken: 'renewed-access-token' }));
    expect(await read('users')).toEqual([{ id: 1 }]);
    expect(context.onTokenRenew).toHaveBeenCalledOnce();
    expect(tokens).toEqual(['Bearer connected-access-token', 'Bearer renewed-access-token']);
  });

  it.each(['test', 'listObjects'] as const)(
    'uses the renewed token for every object in %s',
    async (operation) => {
      const { connector, context, urls, tokens } = connected((url, token) => {
        if (token !== 'Bearer renewed-access-token') return { status: 401, body: { success: false } };
        if (url.pathname === '/api/v1/users/me') return success({ id: 7, company_id: 2 });
        return success(null);
      });
      context.onTokenRenew = vi.fn(async () => ({ accessToken: 'renewed-access-token' }));

      if (operation === 'test') expect((await connector.test(context)).ok).toBe(true);
      else
        expect(await connector.listObjects(context)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: 'deals' }),
            expect.objectContaining({ name: 'notes' }),
          ]),
        );
      expect(urls.map((url) => url.pathname)).toContain('/api/v2/deals');
      expect(urls.map((url) => url.pathname)).toContain('/api/v1/notes');
      expect(context.onTokenRenew).toHaveBeenCalledExactlyOnceWith('connected-access-token');
      expect(tokens[0]).toBe('Bearer connected-access-token');
      expect(tokens.slice(1).every((token) => token === 'Bearer renewed-access-token')).toBe(true);
    },
  );

  it('asks for reconnection when the renewed token is refused too', async () => {
    const { context, read } = connected(() => ({ status: 401, body: { success: false } }));
    context.onTokenRenew = vi.fn(async () => ({ accessToken: 'renewed-access-token' }));
    const reconnect = new ConnectorError('sources.app.reconnect');
    context.onAuthRefused = vi.fn(async (): Promise<never> => {
      throw reconnect;
    });
    await expect(read('users')).rejects.toBe(reconnect);
    expect(context.onTokenRenew).toHaveBeenCalledOnce();
    expect(context.onAuthRefused).toHaveBeenCalledExactlyOnceWith('renewed-access-token');
  });

  it('asks for reconnection when the refresh itself is refused', async () => {
    const { context, read } = connected(() => ({ status: 401, body: { success: false } }));
    const reconnect = new ConnectorError('sources.app.reconnect');
    context.onTokenRenew = vi.fn(async () => {
      throw reconnect;
    });
    await expect(read('users')).rejects.toMatchObject({ messageKey: 'sources.app.reconnect' });
  });

  it('rejects an untrusted company address returned by renewal before sending the new token', async () => {
    const { context, read, urls } = connected(() => ({ status: 401, body: { success: false } }));
    context.onTokenRenew = vi.fn(async () => ({
      accessToken: 'renewed-access-token',
      accountValues: { apiDomain: 'https://acme.pipedrive.com.evil.example' },
    }));

    await expect(read('users')).rejects.toMatchObject({ messageKey: 'sources.app.address' });
    expect(urls.map((url) => url.origin)).toEqual(['https://acme.pipedrive.com']);
  });

  it('reports objects the token’s scopes do not cover without failing the source', async () => {
    const { connector, context } = connected((url) => {
      if (url.pathname === '/api/v2/deals')
        return { status: 403, body: { success: false, error: 'external scope message' } };
      if (url.pathname === '/api/v1/users/me') return success({ id: 7, company_id: 2 });
      return success(null);
    });
    const result = await connector.test(context);
    expect(result.ok).toBe(true);
    expect(result.steps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: 'skipped',
          messageKey: 'sources.app.objectNotAllowed',
          params: expect.objectContaining({ object: 'deals', permission: 'deals:read' }),
        }),
      ]),
    );
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('external scope message');
    expect(serialized).not.toContain('connected-access-token');
  });
});
