import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformImport, PlatformPreview, PlatformUploadResponse } from '@riosoma/contracts';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer, type ServerFixture } from '../../../../test/fixture.js';
import { call, finished, PIXEL } from '../../../../test/platforms/harness.js';
import { openPagedFileBuffer } from './paged-buffer.js';
import { accessRichTextToMarkdown } from './reader.js';
import { buildAccessFixture, encodeAttachmentFileData, encodeMr2LvProp } from './fixtures/builder.js';

let kit: TestPostgres;
let server: ServerFixture;
let scratchDir: string;

beforeAll(async () => {
  kit = await startTestPostgres();
  server = await startServer(kit, 'access_import');
  scratchDir = mkdtempSync(join(tmpdir(), 'rio-access-test-'));
}, 60_000);

afterAll(async () => {
  await server?.close();
  await kit?.stop();
  if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
});

async function uploadAccessFile(filename: string, bytes: Buffer): Promise<PlatformUploadResponse> {
  const response = await server.app.inject({
    method: 'POST',
    url: '/api/imports/access/uploads',
    headers: {
      ...server.owner.headers,
      'content-type': 'application/octet-stream',
      'x-file-name': encodeURIComponent(filename),
    },
    payload: bytes,
  });
  expect(response.statusCode, response.body).toBe(200);
  return PlatformUploadResponse.parse(response.json());
}

async function importAccessFile(filename: string, bytes: Buffer, name?: string) {
  const uploaded = await uploadAccessFile(filename, bytes);
  const started = PlatformImport.parse(
    await call(server, 'POST', '/api/imports/access', {
      uploadId: uploaded.uploadId,
      ...(name ? { name } : {}),
      viewName: 'Grid view',
    }),
  );
  const job = await finished(server, 'access', started.id);
  expect(job.state, JSON.stringify(job.error)).toBe('finished');
  return job;
}

describe('Microsoft Access file migration', () => {
  it('streams pages through a bounded LRU page cache without loading the file into memory', () => {
    const filePath = join(scratchDir, 'paged.bin');
    // Write a 2 MB file (512 pages of 4 KB) with a marker near the end.
    const big = Buffer.alloc(2 * 1024 * 1024);
    big[0] = 0xab;
    big.write('END_MARKER', big.length - 10, 'ascii');
    writeFileSync(filePath, big);

    const paged = openPagedFileBuffer(filePath, 4096, 8);
    try {
      expect(paged.buffer.length).toBe(big.length);
      expect(paged.buffer[0]).toBe(0xab);
      expect(paged.buffer.subarray(big.length - 10, big.length).toString('ascii')).toBe('END_MARKER');
    } finally {
      paged.close();
    }
  });

  it('imports an .accdb file with all Access field types, relationships, attachments, multi-value fields, and edge cases', async () => {
    const longMemo = 'Long paragraph line.\n'.repeat(1200); // > 25,000 chars across multi-page memo chain
    const sampleAccdb = buildAccessFixture({
      format: 'accdb',
      tables: [
        {
          name: 'Companies',
          lvProp: encodeMr2LvProp([
            { name: 'Notes', props: { TextFormat: 1 } },
            { name: 'Website', props: { Attributes: 0x8000 } },
            { name: 'Budget', props: { DecimalPlaces: 255 } },
            { name: 'Percent', props: { Format: 'Percent', DecimalPlaces: 255 } },
            {
              name: 'Priority',
              props: { DisplayControl: 111, RowSourceType: 'Value List', RowSource: '"Low";"High"' },
            },
          ]),
          columns: [
            { name: 'ID', type: 'autoLong' },
            { name: 'CompanyName', type: 'text' },
            { name: 'Notes', type: 'memo' },
            { name: 'PlainMemo', type: 'memo' },
            { name: 'Website', type: 'memo' },
            { name: 'Active', type: 'boolean' },
            { name: 'RankByte', type: 'byte' },
            { name: 'Employees', type: 'integer' },
            { name: 'ScoreFloat', type: 'float' },
            { name: 'ScoreDouble', type: 'double' },
            { name: 'Budget', type: 'currency' },
            { name: 'Percent', type: 'double' },
            { name: 'Scaled', type: 'numeric', precision: 15, scale: 12 },
            { name: 'InvalidDate', type: 'datetime' },
            { name: 'PreciseDecimal', type: 'numeric', precision: 22, scale: 4 },
            { name: 'HugeBigInt', type: 'bigint' },
            { name: 'Founded', type: 'datetime' },
            { name: 'Priority', type: 'text' },
            { name: 'Files', type: 'complex', complexTypeId: 1 },
            { name: 'Tags', type: 'complex', complexTypeId: 2, compressedName: true },
            { name: 'LegacyOle', type: 'ole' },
          ],
          rows: [
            {
              ID: 1,
              CompanyName: 'Analytical Engine Co',
              Notes: '<div><b>Pioneering</b> <i>computing</i> <a href="https://example.org">docs</a></div>',
              PlainMemo: longMemo,
              Website: 'Main site#https://analytical.example.com#about#Visit',
              Active: true,
              RankByte: 7,
              Employees: 120,
              ScoreFloat: 3.5,
              ScoreDouble: 99.125,
              Budget: '12345.6700',
              Percent: 0.25,
              Scaled: '0.000000000001',
              InvalidDate: new Date(NaN),
              PreciseDecimal: '12345678901234567.8901',
              HugeBigInt: 9007199254740993n,
              Founded: new Date('1843-06-15T00:00:00.000Z'),
              Priority: 'High',
              Files: 1,
              Tags: 1,
              LegacyOle: Buffer.from([0x15, 0x1c, 0x2f, 0x00]),
            },
            {
              ID: 2,
              CompanyName: 'Difference Engine Ltd',
              Notes: '<b>Text</b> &#99999999; &#x110000; &#x1F600;',
              PlainMemo: 'Short memo',
              Website: 'broken address',
              Active: false,
              RankByte: 1,
              Employees: 12,
              ScoreFloat: 1.25,
              ScoreDouble: 10.5,
              Budget: '500.0000',
              PreciseDecimal: '42.0000',
              HugeBigInt: 42n,
              Founded: new Date('1822-01-01T14:30:00.000Z'),
              Priority: 'Low',
              Files: null,
              Tags: 2,
              LegacyOle: null,
            },
          ],
        },
        {
          name: 'Contacts',
          columns: [
            { name: 'ID', type: 'autoLong' },
            { name: 'FullName', type: 'text' },
            { name: 'CompanyID', type: 'long' },
            { name: 'CompanyByName', type: 'text' },
          ],
          rows: [
            { ID: 1, FullName: 'Ada Lovelace', CompanyID: 1, CompanyByName: 'Difference Engine Ltd' },
            { ID: 2, FullName: 'Charles Babbage', CompanyID: 2 },
          ],
        },
        {
          name: 'EmptyLogs',
          columns: [
            { name: 'ID', type: 'autoLong' },
            { name: 'Message', type: 'text' },
          ],
          rows: [],
        },
        {
          name: 'pg_catalog',
          columns: [
            { name: 'ID', type: 'autoLong' },
            { name: 'Label', type: 'text' },
          ],
          rows: [{ ID: 1, Label: 'Colliding table name' }],
        },
        {
          name: 'LinkedExternal',
          objectType: 6, // LinkedTable
          flags: 0,
          columns: [{ name: 'ID', type: 'long' }],
          rows: [],
        },
        {
          name: 'MSysCustom',
          flags: -2147483648,
          columns: [{ name: 'Key', type: 'text' }],
          rows: [{ Key: 'secret' }],
        },
        {
          name: 'MSysRelationships',
          flags: -2147483648,
          columns: [
            { name: 'szRelationship', type: 'text' },
            { name: 'szObject', type: 'text' },
            { name: 'szColumn', type: 'text' },
            { name: 'szReferencedObject', type: 'text' },
            { name: 'szReferencedColumn', type: 'text' },
            { name: 'grbit', type: 'long' },
            { name: 'ccolumn', type: 'integer' },
          ],
          rows: [
            {
              szRelationship: 'CompanyContacts',
              szObject: 'Contacts',
              szColumn: 'CompanyID',
              szReferencedObject: 'Companies',
              szReferencedColumn: 'ID',
              grbit: 0,
              ccolumn: 1,
            },
            {
              szRelationship: 'CompanyByName',
              szObject: 'Contacts',
              szColumn: 'CompanyByName',
              szReferencedObject: 'Companies',
              szReferencedColumn: 'CompanyName',
              grbit: 0,
              ccolumn: 1,
            },
          ],
        },
        {
          name: 'f_Files',
          flags: -2147483648,
          columns: [
            { name: 'ID', type: 'autoLong' },
            { name: '_id', type: 'long' },
            { name: 'FileName', type: 'text' },
            { name: 'FileType', type: 'text' },
            { name: 'FileData', type: 'ole' },
          ],
          rows: [
            {
              ID: 1,
              _id: 1,
              FileName: 'pixel.png',
              FileType: 'png',
              FileData: encodeAttachmentFileData(PIXEL),
            },
            { ID: 2, _id: 1, FileName: 'damaged.png', FileData: Buffer.alloc(8) },
          ],
        },
        {
          name: 'f_Tags',
          flags: -2147483648,
          columns: [
            { name: 'ID', type: 'autoLong' },
            { name: '_id', type: 'long' },
            { name: 'Value', type: 'text' },
          ],
          rows: [
            { ID: 1, _id: 1, Value: 'Hardware' },
            { ID: 2, _id: 1, Value: 'Research' },
            { ID: 3, _id: 2, Value: 'Archive' },
          ],
        },
        {
          name: 'MSysComplexColumns',
          flags: -2147483648,
          columns: [
            { name: 'ConceptualTableID', type: 'long' },
            { name: 'FlatTableID', type: 'long' },
            { name: 'ColumnName', type: 'text' },
            { name: 'ComplexID', type: 'long' },
          ],
          rows: [], // Populated below once page IDs are known!
        },
      ],
    });

    // Rebuild with exact MSysObjects table IDs for MSysComplexColumns.
    const mdbReaderModule = await import('mdb-reader');
    const tempReader = new mdbReaderModule.default(sampleAccdb);
    const msysRows = tempReader.getTable('MSysObjects').getData();
    const idOf = (name: string) => Number(msysRows.find((r) => r.Name === name)!.Id);
    const finalAccdb = buildAccessFixture({
      format: 'accdb',
      tables: [
        {
          name: 'Companies',
          lvProp: encodeMr2LvProp([
            { name: 'Notes', props: { TextFormat: 1 } },
            { name: 'Website', props: { Attributes: 0x8000 } },
            { name: 'Budget', props: { DecimalPlaces: 255 } },
            { name: 'Percent', props: { Format: 'Percent', DecimalPlaces: 255 } },
            {
              name: 'Priority',
              props: { DisplayControl: 111, RowSourceType: 'Value List', RowSource: '"Low";"High"' },
            },
          ]),
          columns: [
            { name: 'ID', type: 'autoLong' },
            { name: 'CompanyName', type: 'text' },
            { name: 'Notes', type: 'memo' },
            { name: 'PlainMemo', type: 'memo' },
            { name: 'Website', type: 'memo' },
            { name: 'Active', type: 'boolean' },
            { name: 'RankByte', type: 'byte' },
            { name: 'Employees', type: 'integer' },
            { name: 'ScoreFloat', type: 'float' },
            { name: 'ScoreDouble', type: 'double' },
            { name: 'Budget', type: 'currency' },
            { name: 'Percent', type: 'double' },
            { name: 'Scaled', type: 'numeric', precision: 15, scale: 12 },
            { name: 'InvalidDate', type: 'datetime' },
            { name: 'PreciseDecimal', type: 'numeric', precision: 22, scale: 4 },
            { name: 'HugeBigInt', type: 'bigint' },
            { name: 'Founded', type: 'datetime' },
            { name: 'Priority', type: 'text' },
            { name: 'Files', type: 'complex', complexTypeId: 1 },
            { name: 'Tags', type: 'complex', complexTypeId: 2, compressedName: true },
            { name: 'LegacyOle', type: 'ole' },
          ],
          rows: [
            {
              ID: 1,
              CompanyName: 'Analytical Engine Co',
              Notes: '<div><b>Pioneering</b> <i>computing</i> <a href="https://example.org">docs</a></div>',
              PlainMemo: longMemo,
              Website: 'Main site#https://analytical.example.com#about#Visit',
              Active: true,
              RankByte: 7,
              Employees: 120,
              ScoreFloat: 3.5,
              ScoreDouble: 99.125,
              Budget: '12345.6700',
              Percent: 0.25,
              Scaled: '0.000000000001',
              InvalidDate: new Date(NaN),
              PreciseDecimal: '12345678901234567.8901',
              HugeBigInt: 9007199254740993n,
              Founded: new Date('1843-06-15T00:00:00.000Z'),
              Priority: 'High',
              Files: 1,
              Tags: 1,
              LegacyOle: Buffer.from([0x15, 0x1c, 0x2f, 0x00]),
            },
            {
              ID: 2,
              CompanyName: 'Difference Engine Ltd',
              Notes: '<b>Text</b> &#99999999; &#x110000; &#x1F600;',
              PlainMemo: 'Short memo',
              Website: 'broken address',
              Active: false,
              RankByte: 1,
              Employees: 12,
              ScoreFloat: 1.25,
              ScoreDouble: 10.5,
              Budget: '500.0000',
              PreciseDecimal: '42.0000',
              HugeBigInt: 42n,
              Founded: new Date('1822-01-01T14:30:00.000Z'),
              Priority: 'Low',
              Files: null,
              Tags: 2,
              LegacyOle: null,
            },
          ],
        },
        {
          name: 'Contacts',
          columns: [
            { name: 'ID', type: 'autoLong' },
            { name: 'FullName', type: 'text' },
            { name: 'CompanyID', type: 'long' },
            { name: 'CompanyByName', type: 'text' },
          ],
          rows: [
            { ID: 1, FullName: 'Ada Lovelace', CompanyID: 1, CompanyByName: 'Difference Engine Ltd' },
            { ID: 2, FullName: 'Charles Babbage', CompanyID: 2 },
          ],
        },
        {
          name: 'EmptyLogs',
          columns: [
            { name: 'ID', type: 'autoLong' },
            { name: 'Message', type: 'text' },
          ],
          rows: [],
        },
        {
          name: 'pg_catalog',
          columns: [
            { name: 'ID', type: 'autoLong' },
            { name: 'Label', type: 'text' },
          ],
          rows: [{ ID: 1, Label: 'Colliding table name' }],
        },
        {
          name: 'LinkedExternal',
          objectType: 6,
          flags: 0,
          columns: [{ name: 'ID', type: 'long' }],
          rows: [],
        },
        {
          name: 'MSysCustom',
          flags: -2147483648,
          columns: [{ name: 'Key', type: 'text' }],
          rows: [{ Key: 'secret' }],
        },
        {
          name: 'MSysRelationships',
          flags: -2147483648,
          columns: [
            { name: 'szRelationship', type: 'text' },
            { name: 'szObject', type: 'text' },
            { name: 'szColumn', type: 'text' },
            { name: 'szReferencedObject', type: 'text' },
            { name: 'szReferencedColumn', type: 'text' },
            { name: 'grbit', type: 'long' },
            { name: 'ccolumn', type: 'integer' },
          ],
          rows: [
            {
              szRelationship: 'CompanyContacts',
              szObject: 'Contacts',
              szColumn: 'CompanyID',
              szReferencedObject: 'Companies',
              szReferencedColumn: 'ID',
              grbit: 0,
              ccolumn: 1,
            },
            {
              szRelationship: 'CompanyByName',
              szObject: 'Contacts',
              szColumn: 'CompanyByName',
              szReferencedObject: 'Companies',
              szReferencedColumn: 'CompanyName',
              grbit: 0,
              ccolumn: 1,
            },
          ],
        },
        {
          name: 'f_Files',
          flags: -2147483648,
          columns: [
            { name: 'ID', type: 'autoLong' },
            { name: '_id', type: 'long' },
            { name: 'FileName', type: 'text' },
            { name: 'FileType', type: 'text' },
            { name: 'FileData', type: 'ole' },
          ],
          rows: [
            {
              ID: 1,
              _id: 1,
              FileName: 'pixel.png',
              FileType: 'png',
              FileData: encodeAttachmentFileData(PIXEL),
            },
            { ID: 2, _id: 1, FileName: 'damaged.png', FileData: Buffer.alloc(8) },
          ],
        },
        {
          name: 'f_Tags',
          flags: -2147483648,
          columns: [
            { name: 'ID', type: 'autoLong' },
            { name: '_id', type: 'long' },
            { name: 'Value', type: 'text' },
          ],
          rows: [
            { ID: 1, _id: 1, Value: 'Hardware' },
            { ID: 2, _id: 1, Value: 'Research' },
            { ID: 3, _id: 2, Value: 'Archive' },
          ],
        },
        {
          name: 'MSysComplexColumns',
          flags: -2147483648,
          columns: [
            { name: 'ConceptualTableID', type: 'long' },
            { name: 'FlatTableID', type: 'long' },
            { name: 'ColumnName', type: 'text' },
            { name: 'ComplexID', type: 'long' },
          ],
          rows: [
            {
              ConceptualTableID: idOf('Companies'),
              FlatTableID: idOf('f_Files'),
              ColumnName: 'Files',
              ComplexID: 1,
            },
            {
              ConceptualTableID: idOf('Companies'),
              FlatTableID: idOf('f_Tags'),
              ColumnName: 'Tags',
              ComplexID: 2,
            },
          ],
        },
      ],
    });

    const uploaded = await uploadAccessFile('CompanyBase.accdb', finalAccdb);
    const preview = PlatformPreview.parse(
      await call(server, 'POST', '/api/imports/access/preview', { uploadId: uploaded.uploadId }),
    );
    expect(preview.tables.map((t) => t.name)).toEqual(['Companies', 'Contacts', 'EmptyLogs', 'pg_catalog']);
    expect(preview.notes.map((n) => n.messageKey)).toContain(
      'import.platform.report.accessSystemTablesSkipped',
    );
    expect(preview.notes.map((n) => n.messageKey)).toContain(
      'import.platform.report.accessLinkedTablesSkipped',
    );
    expect(preview.notes.map((n) => n.messageKey)).toContain('import.platform.report.accessOleSkipped');

    const started = PlatformImport.parse(
      await call(server, 'POST', '/api/imports/access', {
        uploadId: uploaded.uploadId,
        name: 'Access Migration',
        viewName: 'Grid view',
      }),
    );
    const job = await finished(server, 'access', started.id);
    expect(job.state, JSON.stringify(job.error)).toBe('finished');
    expect(job.report!.tables).toBe(4);
    expect(job.report!.records).toBe(5);
    expect(job.report!.files).toBe(1);
    expect(
      job.report!.items.find((item) => item.messageKey === 'import.platform.report.filesFailed'),
    ).toMatchObject({ name: 'Files', params: { count: 1 } });
    expect(
      job
        .report!.items.filter((item) => item.messageKey === 'import.platform.report.valuesDropped')
        .map((item) => item.name)
        .sort(),
    ).toEqual(['InvalidDate', 'Website']);

    const schema = await call<{
      tables: Array<{ id: string; name: string }>;
      fields: Array<{
        id: string;
        tableId: string;
        name: string;
        type: string;
        options: Record<string, unknown>;
      }>;
      views: Array<{ id: string; tableId: string; type: string }>;
    }>(server, 'GET', `/api/databases/${job.databaseId}/schema`);

    const companiesTable = schema.tables.find((t) => t.name === 'Companies')!;
    const contactsTable = schema.tables.find((t) => t.name === 'Contacts')!;
    const emptyTable = schema.tables.find((t) => t.name === 'EmptyLogs')!;
    const reservedTable = schema.tables.find((t) => t.name === 'pg_catalog')!;
    expect(companiesTable && contactsTable && emptyTable && reservedTable).toBeTruthy();

    const field = (tableId: string, name: string) =>
      schema.fields.find((f) => f.tableId === tableId && f.name === name)!;

    expect(field(companiesTable.id, 'ID').type).toBe('autoNumber');
    expect(field(companiesTable.id, 'CompanyName').type).toBe('text');
    expect(field(companiesTable.id, 'Notes')).toMatchObject({
      type: 'longText',
      options: { richText: true },
    });
    expect(field(companiesTable.id, 'PlainMemo')).toMatchObject({
      type: 'longText',
      options: { richText: false },
    });
    expect(field(companiesTable.id, 'Website').type).toBe('url');
    expect(field(companiesTable.id, 'Active').type).toBe('checkbox');
    expect(field(companiesTable.id, 'RankByte').type).toBe('number');
    expect(field(companiesTable.id, 'Employees').type).toBe('number');
    expect(field(companiesTable.id, 'Budget')).toMatchObject({ type: 'currency', options: { precision: 2 } });
    expect(field(companiesTable.id, 'Percent')).toMatchObject({ type: 'percent', options: { precision: 2 } });
    expect(field(companiesTable.id, 'Scaled')).toMatchObject({ type: 'number', options: { precision: 8 } });
    // Numbers beyond JS safe integer range are kept as exact text.
    expect(field(companiesTable.id, 'PreciseDecimal').type).toBe('text');
    expect(field(companiesTable.id, 'HugeBigInt').type).toBe('text');
    expect(field(companiesTable.id, 'Founded').type).toBe('date');
    expect(field(companiesTable.id, 'Priority').type).toBe('singleSelect');
    expect(field(companiesTable.id, 'Files').type).toBe('attachment');
    expect(field(companiesTable.id, 'Tags').type).toBe('multipleSelect');
    expect(field(companiesTable.id, 'LegacyOle')).toBeUndefined();
    expect(field(contactsTable.id, 'CompanyID').type).toBe('link');

    const companyView = schema.views.find((v) => v.tableId === companiesTable.id && v.type === 'grid')!;
    const companyRows = await call<{ rows: Array<{ id: string; values: Record<string, unknown> }> }>(
      server,
      'GET',
      `/api/views/${companyView.id}/rows?limit=100`,
    );
    const first = companyRows.rows[0]!.values;
    expect(first[field(companiesTable.id, 'Notes').id]).toBe(
      '**Pioneering** *computing* [docs](https://example.org)',
    );
    expect(first[field(companiesTable.id, 'PlainMemo').id]).toBe(longMemo);
    expect(first[field(companiesTable.id, 'Website').id]).toBe('https://analytical.example.com#about');
    expect(first[field(companiesTable.id, 'HugeBigInt').id]).toBe('9007199254740993');
    expect(first[field(companiesTable.id, 'PreciseDecimal').id]).toBe('12345678901234567.8901');
    expect(first[field(companiesTable.id, 'Founded').id]).toBe('1843-06-15T00:00:00.000Z');
    expect(first[field(companiesTable.id, 'Files').id]).toHaveLength(1);
    const tagChoices = field(companiesTable.id, 'Tags').options.choices as Array<{
      id: string;
      name: string;
    }>;
    const tagNames = (first[field(companiesTable.id, 'Tags').id] as string[]).map(
      (id) => tagChoices.find((c) => c.id === id)!.name,
    );
    expect(tagNames).toEqual(['Hardware', 'Research']);

    const contactView = schema.views.find((v) => v.tableId === contactsTable.id && v.type === 'grid')!;
    const contactRows = await call<{ rows: Array<{ values: Record<string, unknown> }> }>(
      server,
      'GET',
      `/api/views/${contactView.id}/rows?limit=100`,
    );
    const ada = contactRows.rows.find(
      (r) => r.values[field(contactsTable.id, 'FullName').id] === 'Ada Lovelace',
    )!;
    expect(ada.values[field(contactsTable.id, 'CompanyID').id]).toEqual([companyRows.rows[0]!.id]);
    expect(ada.values[field(contactsTable.id, 'CompanyByName').id]).toEqual([companyRows.rows[1]!.id]);
    const second = companyRows.rows[1]!.values;
    expect(second[field(companiesTable.id, 'Founded').id]).toBe('1822-01-01T14:30:00.000Z');
    expect(second[field(companiesTable.id, 'Notes').id]).toBe('**Text** &#99999999; &#x110000; 😀');
  });

  it('normalizes Auto decimal places and scale before creating fields', async () => {
    const job = await importAccessFile(
      'precision.accdb',
      buildAccessFixture({
        tables: [
          {
            name: 'Numbers',
            columns: [
              { name: 'Name', type: 'text' },
              { name: 'Rate', type: 'long' },
              { name: 'Cost', type: 'currency' },
              { name: 'Exact', type: 'numeric', precision: 15, scale: 12 },
            ],
            rows: [{ Name: 'Row', Rate: 1, Cost: '3.50', Exact: '0.000000000001' }],
            lvProp: encodeMr2LvProp([
              { name: 'Rate', props: { Format: 'Percent', DecimalPlaces: 255 } },
              { name: 'Cost', props: { DecimalPlaces: 255 } },
            ]),
          },
        ],
      }),
    );
    const schema = await call<{ fields: Array<{ name: string; type: string; options: unknown }> }>(
      server,
      'GET',
      `/api/databases/${job.databaseId}/schema`,
    );
    expect(schema.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'Rate',
          type: 'percent',
          options: expect.objectContaining({ precision: 0 }),
        }),
        expect.objectContaining({
          name: 'Cost',
          type: 'currency',
          options: expect.objectContaining({ precision: 2 }),
        }),
        expect.objectContaining({
          name: 'Exact',
          type: 'number',
          options: expect.objectContaining({ precision: 8 }),
        }),
      ]),
    );
  });

  it('names records from a long-text primary column while keeping the full text', async () => {
    const job = await importAccessFile(
      'longtext-primary.accdb',
      buildAccessFixture({
        tables: [
          {
            name: 'Notes',
            columns: [{ name: 'Note', type: 'memo' }],
            rows: [{ Note: 'First note' }, { Note: 'Second note' }],
          },
        ],
      }),
    );
    const schema = await call<{
      tables: Array<{ id: string; name: string; primaryFieldId: string }>;
      fields: Array<{ id: string; tableId: string; name: string; type: string }>;
      views: Array<{ id: string; tableId: string; type: string }>;
    }>(server, 'GET', `/api/databases/${job.databaseId}/schema`);
    const notesTable = schema.tables.find((table) => table.name === 'Notes')!;
    const noteField = schema.fields.find(
      (field) => field.tableId === notesTable.id && field.name === 'Note',
    )!;
    expect(noteField.type).toBe('longText');
    const primaryField = schema.fields.find((field) => field.id === notesTable.primaryFieldId)!;
    expect(primaryField.type).toBe('text');
    expect(primaryField.id).not.toBe(noteField.id);
    const view = schema.views.find((v) => v.tableId === notesTable.id && v.type === 'grid')!;
    const { rows } = await call<{ rows: Array<{ values: Record<string, unknown> }> }>(
      server,
      'GET',
      `/api/views/${view.id}/rows?limit=100`,
    );
    expect(rows.map((row) => row.values[primaryField.id]).sort()).toEqual(['First note', 'Second note']);
    expect(rows.map((row) => row.values[noteField.id]).sort()).toEqual(['First note', 'Second note']);
    expect(
      job.report!.items.some((item) => item.messageKey === 'import.platform.report.primaryShortened'),
    ).toBe(false);
  });

  it('keeps malformed numeric rich-text entities without throwing', () => {
    expect(accessRichTextToMarkdown('<em>&#99999999; &#xD800; &#x1F600;</em>')).toBe(
      '*&#99999999; &#xD800; 😀*',
    );
  });

  it('imports a Jet4 .mdb fixture file', async () => {
    const mdb = readFileSync(join(import.meta.dirname, 'fixtures/sample.mdb'));
    const job = await importAccessFile('sample.mdb', mdb, 'Legacy MDB');
    expect(job.report!.tables).toBe(1);
    expect(job.report!.records).toBe(2);
  });

  it('fails with a clear message on password-protected .mdb and encrypted .accdb files', async () => {
    const jetPassword = buildAccessFixture({
      format: 'mdb',
      password: 'secret',
      tables: [{ name: 'Items', columns: [{ name: 'Name', type: 'text' }], rows: [] }],
    });
    const up1 = await uploadAccessFile('locked.mdb', jetPassword);
    const res1 = await call<{ error: { messageKey: string } }>(
      server,
      'POST',
      '/api/imports/access/preview',
      { uploadId: up1.uploadId },
      422,
    );
    expect(res1.error.messageKey).toBe('import.platform.passwordProtected');

    const agile = buildAccessFixture({
      format: 'accdb',
      agileEncrypted: true,
      tables: [{ name: 'Items', columns: [{ name: 'Name', type: 'text' }], rows: [] }],
    });
    const up2 = await uploadAccessFile('encrypted.accdb', agile);
    const res2 = await call<{ error: { messageKey: string } }>(
      server,
      'POST',
      '/api/imports/access',
      { uploadId: up2.uploadId },
      422,
    );
    expect(res2.error.messageKey).toBe('import.platform.passwordProtected');
  });

  it('fails with a clear message on malformed files', async () => {
    const up = await uploadAccessFile('broken.accdb', Buffer.from('not an access database'));
    const res = await call<{ error: { messageKey: string } }>(
      server,
      'POST',
      '/api/imports/access/preview',
      { uploadId: up.uploadId },
      422,
    );
    expect(res.error.messageKey).toBe('import.platform.malformedFile');
  });
});
