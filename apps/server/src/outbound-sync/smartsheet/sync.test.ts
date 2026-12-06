import { newId, type SyncOutRuns } from '@riosoma/contracts';
import { query, sql } from '@riosoma/db';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { apply, createRecords, updateRecord } from '../../automations/automations.test-helpers.js';
import { dataStore } from '../../data/context.js';
import type { OutboundRequest } from '../destination.js';
import { tables } from '../store.js';
import { startServer, type ServerFixture } from '../../test/fixture.js';
import { startFakeSmartsheet } from './fake-smartsheet.js';
import { source, syncSheet } from './smartsheet.test-helpers.js';

const token = 'smartsheet-test-token';
const destination = {
  kind: 'smartsheet',
  region: 'eu',
  container: { kind: 'folder', id: '91' },
  table: { mode: 'new', name: 'Projects' },
} as const;

let kit: TestPostgres;
let server: ServerFixture;
let fake: Awaited<ReturnType<typeof startFakeSmartsheet>>;
let waits: number[];

beforeAll(async () => {
  kit = await startTestPostgres();
  server = await startServer(kit, 'smartsheetout', {
    outboundSyncPollMs: 0,
    automationsAllowPrivateHosts: true,
    logLevel: 'silent',
  });
  let now = 0;
  server.ctx.outboundSyncs!.clock = {
    now: () => now,
    sleep: async (ms) => {
      waits.push(ms);
      now += ms;
    },
  };
}, 120_000);

beforeEach(async () => {
  waits = [];
  fake = await startFakeSmartsheet(token);
  server.ctx.outboundSyncs!.addresses.smartsheet = fake.url;
});

afterEach(async () => fake?.close());

afterAll(async () => {
  await server?.close();
  await kit?.stop();
});

function sheet() {
  expect(fake.sheets.size).toBe(1);
  return [...fake.sheets.values()][0]!;
}

function rowFor(recordId: string) {
  return sheet().rows.find((row) => row.cells.some((cell) => cell.value === recordId));
}

describe('Smartsheet sync out', () => {
  it('writes 500 rows at a time, retries a 429, and persists the successful rows of a partial batch', async () => {
    const src = await source(server);
    const records: string[] = [];
    for (let start = 0; start < 502; start += 100) {
      records.push(
        ...(await createRecords(
          server,
          src.databaseId,
          src.tableId,
          Array.from({ length: Math.min(100, 502 - start) }, (_, index) => ({
            [src.name]: `Project ${start + index}`,
            [src.amount]: start + index,
            ...(start + index === 2 ? { [src.date]: '2026-12-01' } : {}),
          })),
        )),
      );
    }
    fake.faults.rejectedDate = '2026-12-01';
    fake.faults.rateLimitAt = 2;
    const sync = syncSheet(server, src);
    const id = await sync.create(destination, token);
    expect(
      fake.requests
        .filter(({ method, path }) => method === 'POST' && path.endsWith('/rows'))
        .map(({ count }) => count),
    ).toEqual([500, 2, 2]);
    expect(waits).toContain(2000);
    expect((await sync.read(id)).status).toMatchObject({
      state: 'idle',
      error: { messageKey: 'syncOut.smartsheet.valueUnknown' },
      stats: { created: 501, failed: 1 },
    });
    const firstId = rowFor(records[0]!)!.id;
    expect(rowFor(records[2]!)).toBeUndefined();

    fake.faults.rejectedDate = '';
    expect((await sync.rerun(id)).status.stats).toMatchObject({ created: 1, unchanged: 501, failed: 0 });
    expect(new Set(sheet().rows.map((row) => row.id)).size).toBe(502);

    // A rename keeps the existing mapping.  A deleted column is recreated and backfilled.
    const amount = sheet().columns.find((column) => column.title === 'Amount')!;
    const due = sheet().columns.find((column) => column.title === 'Due')!;
    amount.title = 'Budget';
    sheet().columns = sheet().columns.filter((column) => column.id !== due.id);
    sheet().version++;
    await updateRecord(server, src.databaseId, src.tableId, records[0]!, { [src.amount]: 999 });
    await apply(server, src.databaseId, [
      { kind: 'record.trash', tableId: src.tableId, recordIds: [records[1]!] },
    ]);
    const after = await sync.rerun(id);
    expect(after.columns.find((column) => column.fieldId === src.amount)).toMatchObject({
      columnId: String(amount.id),
      columnName: 'Budget',
    });
    expect(after.columns.find((column) => column.fieldId === src.date)?.columnId).not.toBe(String(due.id));
    expect(after.status).toMatchObject({
      stats: { updated: 501, removed: 0, created: 0, failed: 1 },
      error: { messageKey: 'syncOut.smartsheet.manualRemoval', params: { count: 1 } },
    });
    expect(rowFor(records[0]!)).toMatchObject({
      id: firstId,
      cells: expect.arrayContaining([{ columnId: amount.id, value: 999 }]),
    });
    expect(rowFor(records[1]!)).toBeDefined();
    expect(sheet().rows).toHaveLength(502);
    expect(fake.requests.some(({ method }) => method === 'DELETE')).toBe(false);
  });

  it('recovers rows from an unconfirmed insert even when a source record was deleted before retrying', async () => {
    const src = await source(server);
    const records = await createRecords(server, src.databaseId, src.tableId, [
      { [src.name]: 'Keep' },
      { [src.name]: 'Remove' },
    ]);
    fake.faults.droppedAdd = true;
    const { pool, schemas } = dataStore(server.ctx);
    const tracked = tables(schemas).rows;
    const pendingMarkers: string[] = [];
    const storedMarkers: Array<string | null> = [];
    fake.faults.beforeAdd = async (rows) => {
      const markerColumn = sheet().columns.find((column) => column.title === 'Riosoma insert marker')!;
      pendingMarkers.push(
        ...rows.map((row) => String(row.cells.find((cell) => cell.columnId === markerColumn.id)?.value)),
      );
      const pending = await query<{ insert_marker: string }>(
        pool,
        sql`SELECT insert_marker FROM ${tracked} WHERE record_id = ANY(${records}::text[]) AND external_id IS NULL`,
      );
      storedMarkers.push(...pending.rows.map((row) => row.insert_marker));
    };
    const sync = syncSheet(server, src);
    const id = await sync.create(destination, token);
    expect((await sync.read(id)).status).toMatchObject({
      state: 'failed',
      error: { messageKey: 'syncOut.destination.unconfirmed' },
      stats: { failed: 2 },
    });
    expect(new Set(pendingMarkers).size).toBe(2);
    expect(new Set(storedMarkers)).toEqual(new Set(pendingMarkers));
    const firstId = rowFor(records[0]!)!.id;
    const secondId = rowFor(records[1]!)!.id;
    await apply(server, src.databaseId, [
      { kind: 'record.trash', tableId: src.tableId, recordIds: [records[1]!] },
    ]);
    expect((await sync.rerun(id)).status).toMatchObject({
      stats: { created: 0, updated: 1, removed: 0, failed: 1 },
      error: { messageKey: 'syncOut.smartsheet.manualRemoval' },
    });
    expect(sheet().rows.map((row) => row.id)).toEqual([firstId, secondId]);
    expect(fake.requests.some(({ method }) => method === 'DELETE')).toBe(false);
    sheet().rows = sheet().rows.filter((row) => row.id !== secondId);

    // Replacing even the key column keeps ownership of the existing rows by ID.
    sheet().columns = sheet().columns.filter((column) => column.title !== 'Riosoma record ID');
    sheet().version++;
    expect((await sync.rerun(id)).status.stats).toMatchObject({ created: 0, updated: 1 });
    expect(sheet().rows.map((row) => row.id)).toEqual([firstId]);
  });

  it('leaves a parent in place when deleting it would also remove a row created in Smartsheet', async () => {
    const src = await source(server);
    const [record] = await createRecords(server, src.databaseId, src.tableId, [{ [src.name]: 'Parent' }]);
    const sync = syncSheet(server, src);
    const id = await sync.create(destination, token);
    const parent = rowFor(record!)!.id;
    sheet().rows.push({ id: 9999, parentId: parent, cells: [] });
    sheet().version++;
    await apply(server, src.databaseId, [
      { kind: 'record.trash', tableId: src.tableId, recordIds: [record!] },
    ]);

    expect((await sync.rerun(id)).status).toMatchObject({
      error: { messageKey: 'syncOut.smartsheet.childRows' },
      stats: { removed: 0, failed: 1 },
    });
    expect(sheet().rows).toHaveLength(2);
    expect(fake.requests.some(({ method }) => method === 'DELETE')).toBe(false);

    delete sheet().rows[1]!.parentId;
    sheet().version++;
    expect((await sync.rerun(id)).status).toMatchObject({
      stats: { removed: 0, failed: 1 },
      error: { messageKey: 'syncOut.smartsheet.manualRemoval' },
    });
    expect(sheet().rows.map((row) => row.id)).toEqual([parent, 9999]);
    sheet().rows = sheet().rows.filter((row) => row.id !== parent);
    sheet().version++;
    expect((await sync.rerun(id)).status).toMatchObject({ error: null, stats: { removed: 0, failed: 0 } });
    expect(sheet().rows.map((row) => row.id)).toEqual([9999]);
    expect(fake.requests.some(({ method }) => method === 'DELETE')).toBe(false);
  });

  it('preserves a copy made in Smartsheet when removal is off', async () => {
    const src = await source(server);
    const [record] = await createRecords(server, src.databaseId, src.tableId, [{ [src.name]: 'Synced' }]);
    const sync = syncSheet(server, src);
    const id = await sync.create(destination, token);
    const settings = await server.app.inject({
      method: 'POST',
      url: `/api/databases/${src.databaseId}/sync-out/commands`,
      headers: server.owner.headers,
      payload: {
        id: newId('command'),
        action: { kind: 'update', syncId: id, input: { removeMissing: false } },
      },
    });
    expect(settings.statusCode, settings.body).toBe(200);
    const original = rowFor(record!)!;
    sheet().rows.push({ id: 9999, cells: structuredClone(original.cells) });
    sheet().version++;

    await sync.rerun(id);

    expect(sheet().rows.map((row) => row.id)).toEqual([original.id, 9999]);
    expect(fake.requests.some(({ method }) => method === 'DELETE')).toBe(false);
    expect((await sync.read(id)).status.error?.messageKey).toBe('syncOut.smartsheet.rowOwnership');
  });

  it('plans new rows and columns together before writing to a full sheet', async () => {
    const src = await source(server);
    const [old] = await createRecords(server, src.databaseId, src.tableId, [{ [src.name]: 'Old' }]);
    const sync = syncSheet(server, src);
    const id = await sync.create(destination, token);
    const obsolete = rowFor(old!)!;
    sheet().rows.push(...Array.from({ length: 19_999 }, (_, index) => ({ id: 20_000 + index, cells: [] })));
    sheet().columns = sheet().columns.filter((column) => column.title !== 'Due');
    sheet().version++;
    await apply(server, src.databaseId, [{ kind: 'record.trash', tableId: src.tableId, recordIds: [old!] }]);
    const [replacement] = await createRecords(server, src.databaseId, src.tableId, [{ [src.name]: 'New' }]);
    fake.requests.length = 0;

    const blocked = await sync.rerun(id);

    expect(fake.requests.filter(({ method }) => method !== 'GET')).toEqual([]);
    expect(blocked.status.error).toMatchObject({ messageKey: 'syncOut.smartsheet.fullManual' });
    expect(sheet().rows).toHaveLength(20_000);
    expect(rowFor(old!)).toBe(obsolete);

    sheet().rows = sheet().rows.filter((row) => row.id !== obsolete.id);
    sheet().version++;
    const run = await sync.rerun(id);
    expect(run.status.stats).toMatchObject({ created: 1, failed: 0 });
    expect(sheet().rows).toHaveLength(20_000);
    expect(rowFor(replacement!)).toBeDefined();
    expect(sheet().columns.some((column) => column.title === 'Due')).toBe(true);
  });

  it.each(['missing', 'copied'])('stops when a pending insert marker is %s', async (problem) => {
    const src = await source(server);
    const [record] = await createRecords(server, src.databaseId, src.tableId, [{ [src.name]: 'Pending' }]);
    fake.faults.droppedAdd = true;
    const sync = syncSheet(server, src);
    const id = await sync.create(destination, token);
    const original = rowFor(record!)!;
    const markerColumn = sheet().columns.find((column) => column.title === 'Riosoma insert marker')!;
    if (problem === 'missing')
      original.cells = original.cells.filter((cell) => cell.columnId !== markerColumn.id);
    else {
      const marker = original.cells.find((cell) => cell.columnId === markerColumn.id)!;
      sheet().rows.push({ id: 9999, cells: [structuredClone(marker)] });
    }
    sheet().version++;
    fake.requests.length = 0;

    expect((await sync.rerun(id)).status.error?.messageKey).toBe('syncOut.smartsheet.rowOwnership');
    expect(fake.requests.filter(({ method }) => method !== 'GET')).toEqual([]);
  });

  it('does not adopt a manually keyed row for a record without an insert attempt', async () => {
    const src = await source(server);
    const sync = syncSheet(server, src);
    const id = await sync.create(destination, token);
    const [record] = await createRecords(server, src.databaseId, src.tableId, [{ [src.name]: 'New' }]);
    const key = sheet().columns.find((column) => column.title === 'Riosoma record ID')!;
    sheet().rows.push({ id: 9999, cells: [{ columnId: key.id, value: record }] });
    sheet().version++;
    fake.requests.length = 0;

    expect((await sync.rerun(id)).status.error?.messageKey).toBe('syncOut.smartsheet.rowOwnership');
    expect(fake.requests.filter(({ method }) => method !== 'GET')).toEqual([]);
  });

  it('does not treat a legacy row as marked or ignore its existing row ID', async () => {
    const src = await source(server);
    const [record] = await createRecords(server, src.databaseId, src.tableId, [{ [src.name]: 'Legacy' }]);
    const sync = syncSheet(server, src);
    const id = await sync.create(destination, token);
    const original = rowFor(record!)!;
    const { pool, schemas } = dataStore(server.ctx);
    await query(pool, sql`UPDATE ${tables(schemas).rows} SET insert_marker = NULL WHERE sync_id = ${id}`);
    sheet().columns = sheet().columns.filter((column) => column.title !== 'Riosoma insert marker');
    sheet().version++;
    await updateRecord(server, src.databaseId, src.tableId, record!, { [src.name]: 'Legacy update' });
    expect((await sync.rerun(id)).status.stats).toMatchObject({ updated: 1, created: 0 });
    expect(rowFor(record!)!.id).toBe(original.id);

    await apply(server, src.databaseId, [
      { kind: 'record.trash', tableId: src.tableId, recordIds: [record!] },
    ]);
    expect((await sync.rerun(id)).status.error?.messageKey).toBe('syncOut.smartsheet.unprovenRemoval');
    expect(sheet().rows.map((row) => row.id)).toEqual([original.id]);
    expect(fake.requests.some(({ method }) => method === 'DELETE')).toBe(false);
  });

  it('counts both planned columns and manual rows toward the sheet cell limit', async () => {
    const src = await source(server);
    const sync = syncSheet(server, src);
    const id = await sync.create(destination, token);
    sheet().columns = sheet().columns.filter((column) => column.title !== 'Due');
    sheet().columns.push(
      ...Array.from({ length: 249 - sheet().columns.length }, (_, index) => ({
        id: 2000 + index,
        index: sheet().columns.length + index,
        title: `Manual ${index}`,
        type: 'TEXT_NUMBER',
      })),
    );
    sheet().rows.push(...Array.from({ length: 2000 }, (_, index) => ({ id: 3000 + index, cells: [] })));
    sheet().version++;
    await createRecords(server, src.databaseId, src.tableId, [{ [src.name]: 'New' }]);
    fake.requests.length = 0;

    expect((await sync.rerun(id)).status.error?.messageKey).toBe('syncOut.smartsheet.full');
    expect(fake.requests.filter(({ method }) => method !== 'GET')).toEqual([]);
  });

  it('reports exact decimal fallback only for numbers actually sent', async () => {
    const src = await source(server);
    const [large, inRange] = await createRecords(server, src.databaseId, src.tableId, [
      { [src.name]: 'Large', [src.amount]: 10 ** 20 },
      { [src.name]: 'In range', [src.amount]: -(2 ** 53) },
    ]);
    const sync = syncSheet(server, src);
    const id = await sync.create(destination, token);
    expect((await sync.read(id)).status.stats).toMatchObject({ created: 2, failed: 0 });
    const column = sheet().columns.find((item) => item.title === 'Amount')!;
    expect(rowFor(large!)?.cells.find((cell) => cell.columnId === column.id)?.value).toBe(
      '100000000000000000000',
    );
    expect(rowFor(inRange!)?.cells.find((cell) => cell.columnId === column.id)?.value).toBe(-(2 ** 53));

    expect((await sync.rerun(id)).status.stats).toMatchObject({ unchanged: 2, failed: 0 });
    const response = await server.app.inject({
      method: 'GET',
      url: `/api/sync-out/${id}/runs`,
      headers: server.owner.headers,
    });
    expect(response.statusCode, response.body).toBe(200);
    const [rerun, firstRun] = response.json<SyncOutRuns>().runs;
    expect(rerun?.notes).toEqual([]);
    expect(firstRun?.notes).toContainEqual({
      messageKey: 'syncOut.smartsheet.numberText',
      params: { count: 1 },
    });
  });

  it('recovers a renamed sheet only in its intended container', async () => {
    const src = await source(server);
    await createRecords(server, src.databaseId, src.tableId, [{ [src.name]: 'New' }]);
    fake.faults.droppedSheet = true;
    const sync = syncSheet(server, src);
    const id = await sync.create(destination, token);
    expect((await sync.read(id)).status.error?.messageKey).toBe('syncOut.destination.unconfirmed');
    const orphan = sheet();
    orphan.name = 'Renamed';
    orphan.container = '/workspaces/90';
    fake.requests.length = 0;

    expect((await sync.rerun(id)).status.error?.messageKey).toBe('syncOut.smartsheet.sheetOwnership');
    expect(fake.requests.filter(({ method }) => method !== 'GET')).toEqual([]);
    orphan.container = '/folders/91';
    const recovered = await sync.rerun(id);
    expect(recovered.status.error, JSON.stringify(fake.requests)).toBeNull();
    expect(recovered.destination.table).toMatchObject({ id: String(orphan.id), name: 'Renamed' });
    expect(recovered.status.stats).toMatchObject({ created: 1 });
    expect(fake.requests.some(({ method, path }) => method === 'POST' && path === '/folders/91/sheets')).toBe(
      false,
    );
  });

  it('refuses creation in a readable workspace without create access', async () => {
    const src = await source(server);
    const sync = syncSheet(server, src);
    fake.faults.workspaceAccess = 'VIEWER';
    const id = await sync.create(destination, token);
    expect((await sync.read(id)).status.error?.messageKey).toBe('syncOut.smartsheet.containerPermission');
    expect(fake.requests.filter(({ method }) => method !== 'GET')).toEqual([]);
  });

  it('creates an empty sheet and reports when the token can only read it', async () => {
    const src = await source(server);
    const sync = syncSheet(server, src);
    const id = await sync.create(destination, token);
    expect((await sync.read(id)).status).toMatchObject({ state: 'idle', stats: { created: 0 } });
    expect(sheet().rows).toEqual([]);
    sheet().accessLevel = 'VIEWER';

    const lookup = await server.app.inject({
      method: 'POST',
      url: `/api/views/${src.viewId}/sync-out/places`,
      headers: server.owner.headers,
      payload: { kind: 'smartsheet', region: 'eu', credential: { token } },
    });
    expect(lookup.statusCode, lookup.body).toBe(200);
    expect(lookup.json()).toMatchObject({
      containers: [
        { kind: 'workspace', id: '90', canCreate: true },
        { kind: 'folder', id: '91', group: 'Projects workspace', canCreate: true },
      ],
      places: [
        { name: 'Projects', group: 'Projects workspace / Release folder', canWrite: false, canCreate: false },
      ],
    });
    await createRecords(server, src.databaseId, src.tableId, [{ [src.name]: 'New' }]);
    expect((await sync.rerun(id)).status).toMatchObject({
      state: 'failed',
      error: { messageKey: 'syncOut.smartsheet.permission' },
    });
    expect(fake.requests.some(({ path }) => path.endsWith('/rows'))).toBe(false);
  });

  it('does not report success when Smartsheet loses a row before its update', async () => {
    const src = await source(server);
    const [recordId, otherId] = await createRecords(server, src.databaseId, src.tableId, [
      { [src.name]: 'Original' },
      { [src.name]: 'Other original' },
    ]);
    const sync = syncSheet(server, src);
    const id = await sync.create(destination, token);
    const sheet = [...fake.sheets.values()][0]!;
    expect(sheet.rows).toHaveLength(2);
    await updateRecord(server, src.databaseId, src.tableId, recordId!, { [src.name]: 'Changed' });
    await updateRecord(server, src.databaseId, src.tableId, otherId!, { [src.name]: 'Other changed' });

    // A sheet editor deletes one target row between the worker's sheet read and its PUT, so the
    // update answers error 1034 for that row while the other row is still written.
    const worker = server.ctx.outboundSyncs!;
    let deletedDuringUpdate = false;
    const originalContext = worker.context.bind(worker);
    const spy = vi.spyOn(worker, 'context').mockImplementation((...args) => {
      const context = originalContext(...args);
      return {
        ...context,
        http: {
          async send<T>(request: OutboundRequest<T>) {
            if (!deletedDuringUpdate && request.method === 'PUT' && request.path.endsWith('/rows')) {
              sheet.rows = sheet.rows.filter((row) => !row.cells.some((cell) => cell.value === recordId));
              sheet.version++;
              deletedDuringUpdate = true;
            }
            return context.http.send(request);
          },
        },
      };
    });
    try {
      const { status } = await sync.rerun(id);
      expect(deletedDuringUpdate).toBe(true);
      expect(sheet.rows.some((row) => row.cells.some((cell) => cell.value === 'Other changed'))).toBe(true);
      expect(status.stats?.failed ?? 0).toBeGreaterThanOrEqual(1);
      expect(status.error?.messageKey).toBe('syncOut.smartsheet.rowGone');
    } finally {
      spy.mockRestore();
    }
  });

  it('retires a never-sent pending insert and still updates the confirmed rows', async () => {
    const src = await source(server);
    const [kept] = await createRecords(server, src.databaseId, src.tableId, [
      { [src.name]: 'Kept' },
      { [src.name]: 'Other' },
    ]);
    const sync = syncSheet(server, src);
    const id = await sync.create(destination, token);
    expect(sheet().rows).toHaveLength(2);

    // A crashed run committed this insert marker and stopped before the row POST, so no row
    // carries it; the record then left the view.  It must not block the confirmed rows' updates.
    const [pending] = await createRecords(server, src.databaseId, src.tableId, [{ [src.name]: 'Pending' }]);
    const { pool, schemas } = dataStore(server.ctx);
    const rows = tables(schemas).rows;
    await query(
      pool,
      sql`INSERT INTO ${rows} (sync_id, record_id, external_id, sent_hash, seen_run, insert_marker)
      VALUES (${id}, ${pending}, NULL, NULL, NULL, 'never-sent-marker')`,
    );
    await apply(server, src.databaseId, [
      { kind: 'record.trash', tableId: src.tableId, recordIds: [pending!] },
    ]);
    await updateRecord(server, src.databaseId, src.tableId, kept!, { [src.name]: 'Kept changed' });
    fake.requests.length = 0;

    const run = await sync.rerun(id);

    expect(run.status.error).toBeNull();
    expect(run.status.stats).toMatchObject({ updated: 1, failed: 0 });
    expect(rowFor(kept!)!.cells.some((cell) => cell.value === 'Kept changed')).toBe(true);
    expect(fake.requests.some(({ method }) => method === 'PUT')).toBe(true);
    const left = await query(
      pool,
      sql`SELECT 1 FROM ${rows} WHERE sync_id = ${id} AND record_id = ${pending}`,
    );
    expect(left.rows).toHaveLength(0);
  });

  it('recreates a never-sent pending insert whose record is still in the view', async () => {
    const src = await source(server);
    const sync = syncSheet(server, src);
    const id = await sync.create(destination, token);
    const [record] = await createRecords(server, src.databaseId, src.tableId, [{ [src.name]: 'Pending' }]);
    const { pool, schemas } = dataStore(server.ctx);
    const rows = tables(schemas).rows;
    await query(
      pool,
      sql`INSERT INTO ${rows} (sync_id, record_id, external_id, sent_hash, seen_run, insert_marker)
      VALUES (${id}, ${record}, NULL, NULL, NULL, 'never-sent-marker')`,
    );
    fake.requests.length = 0;

    const run = await sync.rerun(id);

    expect(run.status.error).toBeNull();
    expect(run.status.stats).toMatchObject({ created: 1, failed: 0 });
    expect(rowFor(record!)).toBeDefined();
    const stored = await query<{ external_id: string | null }>(
      pool,
      sql`SELECT external_id FROM ${rows} WHERE sync_id = ${id} AND record_id = ${record}`,
    );
    expect(stored.rows[0]?.external_id).toBeTruthy();
  });

  it('lists a folder’s subfolders and sheets on demand, reading only that folder', async () => {
    fake.folders.set(92, { id: 92, name: 'Q1 releases', parent: '/folders/91' });
    fake.sheets.set(5000, {
      id: 5000,
      name: 'Existing plan',
      container: '/folders/91',
      accessLevel: 'OWNER',
      columns: [],
      rows: [],
      version: 1,
    });
    const src = await source(server);
    const answer = await server.app.inject({
      method: 'POST',
      url: `/api/views/${src.viewId}/sync-out/places`,
      headers: server.owner.headers,
      payload: {
        kind: 'smartsheet',
        region: 'eu',
        credential: { token },
        container: { kind: 'folder', id: '91' },
      },
    });
    expect(answer.statusCode, answer.body).toBe(200);
    expect(answer.json()).toMatchObject({
      level: 'table',
      containers: [
        {
          kind: 'folder',
          id: '92',
          name: 'Q1 releases',
          group: 'Release folder',
          canWrite: true,
          canCreate: true,
        },
      ],
      places: [{ id: '5000', name: 'Existing plan', group: 'Release folder', canWrite: true }],
    });
    expect(fake.requests.map(({ path }) => path)).toEqual(['/folders/91', '/folders/91/children']);
  });

  it('creates a new sync’s sheet in a folder three levels deep', async () => {
    fake.folders.set(92, { id: 92, name: 'Q1 releases', parent: '/folders/91' });
    fake.folders.set(93, { id: 93, name: 'Launch week', parent: '/folders/92' });
    const src = await source(server);
    await createRecords(server, src.databaseId, src.tableId, [
      { [src.name]: 'Deep' },
      { [src.name]: 'Deeper' },
    ]);
    const sync = syncSheet(server, src);
    const id = await sync.create({ ...destination, container: { kind: 'folder', id: '93' } }, token);

    const read = await sync.read(id);
    expect(read.status).toMatchObject({ state: 'idle', stats: { created: 2 } });
    const where = read.destination;
    expect(where.kind === 'smartsheet' && where.container).toEqual({ kind: 'folder', id: '93' });
    expect(fake.requests.some(({ method, path }) => method === 'POST' && path === '/folders/93/sheets')).toBe(
      true,
    );
    expect(sheet().container).toBe('/folders/93');
    expect(sheet().rows).toHaveLength(2);
  });

  it.each([
    { kind: 'folder', id: '../sheets/1' },
    { kind: 'folder', id: '0' },
    { kind: 'folder', id: 'not-a-number' },
    { kind: 'folder', id: '99999999999999999999' },
    { kind: 'sheet', id: '91' },
    { kind: 'folder', id: '91', path: '/sheets/1' },
  ])('refuses a places lookup whose container is not a workspace or folder ID: %j', async (container) => {
    const src = await source(server);
    const answer = await server.app.inject({
      method: 'POST',
      url: `/api/views/${src.viewId}/sync-out/places`,
      headers: server.owner.headers,
      payload: { kind: 'smartsheet', region: 'eu', credential: { token }, container },
    });
    expect(answer.statusCode).toBe(422);
    expect(fake.requests).toEqual([]);
  });

  it('refuses a drill-down into a folder the token cannot see', async () => {
    const src = await source(server);
    const answer = await server.app.inject({
      method: 'POST',
      url: `/api/views/${src.viewId}/sync-out/places`,
      headers: server.owner.headers,
      payload: {
        kind: 'smartsheet',
        region: 'eu',
        credential: { token },
        container: { kind: 'folder', id: '999' },
      },
    });
    expect(answer.statusCode).toBe(422);
    expect(answer.json<{ error: { messageKey: string } }>().error.messageKey).toBe('syncOut.smartsheet.gone');
    expect(fake.requests.filter(({ method }) => method !== 'GET')).toEqual([]);
  });
});
