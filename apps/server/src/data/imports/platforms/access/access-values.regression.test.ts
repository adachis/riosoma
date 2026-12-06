import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildAccessFixture, encodeMr2LvProp, type FixtureTable } from './fixtures/builder.js';
import { accessReader } from './reader.js';

async function withDatabase(
  tables: FixtureTable[],
  test: (source: ReturnType<ReturnType<typeof accessReader>['source']>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), 'rio-access-values-'));
  const path = join(dir, 'source.accdb');
  const source = accessReader({
    platform: 'access',
    address: '',
    client() {
      throw new Error('Access does not use a remote client');
    },
    credential: {
      kind: 'upload',
      upload: {
        id: 'upload',
        platform: 'access',
        orgId: 'org',
        userId: 'user',
        dir,
        files: [{ path, name: 'source.accdb', size: 0, role: 'database' }],
        totalBytes: 0,
        createdAt: 0,
        locked: false,
      },
    },
  }).source('upload');
  try {
    await writeFile(path, buildAccessFixture({ tables }));
    await test(source);
  } finally {
    await source.close?.();
    await rm(dir, { recursive: true, force: true });
  }
}

it('keeps a plain Access memo column as text when a note contains a hash-delimited URL', async () => {
  const example = 'Use #https://example.org/docs# to find the instructions.';
  await withDatabase(
    [
      {
        name: 'Notes',
        columns: [
          { name: 'ID', type: 'autoLong' },
          { name: 'Memo', type: 'memo' },
        ],
        rows: [
          { ID: 1, Memo: example },
          { ID: 2, Memo: 'Call the customer tomorrow.' },
        ],
      },
    ],
    async (source) => {
      const [table] = (await source.schema()).tables;
      const field = table!.fields.find((field) => field.source.name === 'Memo');
      expect(field).toMatchObject({ kind: 'value', spec: { type: 'longText' } });
      if (field?.kind !== 'value') throw new Error('Expected a value field');
      expect(field.read(example)).toBe(example);
    },
  );
});

it('retains stored multiselect values removed from the current Access Value List', async () => {
  await withDatabase(
    [
      {
        name: 'Items',
        columns: [
          { name: 'ID', type: 'autoLong' },
          { name: 'Tags', type: 'complex', complexTypeId: 1 },
        ],
        rows: [{ ID: 1, Tags: 1 }],
        lvProp: encodeMr2LvProp([
          {
            name: 'Tags',
            props: { RowSourceType: 'Value List', RowSource: '"Current"', AllowMultipleValues: true },
          },
        ]),
      },
      {
        name: 'f_Tags',
        columns: [
          { name: 'ID', type: 'autoLong' },
          { name: '_id', type: 'long' },
          { name: 'Value', type: 'text' },
        ],
        rows: [
          { ID: 1, _id: 1, Value: 'Current' },
          { ID: 2, _id: 1, Value: 'Retired' },
        ],
      },
      {
        name: 'MSysComplexColumns',
        columns: [
          { name: 'ConceptualTableID', type: 'long' },
          { name: 'FlatTableID', type: 'long' },
          { name: 'ColumnName', type: 'text' },
          { name: 'ComplexID', type: 'long' },
        ],
        // The fixture allocates four reserved pages before the user table definitions.
        rows: [{ ConceptualTableID: 4, FlatTableID: 5, ColumnName: 'Tags', ComplexID: 1 }],
      },
    ],
    async (source) => {
      const [table] = (await source.schema()).tables;
      const tags = table!.fields.find((field) => field.source.name === 'Tags');
      if (tags?.kind !== 'value' || tags.spec.type !== 'multipleSelect')
        throw new Error('Expected an imported multiselect');
      for await (const [row] of source.records(table!)) {
        expect(row!.values.Tags).toEqual(['Current', 'Retired']);
        const ids = tags.read(row!.values.Tags);
        expect(
          tags.spec.options.choices
            .filter((choice) => (ids as string[]).includes(choice.id))
            .map((choice) => choice.name),
        ).toEqual(['Current', 'Retired']);
      }
      expect(tags.notes).toContainEqual(
        expect.objectContaining({ key: 'import.platform.report.selectExpanded' }),
      );
    },
  );
});

it('recognizes a declared Access hyperlink from the column flags', async () => {
  const url = 'https://example.org/docs';
  await withDatabase(
    [
      {
        name: 'Links',
        columns: [{ name: 'URL', type: 'memo', hyperlink: true }],
        rows: [{ URL: url }],
      },
    ],
    async (source) => {
      const [table] = (await source.schema()).tables;
      const [field] = table!.fields;
      expect(field).toMatchObject({ kind: 'value', spec: { type: 'url' } });
      if (field?.kind !== 'value') throw new Error('Expected a value field');
      expect(field.read(url)).toBe(url);
    },
  );
});
