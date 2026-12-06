import { randomUUID } from 'node:crypto';
import { SMARTSHEET_REGIONS, SmartsheetRegion } from '@riosoma/contracts';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apply, createRecords, updateRecord } from '../../automations/automations.test-helpers.js';
import { startServer, type ServerFixture } from '../../test/fixture.js';
import { source, syncSheet } from './smartsheet.test-helpers.js';

const token = process.env.RIOSOMA_TEST_SMARTSHEET_TOKEN;
const workspaceId = process.env.RIOSOMA_TEST_SMARTSHEET_WORKSPACE_ID;

describe.skipIf(!token || !workspaceId)('Smartsheet live sync out', () => {
  const name = `rio_test_${randomUUID().slice(0, 12)}`;
  let kit: TestPostgres;
  let server: ServerFixture;
  let region: SmartsheetRegion;
  let sheetId: string | null = null;

  async function smart<T>(path: string, method = 'GET'): Promise<T> {
    const answer = await fetch(`${SMARTSHEET_REGIONS[region]}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
    });
    if (!answer.ok) throw new Error(`Smartsheet ${method} ${path} returned ${answer.status}`);
    return (await answer.json()) as T;
  }

  beforeAll(async () => {
    region = SmartsheetRegion.parse(process.env.RIOSOMA_TEST_SMARTSHEET_REGION ?? 'us');
    kit = await startTestPostgres();
    server = await startServer(kit, 'smartsheetoutlive', { outboundSyncPollMs: 0, logLevel: 'silent' });
  }, 120_000);

  afterAll(async () => {
    try {
      if (sheetId) await smart(`/sheets/${sheetId}`, 'DELETE');
    } finally {
      await server?.close();
      await kit?.stop();
    }
  }, 120_000);

  it('creates a sheet, updates by ID, and reports obsolete rows without deleting them', async () => {
    const src = await source(server);
    const [first, second] = await createRecords(server, src.databaseId, src.tableId, [
      { [src.name]: 'Alpha', [src.amount]: 100, [src.date]: '2026-12-01' },
      { [src.name]: 'Beta', [src.amount]: 10 ** 20 },
    ]);
    const sync = syncSheet(server, src);
    const id = await sync.create(
      {
        kind: 'smartsheet',
        region,
        container: { kind: 'workspace', id: workspaceId! },
        table: { mode: 'new', name },
      },
      token!,
    );
    const created = await sync.read(id);
    sheetId = created.destination.table.id;
    expect(sheetId).toBeTruthy();
    expect(created.status).toMatchObject({ state: 'idle', stats: { created: 2, failed: 0 } });
    const read = () =>
      smart<{ rows: Array<{ id: number; cells: Array<{ value?: unknown }> }> }>(`/sheets/${sheetId}`);
    const initial = await read();
    const firstRow = initial.rows.find((row) => row.cells.some((cell) => cell.value === first));
    expect(initial.rows).toHaveLength(2);
    expect(firstRow).toBeDefined();
    const secondRow = initial.rows.find((row) => row.cells.some((cell) => cell.value === second));
    expect(secondRow?.cells).toEqual(
      expect.arrayContaining([expect.objectContaining({ value: '100000000000000000000' })]),
    );

    await updateRecord(server, src.databaseId, src.tableId, first!, { [src.amount]: 999 });
    await apply(server, src.databaseId, [
      { kind: 'record.trash', tableId: src.tableId, recordIds: [second!] },
    ]);
    expect((await sync.rerun(id)).status).toMatchObject({
      stats: { created: 0, updated: 1, removed: 0 },
      error: { messageKey: 'syncOut.smartsheet.manualRemoval' },
    });
    expect((await sync.rerun(id)).status.stats).toMatchObject({ created: 0, updated: 0, unchanged: 1 });
    const final = await read();
    expect(final.rows).toHaveLength(2);
    expect(final.rows.find((row) => row.id === secondRow?.id)).toEqual(secondRow);
    expect(final.rows.find((row) => row.id === firstRow!.id)).toMatchObject({
      id: firstRow!.id,
      cells: expect.arrayContaining([expect.objectContaining({ value: 999 })]),
    });
  }, 180_000);
});
