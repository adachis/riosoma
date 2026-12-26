import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { OrganizationArchiveJob } from '@riosoma/contracts';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import { failStatements } from '../../test/failing-statements.js';
import type { ServerFixture } from '../../test/fixture.js';
import { call, exportArchive, target, upload } from './organization-archives.test-support.js';

let kit: TestPostgres;
let server: ServerFixture;
let bytes: Buffer;
let restore: (() => void) | undefined;

beforeAll(async () => {
  kit = await startTestPostgres();
  ({ server } = await target(kit, 'org_busy'));
  ({ bytes } = await exportArchive(server, {}));
}, 60_000);
afterEach(() => {
  restore?.();
  restore = undefined;
  vi.restoreAllMocks();
});
afterAll(async () => {
  await server?.close();
  await kit?.stop();
});

const locked = () => Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
const writes = (text: string) =>
  text.includes('INSERT INTO') && text.includes('"organization_archive_chunks"');
const reads = (text: string) => text.includes('SELECT') && text.includes('"organization_archive_chunks"');
const read = (id: string) => call<OrganizationArchiveJob>(server, 'GET', `/api/organization-archives/${id}`);
const startExport = () =>
  call<OrganizationArchiveJob>(server, 'POST', '/api/organization-archives/export', {});
const settled = (id: string) => server.ctx.organizationArchives!.settled(id);

it('says to try again when the database gets busy during an export', async () => {
  restore = failStatements(server.pool, (text) => (writes(text) ? locked() : undefined));
  const job = await startExport();
  await settled(job.id);
  expect(await read(job.id)).toMatchObject({
    state: 'failed',
    error: { messageKey: 'errors.unavailable' },
  });
});

it('says to try again when the database gets busy during an upload', async () => {
  restore = failStatements(server.pool, (text) => (writes(text) ? locked() : undefined));
  const response = await upload(server, bytes);
  expect(response.statusCode, response.body).toBe(503);
  expect(response.json()).toMatchObject({ error: { messageKey: 'errors.unavailable' } });
});

it('never calls an archive damaged because the database was too busy to read it', async () => {
  const uploaded = await upload(server, bytes);
  expect(uploaded.statusCode, uploaded.body).toBe(200);
  const { id } = uploaded.json<OrganizationArchiveJob>();
  restore = failStatements(server.pool, (text) => (reads(text) ? locked() : undefined));
  await call(server, 'POST', `/api/organization-archives/${id}/confirm`, {});
  await settled(id);
  expect(await read(id)).toMatchObject({ state: 'failed', error: { messageKey: 'errors.unavailable' } });
});

it('logs a bug that stopped an export', async () => {
  const logged = vi.spyOn(server.app.log, 'error');
  restore = failStatements(server.pool, (text) =>
    writes(text) ? new TypeError('Cannot read properties of undefined') : undefined,
  );
  const job = await startExport();
  await settled(job.id);
  expect(await read(job.id)).toMatchObject({
    state: 'failed',
    error: { messageKey: 'organizationArchive.failed' },
  });
  expect(logged).toHaveBeenCalledWith(
    expect.objectContaining({ archiveId: job.id, errorName: 'TypeError' }),
    'organization archive work failed',
  );
});

it('keeps the server running when the database goes away partway', async () => {
  const logged = vi.spyOn(server.app.log, 'error');
  let gone = false;
  restore = failStatements(server.pool, (text) => {
    if (writes(text)) gone = true;
    return gone && !text.startsWith('SELECT')
      ? Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
      : undefined;
  });
  const job = await startExport();
  // A rejection here is one nobody handles, which stops Node.
  await expect(settled(job.id)).resolves.toBeUndefined();
  expect(logged).toHaveBeenCalledWith(
    expect.objectContaining({ archiveId: job.id, errorCode: 'ECONNREFUSED' }),
    'organization archive work could not be ended',
  );
  const uploaded = await upload(server, bytes);
  expect(uploaded.statusCode, uploaded.body).toBeGreaterThanOrEqual(500);
  restore();
  restore = undefined;
  await server.ctx.organizationArchives!.sweep(new Date(Date.now() + 180_000));
  expect(await read(job.id)).toMatchObject({
    state: 'failed',
    error: { messageKey: 'organizationArchive.interrupted' },
  });
});
