import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { LIMITS, PlatformImport, PlatformPreview, PlatformUploadResponse } from '@riosoma/contracts';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startServer, type ServerFixture } from '../../../../test/fixture.js';
import { call, finished } from '../../../../test/platforms/harness.js';
import { streamFmpxmlRows } from './xml.js';

let kit: TestPostgres;
let server: ServerFixture;

beforeAll(async () => {
  kit = await startTestPostgres();
  server = await startServer(kit, 'filemaker_import');
}, 60_000);

afterAll(async () => {
  await server?.close();
  await kit?.stop();
});

const fixture = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures', name));

async function uploadFile(
  filename: string,
  payload: Buffer | Readable,
  uploadId?: string,
): Promise<PlatformUploadResponse> {
  const response = await server.app.inject({
    method: 'POST',
    url: '/api/imports/filemaker/uploads',
    headers: {
      ...server.owner.headers,
      'content-type': 'application/octet-stream',
      'x-file-name': encodeURIComponent(filename),
      ...(uploadId ? { 'x-upload-id': uploadId } : {}),
    },
    payload,
  });
  expect(response.statusCode, response.body).toBe(200);
  return PlatformUploadResponse.parse(response.json());
}

describe('FileMaker XML migration', () => {
  it('imports multiple FMPXMLRESULT tables with DDR relationships, value lists, types, and edge cases', async () => {
    let up = await uploadFile('customers.xml', fixture('customers.xml'));
    up = await uploadFile('orders.xml', fixture('orders.xml'), up.uploadId);
    up = await uploadFile('empty.xml', fixture('empty.xml'), up.uploadId);
    up = await uploadFile('reserved.xml', fixture('reserved.xml'), up.uploadId);
    up = await uploadFile('ddr.xml', fixture('ddr.xml'), up.uploadId);

    expect(up.files.map((f) => f.role)).toEqual(['table', 'table', 'table', 'table', 'ddr']);

    const preview = PlatformPreview.parse(
      await call(server, 'POST', '/api/imports/filemaker/preview', { uploadId: up.uploadId }),
    );
    expect(preview.tables.map((t) => t.name)).toEqual([
      'Customers',
      'Orders',
      'EmptyArchive',
      'information_schema',
    ]);

    const started = PlatformImport.parse(
      await call(server, 'POST', '/api/imports/filemaker', {
        uploadId: up.uploadId,
        name: 'FileMaker Sales',
        viewName: 'Grid view',
      }),
    );
    const job = await finished(server, 'filemaker', started.id);
    expect(job.state, JSON.stringify(job.error)).toBe('finished');
    expect(job.report!.tables).toBe(4);
    expect(job.report!.records).toBe(6);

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

    const customers = schema.tables.find((t) => t.name === 'Customers')!;
    const orders = schema.tables.find((t) => t.name === 'Orders')!;
    const empty = schema.tables.find((t) => t.name === 'EmptyArchive')!;
    const reserved = schema.tables.find((t) => t.name === 'information_schema')!;
    expect(customers && orders && empty && reserved).toBeTruthy();

    const field = (tableId: string, name: string) =>
      schema.fields.find((f) => f.tableId === tableId && f.name === name)!;

    expect(field(customers.id, 'CustomerID').type).toBe('text');
    expect(field(customers.id, 'Revenue').type).toBe('number');
    // Numbers beyond JS safe integer range stay exact text.
    expect(field(customers.id, 'ExternalRef').type).toBe('text');
    expect(field(customers.id, 'Founded').type).toBe('date');
    expect(field(customers.id, 'CheckIn').type).toBe('time');
    expect(field(customers.id, 'Created')).toMatchObject({ type: 'date', options: { includeTime: true } });
    expect(field(customers.id, 'Logo').type).toBe('text');
    expect(field(customers.id, 'Status').type).toBe('singleSelect');
    expect(field(customers.id, 'Tags').type).toBe('multipleSelect');
    // Calculated and Summary fields come across as their result types.
    expect(field(customers.id, 'DisplayLabel').type).toBe('text');
    expect(field(customers.id, 'TotalOrders').type).toBe('number');
    // Duplicate field names are deduplicated cleanly without losing values.
    expect(field(customers.id, 'Notes').type).toBe('longText');
    expect(field(customers.id, 'Notes 2').type).toBe('text');
    // Relationship from DDR created link field on Orders -> Customers.
    expect(field(orders.id, 'CustomerFK').type).toBe('link');

    const custView = schema.views.find((v) => v.tableId === customers.id && v.type === 'grid')!;
    const custRows = await call<{ rows: Array<{ id: string; values: Record<string, unknown> }> }>(
      server,
      'GET',
      `/api/views/${custView.id}/rows?limit=100`,
    );
    const ada = custRows.rows.find((r) => r.values[field(customers.id, 'CustomerID').id] === 'C1')!;
    const charles = custRows.rows.find((r) => r.values[field(customers.id, 'CustomerID').id] === 'C2')!;

    expect(ada.values[field(customers.id, 'ExternalRef').id]).toBe('9007199254740993');
    expect(charles.values[field(customers.id, 'ExternalRef').id]).toBe('9007199254740999123');
    expect(ada.values[field(customers.id, 'Founded').id]).toBe('1815-12-10');
    expect(charles.values[field(customers.id, 'Founded').id]).toBe('1791-12-26');
    expect(ada.values[field(customers.id, 'CheckIn').id]).toBe('14:30:15');
    expect(ada.values[field(customers.id, 'Created').id]).toBe('1850-05-12T09:05:00.000Z');
    expect(charles.values[field(customers.id, 'Created').id]).toBe('1776-07-04T12:00:00.000Z');
    expect(ada.values[field(customers.id, 'Notes').id]).toBe('Primary note');
    expect(ada.values[field(customers.id, 'Notes 2').id]).toBe('Secondary note');
    expect(charles.values[field(customers.id, 'Notes').id]).toBe('Line one\nLine two');
    expect(charles.values[field(customers.id, 'Notes 2').id]).toBe('Duplicate field value');

    const statusChoices = field(customers.id, 'Status').options.choices as Array<{
      id: string;
      name: string;
    }>;
    expect(statusChoices.map((c) => c.name)).toEqual(['Active', 'Paused', 'Closed']);
    const tagsChoices = field(customers.id, 'Tags').options.choices as Array<{ id: string; name: string }>;
    const adaTags = (ada.values[field(customers.id, 'Tags').id] as string[]).map(
      (id) => tagsChoices.find((c) => c.id === id)!.name,
    );
    expect(adaTags).toEqual(['VIP', 'Enterprise']);

    const ordersView = schema.views.find((v) => v.tableId === orders.id && v.type === 'grid')!;
    const orderRows = await call<{ rows: Array<{ values: Record<string, unknown> }> }>(
      server,
      'GET',
      `/api/views/${ordersView.id}/rows?limit=100`,
    );
    expect(orderRows.rows[0]!.values[field(orders.id, 'CustomerFK').id]).toEqual([ada.id]);
    expect(orderRows.rows[1]!.values[field(orders.id, 'CustomerFK').id]).toEqual([ada.id]);

    expect(
      job.report!.items.some((item) => item.messageKey === 'import.platform.report.filemakerContainerText'),
    ).toBe(true);
    expect(
      job.report!.items.some((item) => item.messageKey === 'import.platform.report.triggerFormula'),
    ).toBe(true);
    expect(job.report!.items.some((item) => item.messageKey === 'import.platform.report.valueSnapshot')).toBe(
      true,
    );
  });

  it('streams very long text and many rows without buffering the full XML export', async () => {
    const longText = 'A'.repeat(120_000);
    async function* generateLargeXml() {
      yield `<?xml version="1.0" encoding="UTF-8"?><FMPXMLRESULT><ERRORCODE>0</ERRORCODE><DATABASE DATEFORMAT="yyyy-M-d" LAYOUT="BigExport" NAME="Big.fmp12" RECORDS="600" TIMEFORMAT="24h"/><METADATA><FIELD NAME="Code" TYPE="TEXT"/><FIELD NAME="Body" TYPE="TEXT"/></METADATA><RESULTSET FOUND="600">`;
      for (let i = 0; i < 600; i++) {
        const body = i === 0 ? longText : `Row ${i}`;
        yield `<ROW RECORDID="${i + 1}"><COL><DATA>R-${i}</DATA></COL><COL><DATA>${body}</DATA></COL></ROW>`;
      }
      yield `</RESULTSET></FMPXMLRESULT>`;
    }

    const up = await uploadFile('big.xml', Readable.from(generateLargeXml()));
    const job = await finished(
      server,
      'filemaker',
      PlatformImport.parse(
        await call(server, 'POST', '/api/imports/filemaker', { uploadId: up.uploadId, viewName: 'Grid' }),
      ).id,
    );
    expect(job.state).toBe('finished');
    expect(job.report!.records).toBe(600);

    const schema = await call<{
      tables: Array<{ id: string }>;
      fields: Array<{ id: string; name: string; type: string }>;
      views: Array<{ id: string }>;
    }>(server, 'GET', `/api/databases/${job.databaseId}/schema`);
    expect(schema.fields.find((f) => f.name === 'Body')!.type).toBe('longText');
    const rows = await call<{ rows: Array<{ values: Record<string, unknown> }> }>(
      server,
      'GET',
      `/api/views/${schema.views[0]!.id}/rows?limit=5`,
    );
    expect(rows.rows[0]!.values[schema.fields.find((f) => f.name === 'Body')!.id]).toBe(longText);

    // Also verify streamFmpxmlRows yields bounded batches directly.
    let batches = 0;
    let total = 0;
    for await (const batch of streamFmpxmlRows(join(import.meta.dirname, 'fixtures/customers.xml'), 2)) {
      batches++;
      total += batch.length;
    }
    expect(batches).toBe(2);
    expect(total).toBe(3);
  });

  it('names records from a sole long-text column, cut to the text limit, keeping the full text', async () => {
    const note = 'A'.repeat(120_000);
    const xml = Buffer.from(`
      <FMPXMLRESULT><DATABASE LAYOUT="Notes" RECORDS="1"/><METADATA><FIELD NAME="Note" TYPE="TEXT"/></METADATA>
        <RESULTSET FOUND="1"><ROW><COL><DATA>${note}</DATA></COL></ROW></RESULTSET>
      </FMPXMLRESULT>`);
    const { uploadId } = await uploadFile('notes.xml', xml);
    const started = PlatformImport.parse(await call(server, 'POST', '/api/imports/filemaker', { uploadId }));
    const job = await finished(server, 'filemaker', started.id);
    expect(job.state, JSON.stringify(job.error)).toBe('finished');
    const schema = await call<{
      tables: Array<{ primaryFieldId: string }>;
      fields: Array<{ id: string; name: string; type: string }>;
      views: Array<{ id: string }>;
    }>(server, 'GET', `/api/databases/${job.databaseId}/schema`);
    const noteField = schema.fields.find((field) => field.name === 'Note')!;
    expect(noteField.type).toBe('longText');
    const primaryField = schema.fields.find((field) => field.id === schema.tables[0]!.primaryFieldId)!;
    expect(primaryField.type).toBe('text');
    expect(primaryField.id).not.toBe(noteField.id);
    const { rows } = await call<{ rows: Array<{ values: Record<string, unknown> }> }>(
      server,
      'GET',
      `/api/views/${schema.views[0]!.id}/rows?limit=5`,
    );
    // The record name is the text cut to the limit; the full note stays in its long-text field.
    expect(rows[0]!.values[primaryField.id]).toBe(note.slice(0, LIMITS.textLength));
    expect(rows[0]!.values[noteField.id]).toBe(note);
    expect(
      job.report!.items.some((item) => item.messageKey === 'import.platform.report.primaryShortened'),
    ).toBe(true);
  });

  it('keeps record names from a sole long-text column when the values fit the text limit', async () => {
    const first = 'B'.repeat(300);
    const second = 'C'.repeat(400);
    const xml = Buffer.from(`
      <FMPXMLRESULT><DATABASE LAYOUT="Notes" RECORDS="2"/><METADATA><FIELD NAME="Note" TYPE="TEXT"/></METADATA>
        <RESULTSET FOUND="2"><ROW><COL><DATA>${first}</DATA></COL></ROW><ROW><COL><DATA>${second}</DATA></COL></ROW></RESULTSET>
      </FMPXMLRESULT>`);
    const { uploadId } = await uploadFile('short-notes.xml', xml);
    const started = PlatformImport.parse(await call(server, 'POST', '/api/imports/filemaker', { uploadId }));
    const job = await finished(server, 'filemaker', started.id);
    expect(job.state, JSON.stringify(job.error)).toBe('finished');
    const schema = await call<{
      tables: Array<{ primaryFieldId: string }>;
      fields: Array<{ id: string; name: string; type: string }>;
      views: Array<{ id: string }>;
    }>(server, 'GET', `/api/databases/${job.databaseId}/schema`);
    const noteField = schema.fields.find((field) => field.name === 'Note')!;
    expect(noteField.type).toBe('longText');
    const primaryField = schema.fields.find((field) => field.id === schema.tables[0]!.primaryFieldId)!;
    expect(primaryField.type).toBe('text');
    const { rows } = await call<{ rows: Array<{ values: Record<string, unknown> }> }>(
      server,
      'GET',
      `/api/views/${schema.views[0]!.id}/rows?limit=5`,
    );
    expect(rows.map((row) => row.values[primaryField.id]).sort()).toEqual([first, second].sort());
    expect(rows.map((row) => row.values[noteField.id]).sort()).toEqual([first, second].sort());
    expect(
      job.report!.items.some((item) => item.messageKey === 'import.platform.report.primaryShortened'),
    ).toBe(false);
  });

  it('reports invalid dates and timestamps while leaving empty cells alone', async () => {
    const xml = Buffer.from(`
      <FMPXMLRESULT><DATABASE LAYOUT="Dates" DATEFORMAT="M/d/yyyy"/>
        <METADATA><FIELD NAME="Date" TYPE="DATE"/><FIELD NAME="Timestamp" TYPE="TIMESTAMP"/></METADATA>
        <RESULTSET>
          <ROW><COL><DATA>2/30/2020</DATA></COL><COL><DATA>2020-02-30T10:00:00Z</DATA></COL></ROW>
          <ROW><COL><DATA> </DATA></COL><COL><DATA/></COL></ROW>
          <ROW><COL><DATA>6/15/1843</DATA></COL><COL><DATA>6/15/1843 1:15 PM</DATA></COL></ROW>
        </RESULTSET>
      </FMPXMLRESULT>`);
    const { uploadId } = await uploadFile('dates.xml', xml);
    const readers = server.ctx.platformImports!.readers;
    const original = readers.filemaker;
    const schema = vi.fn();
    const factory = vi.spyOn(readers, 'filemaker').mockImplementation((context) => {
      const reader = original(context);
      return {
        ...reader,
        source(id) {
          const source = reader.source(id);
          const scan = source.schema.bind(source);
          source.schema = () => {
            schema();
            return scan();
          };
          return source;
        },
      };
    });
    try {
      const started = PlatformImport.parse(
        await call(server, 'POST', '/api/imports/filemaker', { uploadId }),
      );
      const job = await finished(server, 'filemaker', started.id);
      expect(job.state, JSON.stringify(job.error)).toBe('finished');
      expect(schema).toHaveBeenCalledTimes(1);
      expect(
        job.report!.items.filter((item) => item.messageKey === 'import.platform.report.valuesDropped'),
      ).toMatchObject([
        { name: 'Date', params: { count: 1 } },
        { name: 'Timestamp', params: { count: 1 } },
      ]);
    } finally {
      factory.mockRestore();
    }
  });

  it('fails with a clear message on malformed XML files', async () => {
    const up = await uploadFile('malformed.xml', fixture('malformed.xml'));
    const res = await call<{ error: { messageKey: string } }>(
      server,
      'POST',
      '/api/imports/filemaker/preview',
      { uploadId: up.uploadId },
      422,
    );
    expect(res.error.messageKey).toBe('import.platform.malformedFile');
  });
});
