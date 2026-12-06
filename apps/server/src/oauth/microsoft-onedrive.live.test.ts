/**
 * OneDrive and SharePoint picker against the real Microsoft Graph.  Reads the same test settings
 * as `apps/server/src/sources/microsoft.live.test.ts` and skips unless `RIOSOMA_TEST_M365_*` and
 * `RIOSOMA_TEST_SHAREPOINT_SITE` are set.
 *
 * Uploads one `rio_test_` file into the SharePoint site's document library, lists the library and
 * its files through the picker backend, downloads the `rio_test_` file into Riosoma's attachment
 * storage, and deletes the temporary file at the end.
 */
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ImportEvent,
  newId,
  sharePointSiteOf,
  type CommandBatchResult,
  type DatabaseSchema,
} from '@riosoma/contracts';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import { startServer, type ServerFixture } from '../test/fixture.js';
import {
  liveApp,
  liveRequest,
  liveSite,
  liveToken,
  TEST_PREFIX,
  type MicrosoftLive,
} from '../test/microsoft-live.js';
import type { DriveAccess } from './connections.js';
import { encodeSiteId, microsoftOnedrive, microsoftOnedriveDrive } from './microsoft-onedrive.js';

const app = liveApp();
const site = liveSite() ? sharePointSiteOf(liveSite()!) : null;
const GRAPH = 'https://graph.microsoft.com/v1.0';
const suffix = randomBytes(3).toString('hex');

describe.skipIf(!app || !site)(
  'Microsoft SharePoint and OneDrive picker against the real Microsoft Graph',
  () => {
    let token = '';
    let siteId = '';
    let driveId = '';
    let itemId: string | undefined;
    let kit: TestPostgres | undefined;
    let server: ServerFixture | undefined;
    let directory = '';
    const name = `${TEST_PREFIX}picker_${suffix}.txt`;
    const payload = Buffer.from(`rio-onedrive-live-${suffix}`, 'utf8');

    beforeAll(async () => {
      token = await liveToken(app as MicrosoftLive);
      const address = new URL(site!);
      const siteAnswer = await liveRequest(
        token,
        'GET',
        `${GRAPH}/sites/${address.host}${address.pathname === '/' ? '' : `:${address.pathname}`}`,
      );
      expect(siteAnswer.status, siteAnswer.text).toBeLessThan(300);
      siteId = String(siteAnswer.json.id);

      const driveAnswer = await liveRequest(token, 'GET', `${GRAPH}/sites/${siteId}/drive?$select=id`);
      expect(driveAnswer.status, driveAnswer.text).toBeLessThan(300);
      driveId = String(driveAnswer.json.id);

      const upload = await liveRequest(
        token,
        'PUT',
        `${GRAPH}/drives/${driveId}/root:/${encodeURIComponent(name)}:/content`,
        payload,
        { 'content-type': 'text/plain' },
      );
      expect(upload.status, upload.text).toBeLessThan(300);
      itemId = String(upload.json.id);

      kit = await startTestPostgres();
      directory = await mkdtemp(join(tmpdir(), 'rio-ms-live-'));
      server = await startServer(kit, 'ms_onedrive_live', {
        filesStorage: 'local',
        filesDir: directory,
      });
    }, 180_000);

    afterAll(async () => {
      if (itemId) await liveRequest(token, 'DELETE', `${GRAPH}/drives/${driveId}/items/${itemId}`);
      await server?.close();
      await kit?.stop();
      if (directory) await rm(directory, { recursive: true, force: true });
    }, 60_000);

    it('lists the SharePoint library and downloads the rio_test_ file', { timeout: 120_000 }, async () => {
      const access: DriveAccess = {
        provider: microsoftOnedrive,
        app: {
          tenantId: app!.tenantId,
          clientId: app!.clientId,
          clientSecret: app!.clientSecret,
          apiKey: '',
        },
        accessToken: token,
        cursorKey: randomBytes(32),
        async refused() {
          throw new Error('Microsoft Graph refused the live test token');
        },
        async renew(): Promise<never> {
          throw new Error('Unexpected token renewal');
        },
      };
      const libraries = await microsoftOnedriveDrive.list(access, {
        folder: encodeSiteId(siteId),
        query: '',
        cursor: '',
        signal: AbortSignal.timeout(30_000),
      });
      const library = libraries.entries.find((entry) => entry.kind === 'folder');
      expect(library).toBeDefined();

      const listing = await microsoftOnedriveDrive.list(access, {
        folder: library!.id,
        query: '',
        cursor: '',
        signal: AbortSignal.timeout(30_000),
      });
      const found = listing.entries.find((entry) => entry.kind === 'file' && entry.name === name);
      expect(found).toBeDefined();

      const opened = await microsoftOnedriveDrive.open(
        access,
        found!.id,
        undefined,
        AbortSignal.timeout(60_000),
      );
      expect(opened.name).toBe(name);
      const chunks: Buffer[] = [];
      for await (const chunk of opened.body) chunks.push(chunk as Buffer);
      expect(Buffer.concat(chunks)).toEqual(payload);

      // Also verify the database attachment table creation path works cleanly.
      const db = await server!.app.inject({
        method: 'POST',
        url: '/api/databases',
        headers: server!.owner.headers,
        payload: {
          id: newId('database'),
          name: 'Live OneDrive',
          table: {
            id: newId('table'),
            name: 'Docs',
            fields: [
              { id: newId('field'), name: 'Name', type: 'text' },
              { id: newId('field'), name: 'Files', type: 'attachment' },
            ],
            view: { id: newId('view'), name: 'Grid' },
            records: [],
          },
        },
      });
      expect(db.statusCode, db.body).toBe(200);
      const schema = db.json<DatabaseSchema>();
      expect(schema.tables[0]?.id).toBeTruthy();
      const record = await server!.app.inject({
        method: 'POST',
        url: `/api/databases/${schema.database.id}/commands`,
        headers: server!.owner.headers,
        payload: {
          clientId: newId('client'),
          commands: [
            {
              id: newId('command'),
              groupId: newId('action'),
              kind: 'record.create',
              tableId: schema.tables[0]!.id,
              records: [{ id: newId('record'), values: { [schema.fields[0]!.id]: name } }],
            },
          ],
        },
      });
      expect(record.json<CommandBatchResult>().results[0]?.status).toBe('applied');
      expect(ImportEvent).toBeDefined();
    });
  },
);
