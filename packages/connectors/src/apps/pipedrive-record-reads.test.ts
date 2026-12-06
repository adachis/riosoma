import { describe, expect, it } from 'vitest';
import type { FileNetwork } from '../files/network.js';
import type { ConnectorContext, SourceRow } from '../types.js';
import { createAppConnector } from './connector.js';
import { pipedrive } from './pipedrive.js';

const select = (name: string) => ({ kind: 'object', object: { schema: null, name } }) as const;
const context: ConnectorContext = {
  connection: { kind: 'app', app: 'pipedrive', settings: {} },
  secrets: { apiKey: 'mock-personal-key' },
};
const fieldCode = 'a'.repeat(40);
const otherCode = 'b'.repeat(40);
const success = (data: unknown, additional_data?: object) => ({
  body: { success: true, data, additional_data },
});

const refusal = (status: number) => ({ status, body: { success: false } });

function source(reply: (url: URL) => { status?: number; body: unknown }) {
  const network: FileNetwork = {
    allowsAddress: () => true,
    async check() {
      return { address: '127.0.0.1', family: 4 };
    },
    async request({ url }) {
      const answer = reply(url);
      return {
        status: answer.status ?? 200,
        url,
        headers: {},
        body: (async function* () {
          yield Buffer.from(JSON.stringify(answer.body));
        })(),
        close() {},
      };
    },
  };
  const connector = createAppConnector({ network }, [
    { ...pipedrive, target: { ...pipedrive.target, requestsPerSecond: 100 } },
  ]);
  async function read(name: string, types: Record<string, string> = { id: 'number' }, key = 'id') {
    const rows: SourceRow[] = [];
    for await (const batch of connector.read(context, select(name), {
      columns: Object.keys(types),
      types,
      keyColumns: [key],
      batchSize: 10,
    }))
      rows.push(...batch);
    return rows.map(({ values }) => values);
  }
  return { connector, read };
}

describe('Pipedrive custom fields in saved tables', () => {
  it('keeps a saved column bound to its field code when Pipedrive reuses its label', async () => {
    let renamed = false;
    let definitionsAvailable = true;
    const { connector, read } = source((url) => {
      if (url.pathname === '/api/v2/dealFields') {
        if (!definitionsAvailable) return { status: 403, body: { success: false } };
        return success([
          { field_code: fieldCode, field_name: renamed ? 'Territory' : 'Region', field_type: 'varchar' },
          { field_code: otherCode, field_name: renamed ? 'Region' : 'Division', field_type: 'varchar' },
        ]);
      }
      return success([{ id: 1, custom_fields: { [fieldCode]: 'EMEA', [otherCode]: 'Wholesale' } }]);
    });
    const preview = await connector.preview(context, select('deals'), 1);
    const savedColumn = preview.columns.find(({ name, label }) => (label ?? name).endsWith('Region'))!.name;
    renamed = true;

    expect(await read('deals', { [savedColumn]: 'text' })).toEqual([{ [savedColumn]: 'EMEA' }]);
    expect(savedColumn).toBe(`custom_fields_by_id.${fieldCode}`);
    expect((await connector.preview(context, select('deals'), 1)).columns).toContainEqual(
      expect.objectContaining({ name: savedColumn, label: 'custom_fields.Territory' }),
    );

    definitionsAvailable = false;
    expect(await read('deals', { [savedColumn]: 'text' })).toEqual([{ [savedColumn]: 'EMEA' }]);
  });

  it('refuses an older label-based mapping when the label belongs to a different field', async () => {
    const { read } = source((url) => {
      if (url.pathname === '/api/v2/dealFields')
        return success([
          { field_code: fieldCode, field_name: 'Territory', field_type: 'varchar' },
          { field_code: otherCode, field_name: 'Region', field_type: 'varchar' },
        ]);
      throw new Error('A read with an older mapping should stop before requesting records');
    });

    await expect(read('deals', { 'custom_fields.Region': 'text' })).rejects.toMatchObject({
      messageKey: 'sources.app.pipedrive.legacyCustomField',
      params: { column: 'custom_fields.Region' },
    });
  });

  it('keeps an older raw field code readable on leads with no field definitions', async () => {
    const { read } = source((url) => {
      if (url.pathname === '/api/v2/dealFields') return { status: 403, body: { success: false } };
      return success([{ id: 1, [fieldCode]: 'EMEA' }]);
    });
    const rawColumn = `custom_fields.${fieldCode}`;

    expect(await read('leads', { [rawColumn]: 'text' })).toEqual([{ [rawColumn]: 'EMEA' }]);
  });

  it('keeps a comma inside a single choice when reading a multiple-option field', async () => {
    const { read } = source((url) => {
      if (url.pathname === '/api/v2/dealFields')
        return success([
          {
            field_code: fieldCode,
            field_name: 'Cities',
            field_type: 'set',
            options: [
              { id: 1, label: 'Paris, France' },
              { id: 2, label: 'London' },
            ],
          },
        ]);
      return success([
        { id: 1, custom_fields: { [fieldCode]: '1, 2, 99' } },
        { id: 2, custom_fields: { [fieldCode]: [1, { id: 2 }, 1] } },
        { id: 3, custom_fields: { [fieldCode]: '2,99' } },
        { id: 4, custom_fields: { [fieldCode]: 1 } },
        { id: 5, custom_fields: { [fieldCode]: [] } },
      ]);
    });
    const cities = `custom_fields_by_id.${fieldCode}`;

    expect(await read('deals', { [cities]: 'multipleSelect' })).toEqual([
      { [cities]: ['Paris, France', 'London', '99'] },
      { [cities]: ['Paris, France', 'London'] },
      { [cities]: ['London', '99'] },
      { [cities]: ['Paris, France'] },
      { [cities]: null },
    ]);
    const textRows = await read('deals', { [cities]: 'text' });
    expect(textRows[2]).toEqual({ [cities]: 'London, 99' });
  });
});

describe('Pipedrive explicit continuations', () => {
  it('follows a cursor through an empty intermediate page', async () => {
    const { read } = source((url) => {
      switch (url.searchParams.get('cursor')) {
        case 'gap':
          return success([], { next_cursor: 'last' });
        case 'last':
          return success([{ id: 2 }]);
        default:
          return success([{ id: 1 }], { next_cursor: 'gap' });
      }
    });

    expect(await read('stages')).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it('rejects a repeated cursor on a non-empty page', async () => {
    const { read } = source((url) =>
      success([{ id: url.searchParams.has('cursor') ? 2 : 1 }], { next_cursor: 'gap' }),
    );

    await expect(read('stages')).rejects.toMatchObject({ messageKey: 'sources.app.pagingLoop' });
  });

  it('follows an advancing offset even when the current page contains no records', async () => {
    const { read } = source((url) => {
      const start = url.searchParams.get('start');
      if (start === '200') return success([{ id: 2 }], { pagination: { more_items_in_collection: false } });
      return success(start === '100' ? [] : [{ id: 1 }], {
        pagination: { more_items_in_collection: true, next_start: start === '100' ? 200 : 100 },
      });
    });

    expect(await read('notes')).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it('continues from an empty offset page with only a more-items flag', async () => {
    const { read } = source((url) => {
      if (url.searchParams.get('start') === '100') return success([{ id: 1 }]);
      return success([], { pagination: { more_items_in_collection: true } });
    });

    expect(await read('notes')).toEqual([{ id: 1 }]);
  });
});

describe('Pipedrive related records', () => {
  it.each([402, 403])('reads active deal followers when the archived list returns %s', async (status) => {
    const { connector, read } = source((url) => {
      if (url.pathname === '/api/v2/deals') return success([{ id: 1 }]);
      if (url.pathname === '/api/v2/deals/1/followers') return success([{ user_id: 7 }]);
      if (url.pathname === '/api/v2/deals/archived') return refusal(status);
      if (url.pathname === '/v1/goals/find') return success({ goals: [] });
      return success([]);
    });

    expect(await connector.listObjects(context)).toContainEqual(
      expect.objectContaining({ name: 'dealFollowers' }),
    );
    expect(await read('dealFollowers', { user_id: 'number' }, 'link_id')).toEqual([{ user_id: 7 }]);
  });

  it('fails a child read when every parent list is refused', async () => {
    const { read } = source((url) => {
      if (url.pathname === '/api/v2/deals') return refusal(402);
      if (url.pathname === '/api/v2/deals/archived') return refusal(403);
      throw new Error('A refused parent list cannot supply an ID');
    });

    await expect(read('dealFollowers', { user_id: 'number' }, 'link_id')).rejects.toMatchObject({
      messageKey: 'sources.app.objectNotAllowed',
    });
  });

  it('reads other child records when a parent disappears after enumeration', async () => {
    const { read } = source((url) => {
      if (url.pathname === '/api/v2/products') return success([{ id: 1 }, { id: 2 }]);
      if (url.pathname === '/api/v2/products/1/variations') return refusal(404);
      if (url.pathname === '/api/v2/products/2/variations') return success([{ id: 22 }]);
      return refusal(404);
    });

    expect(await read('productVariations')).toEqual([{ id: 22 }]);
  });

  it('fails when a child lookup returns a permission refusal', async () => {
    const { read } = source((url) => {
      if (url.pathname === '/api/v2/products') return success([{ id: 1 }]);
      return refusal(403);
    });

    await expect(read('productVariations')).rejects.toMatchObject({
      messageKey: 'sources.app.objectNotAllowed',
    });
  });
});
