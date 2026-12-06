import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type RequestOptions,
  type ServerResponse,
} from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ImportEvent,
  newId,
  type AttachmentMeta,
  type CommandBatchResult,
  type ConnectionsView,
  type DriveListing,
} from '@riosoma/contracts';
import { ident, query, sql } from '@riosoma/db';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import * as outbound from '../automations/outbound.js';
import { startServer, type ServerFixture } from '../test/fixture.js';
import { saveConnection, type DriveAccess } from './connections.js';
import {
  createMicrosoftOnedriveDrive,
  encodeDriveId,
  encodeItemId,
  encodeSiteId,
} from './microsoft-onedrive.js';

const BASE = 'https://riosoma.example.test';
const realFetch = globalThis.fetch;
const PUBLIC_ADDRESS = '93.184.216.34';
const MICROSOFT_HOSTS = new Set([
  'login.microsoftonline.com',
  'graph.microsoft.com',
  'dl.sharepoint.test',
  'cdn.sharepoint.test',
  'private.sharepoint.test',
]);

interface MockItem {
  id: string;
  driveId: string;
  parentId: string;
  name: string;
  kind: 'file' | 'folder';
  content?: Buffer;
  thumbnail?: Buffer;
  includeDownloadUrl?: boolean;
  hideSize?: boolean;
}

interface MockSite {
  id: string;
  displayName: string;
  webUrl: string;
  lostAccess?: boolean;
  drives: Array<{ id: string; name: string }>;
}

interface MockState {
  accountType: 'work' | 'personal';
  grantedScope: string;
  displayName: string | null;
  email: string | null;
  emptyDrive: boolean;
  noPersonalDrive: boolean;
  myDriveId: string;
  myDriveWebUrl: string;
  sites: MockSite[];
  items: MockItem[];
  sharePointSearchItems?: MockItem[];
  pageSize: number;
  retry429Queue: Array<{ status: number; retryAfter?: string }>;
  badNextLink: boolean;
  nullChildren: boolean;
  malformedChildren: boolean;
  nullSites: boolean;
  nullSiteDrives: boolean;
  nullItemMeta: boolean;
  malformedItemMeta: boolean;
  downloadUrls: Map<string, string>;
  downloadRedirects: Map<string, string>;
  deletedDownloadIds: Set<string>;
  downloadAuthHeaders: Array<string | undefined>;
  requests: Array<{ method: string; path: string; host: string; auth: string | undefined }>;
}

let kit: TestPostgres;
let server: ServerFixture;
let directory: string;
let mockOrigin: string;
let mockServer: ReturnType<typeof createServer>;
let state: MockState;

const client = {
  clientId: '11111111-2222-4333-8444-555555555555',
  clientSecret: `ms-secret-${randomBytes(6).toString('hex')}`,
};

function defaultState(): MockState {
  return {
    accountType: 'work',
    grantedScope: 'offline_access User.Read Files.Read.All Sites.Read.All',
    displayName: 'Ada Lovelace',
    email: 'ada@contoso.test',
    emptyDrive: false,
    noPersonalDrive: false,
    myDriveId: 'b!my-drive',
    myDriveWebUrl: 'https://contoso-my.sharepoint.com/personal/ada_contoso_test/Documents',
    sites: [
      {
        id: 'contoso.sharepoint.com,1111,2222',
        displayName: 'Engineering',
        webUrl: 'https://contoso.sharepoint.com/sites/Engineering',
        drives: [{ id: 'b!eng-docs', name: 'Documents' }],
      },
      {
        id: 'contoso-my.sharepoint.com,3333,4444',
        displayName: 'Ada Personal Site',
        webUrl: 'https://contoso-my.sharepoint.com/personal/ada_contoso_test',
        drives: [{ id: 'b!my-drive', name: 'Documents' }],
      },
    ],
    items: [
      { id: 'f1', driveId: 'b!my-drive', parentId: 'root', name: 'Projects', kind: 'folder' },
      {
        id: 'file1',
        driveId: 'b!my-drive',
        parentId: 'root',
        name: 'Summary.txt',
        kind: 'file',
        content: Buffer.from('hello onedrive'),
        includeDownloadUrl: true,
      },
      {
        id: 'file2',
        driveId: 'b!my-drive',
        parentId: 'f1',
        name: 'Café_日本語_📄.txt',
        kind: 'file',
        content: Buffer.from('unicode payload'),
        includeDownloadUrl: true,
      },
      {
        id: 'spfile1',
        driveId: 'b!eng-docs',
        parentId: 'root',
        name: 'Architecture.pdf',
        kind: 'file',
        content: Buffer.from('%PDF-1.4\nsharepoint\n'),
        includeDownloadUrl: false,
      },
    ],
    pageSize: 200,
    retry429Queue: [],
    badNextLink: false,
    nullChildren: false,
    malformedChildren: false,
    nullSites: false,
    nullSiteDrives: false,
    nullItemMeta: false,
    malformedItemMeta: false,
    downloadUrls: new Map(),
    downloadRedirects: new Map(),
    deletedDownloadIds: new Set(),
    downloadAuthHeaders: [],
    requests: [],
  };
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

async function bodyOf(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function toGraphItem(item: MockItem) {
  return {
    id: item.id,
    name: item.name,
    ...(item.kind === 'file'
      ? {
          file: { mimeType: 'application/octet-stream' },
          ...(item.hideSize ? {} : { size: item.content?.length ?? 0 }),
        }
      : { folder: { childCount: 0 } }),
    lastModifiedDateTime: '2026-10-01T12:00:00Z',
    parentReference: { driveId: item.driveId },
  };
}

const codes = new Map<string, { challenge: string; redirectUri: string; scope: string }>();
const validTokens = new Set<string>();
const validRefresh = new Set<string>();

function paged<T>(url: URL, path: string, entries: T[]) {
  const skip = Number(url.searchParams.get('$skiptoken') ?? 0);
  const next = new URL(`https://graph.microsoft.com${path}${url.search}`);
  next.searchParams.set('$skiptoken', String(skip + state.pageSize));
  return {
    value: entries.slice(skip, skip + state.pageSize),
    ...(skip + state.pageSize < entries.length ? { '@odata.nextLink': next.href } : {}),
  };
}

beforeAll(async () => {
  state = defaultState();
  mockServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    const [, host, ...rest] = url.pathname.split('/');
    const path = `/${rest.join('/')}`;
    state.requests.push({
      method: req.method ?? 'GET',
      path,
      host: host ?? '',
      auth: req.headers.authorization,
    });

    if (host === '169.254.169.254' || host === 'private.sharepoint.test' || host === '127.0.0.1') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('unexpected request');
    }

    if (host === 'dl.sharepoint.test' || host === 'cdn.sharepoint.test') {
      state.downloadAuthHeaders.push(req.headers.authorization);
      const location = state.downloadRedirects.get(`${host}${path}`);
      if (location) {
        res.writeHead(302, { location });
        return res.end();
      }
      const [driveId, itemId] = rest;
      if (!driveId || !itemId || state.deletedDownloadIds.has(itemId))
        return json(res, 404, { error: { code: 'itemNotFound' } });
      if (state.retry429Queue.length) {
        const next = state.retry429Queue.shift()!;
        return json(
          res,
          next.status,
          { error: { code: 'activityLimitReached' } },
          next.retryAfter ? { 'retry-after': next.retryAfter } : {},
        );
      }
      const item = state.items.find(
        (candidate) =>
          candidate.driveId === decodeURIComponent(driveId) && candidate.id === decodeURIComponent(itemId),
      );
      if (!item || item.kind !== 'file') return json(res, 404, { error: { code: 'itemNotFound' } });
      if (item.thumbnail && url.searchParams.get('thumb') === '1') {
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        return res.end(item.thumbnail);
      }
      const bytes = item.content ?? Buffer.alloc(0);
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        ...(item.hideSize ? {} : { 'content-length': String(bytes.length) }),
      });
      // Stream in multiple chunks so large-file streaming is exercised.
      const half = Math.floor(bytes.length / 2);
      res.write(bytes.subarray(0, half));
      return res.end(bytes.subarray(half));
    }

    if (host === 'login.microsoftonline.com' && path.endsWith('/oauth2/v2.0/token')) {
      const form = new URLSearchParams(await bodyOf(req));
      if (form.get('client_id') !== client.clientId || form.get('client_secret') !== client.clientSecret)
        return json(res, 401, { error: 'invalid_client' });
      if (form.get('grant_type') === 'authorization_code') {
        const entry = codes.get(form.get('code') ?? '');
        codes.delete(form.get('code') ?? '');
        const verifier = form.get('code_verifier') ?? '';
        if (
          !entry ||
          entry.redirectUri !== form.get('redirect_uri') ||
          createHash('sha256').update(verifier).digest('base64url') !== entry.challenge
        )
          return json(res, 400, { error: 'invalid_grant' });
        const accessToken = `ms-acc-${randomUUID()}`;
        const refreshToken = `ms-ref-${randomUUID()}`;
        validTokens.add(accessToken);
        validRefresh.add(refreshToken);
        return json(res, 200, {
          token_type: 'Bearer',
          expires_in: 3600,
          access_token: accessToken,
          refresh_token: refreshToken,
          scope: state.grantedScope,
        });
      }
      if (form.get('grant_type') === 'refresh_token') {
        const ref = form.get('refresh_token') ?? '';
        if (!validRefresh.has(ref)) return json(res, 400, { error: 'invalid_grant' });
        const accessToken = `ms-acc-${randomUUID()}`;
        validTokens.add(accessToken);
        return json(res, 200, {
          token_type: 'Bearer',
          expires_in: 3600,
          access_token: accessToken,
          refresh_token: ref,
          scope: state.grantedScope,
        });
      }
      return json(res, 400, { error: 'unsupported_grant_type' });
    }

    if (host === 'graph.microsoft.com') {
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      if (!token || !validTokens.has(token))
        return json(res, 401, { error: { code: 'InvalidAuthenticationToken' } });
      if (state.retry429Queue.length) {
        const next = state.retry429Queue.shift()!;
        return json(
          res,
          next.status,
          { error: { code: 'activityLimitReached' } },
          next.retryAfter ? { 'retry-after': next.retryAfter } : {},
        );
      }

      if (path === '/v1.0/me') {
        return json(res, 200, {
          id: 'ms-user-1',
          displayName: state.displayName,
          mail: state.email,
          userPrincipalName: state.email,
        });
      }
      if (path === '/v1.0/me/drive') {
        if (state.noPersonalDrive) return json(res, 404, { error: { code: 'itemNotFound' } });
        return json(res, 200, {
          id: state.myDriveId,
          name: 'OneDrive',
          driveType: state.accountType === 'personal' ? 'personal' : 'business',
          webUrl: state.myDriveWebUrl,
        });
      }
      if (path === '/v1.0/sites') {
        if (state.nullSites) return json(res, 200, null);
        if (state.accountType === 'personal')
          return json(res, 400, {
            error: { code: 'BadRequest', message: 'Personal accounts not supported' },
          });
        return json(res, 200, paged(url, path, state.sites));
      }
      const siteDrives = /^\/v1\.0\/sites\/([^/]+)\/drives$/.exec(path);
      if (siteDrives) {
        const siteId = decodeURIComponent(siteDrives[1]!);
        const site = state.sites.find((candidate) => candidate.id === siteId);
        if (!site) return json(res, 404, { error: { code: 'itemNotFound' } });
        if (site.lostAccess) return json(res, 403, { error: { code: 'accessDenied' } });
        if (state.nullSiteDrives) return json(res, 200, null);
        return json(res, 200, { value: site.drives });
      }
      const children = /^\/v1\.0\/drives\/([^/]+)\/(root|items\/([^/]+))\/children$/.exec(path);
      if (children) {
        if (state.nullChildren) return json(res, 200, null);
        if (state.malformedChildren) return json(res, 200, { value: null });
        const driveId = decodeURIComponent(children[1]!);
        const parentId = children[3] ? decodeURIComponent(children[3]) : 'root';
        const matching = state.emptyDrive
          ? []
          : state.items.filter((item) => item.driveId === driveId && item.parentId === parentId);
        const skip = Number(url.searchParams.get('$skiptoken') ?? 0);
        const page = matching.slice(skip, skip + state.pageSize);
        const nextUrl = new URL(`https://graph.microsoft.com${path}`);
        nextUrl.searchParams.set('$skiptoken', String(skip + state.pageSize));
        return json(res, 200, {
          value: page.map(toGraphItem),
          ...(skip + state.pageSize < matching.length
            ? { '@odata.nextLink': state.badNextLink ? 'https://evil.example/steal' : nextUrl.href }
            : {}),
        });
      }
      const driveSearch = /^\/v1\.0\/(me\/drive|drives\/([^/]+))\/root\/search\(q='(.*)'\)$/.exec(path);
      if (driveSearch) {
        const targetDriveId = driveSearch[2] ? decodeURIComponent(driveSearch[2]) : state.myDriveId;
        const rawQuery = decodeURIComponent(driveSearch[3]!).replace(/''/g, "'").toLowerCase();
        const matching = state.emptyDrive
          ? []
          : state.items.filter(
              (item) => item.driveId === targetDriveId && item.name.toLowerCase().includes(rawQuery),
            );
        return json(res, 200, paged(url, path, matching.map(toGraphItem)));
      }
      if (path === '/v1.0/search/query' && req.method === 'POST') {
        if (state.accountType === 'personal') return json(res, 403, { error: { code: 'AccessDenied' } });
        const payload = JSON.parse(await bodyOf(req)) as {
          requests?: Array<{ query?: { queryString?: string }; from: number; size: number }>;
        };
        const q = (payload.requests?.[0]?.query?.queryString ?? '').toLowerCase();
        const { from = 0, size = 100 } = payload.requests?.[0] ?? {};
        const hits = state.emptyDrive
          ? []
          : (state.sharePointSearchItems ?? state.items)
              .filter((item) => item.name.toLowerCase().includes(q))
              .map((item) => ({ hitId: item.id, resource: toGraphItem(item) }));
        return json(res, 200, {
          value: [
            {
              hitsContainers: [
                { hits: hits.slice(from, from + size), moreResultsAvailable: from + size < hits.length },
              ],
            },
          ],
        });
      }
      const thumb = /^\/v1\.0\/drives\/([^/]+)\/items\/([^/]+)\/thumbnails\/0\/medium\/content$/.exec(path);
      if (thumb) {
        const driveId = decodeURIComponent(thumb[1]!);
        const itemId = decodeURIComponent(thumb[2]!);
        const item = state.items.find(
          (candidate) => candidate.driveId === driveId && candidate.id === itemId,
        );
        if (!item?.thumbnail) return json(res, 404, { error: { code: 'itemNotFound' } });
        res.writeHead(302, {
          location:
            state.downloadRedirects.get(`${host}${path}`) ??
            `https://dl.sharepoint.test/${encodeURIComponent(driveId)}/${encodeURIComponent(itemId)}?thumb=1`,
        });
        return res.end();
      }
      const contentRoute = /^\/v1\.0\/drives\/([^/]+)\/items\/([^/]+)\/content$/.exec(path);
      if (contentRoute) {
        const driveId = decodeURIComponent(contentRoute[1]!);
        const itemId = decodeURIComponent(contentRoute[2]!);
        res.writeHead(302, {
          location:
            state.downloadRedirects.get(`${host}${path}`) ??
            `https://dl.sharepoint.test/${encodeURIComponent(driveId)}/${encodeURIComponent(itemId)}`,
        });
        return res.end();
      }
      const itemMeta = /^\/v1\.0\/drives\/([^/]+)\/items\/([^/]+)$/.exec(path);
      if (itemMeta) {
        const driveId = decodeURIComponent(itemMeta[1]!);
        const itemId = decodeURIComponent(itemMeta[2]!);
        const item = state.items.find(
          (candidate) => candidate.driveId === driveId && candidate.id === itemId,
        );
        if (!item) return json(res, 404, { error: { code: 'itemNotFound' } });
        if (state.nullItemMeta) return json(res, 200, null);
        if (state.malformedItemMeta) return json(res, 200, { id: itemId });
        return json(res, 200, {
          ...toGraphItem(item),
          ...(item.includeDownloadUrl
            ? {
                '@microsoft.graph.downloadUrl':
                  state.downloadUrls.get(itemId) ??
                  `https://dl.sharepoint.test/${encodeURIComponent(driveId)}/${encodeURIComponent(itemId)}`,
              }
            : {}),
        });
      }
      return json(res, 404, { error: { code: 'itemNotFound' } });
    }

    return json(res, 404, {});
  });
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  mockOrigin = `http://127.0.0.1:${(mockServer.address() as AddressInfo).port}`;

  kit = await startTestPostgres();
  directory = await mkdtemp(join(tmpdir(), 'rio-ms-onedrive-'));
  server = await startServer(kit, 'ms_onedrive', {
    baseUrl: `${BASE}/`,
    filesStorage: 'local',
    filesDir: directory,
    oauthApps: {
      'microsoft-onedrive': client,
      'microsoft-calendar': client,
    },
    fileImportMaxBytes: 64 * 1024,
  });
}, 90_000);

beforeEach(() => {
  state = defaultState();
  codes.clear();
  validTokens.clear();
  validRefresh.clear();
  vi.restoreAllMocks();
  vi.spyOn(outbound, 'systemResolve').mockImplementation(async (hostname) => {
    expect(MICROSOFT_HOSTS.has(hostname)).toBe(true);
    return hostname === 'private.sharepoint.test'
      ? [
          { address: PUBLIC_ADDRESS, family: 4 },
          { address: '192.168.1.1', family: 4 },
        ]
      : [{ address: PUBLIC_ADDRESS, family: 4 }];
  });
  vi.spyOn(https, 'request').mockImplementation((...args: unknown[]) => {
    const request = args[0] as RequestOptions;
    expect(request.protocol).toBe('https:');
    expect(MICROSOFT_HOSTS.has(request.hostname!)).toBe(true);
    expect(request.agent).toBe(false);
    request.lookup!(request.hostname!, { all: true }, (error, addresses) => {
      expect(error).toBeNull();
      expect(addresses).toEqual([{ address: PUBLIC_ADDRESS, family: 4 }]);
    });
    return httpRequest({
      ...request,
      protocol: 'http:',
      hostname: '127.0.0.1',
      port: new URL(mockOrigin).port,
      path: `/${request.hostname}${request.path}`,
      lookup: undefined,
    });
  });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async function fakeFetch(input, init) {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (
      url.hostname === 'login.microsoftonline.com' ||
      url.hostname === 'graph.microsoft.com' ||
      url.hostname.endsWith('.sharepoint.test') ||
      url.hostname === '169.254.169.254' ||
      url.hostname === '127.0.0.1'
    ) {
      const response = await realFetch(`${mockOrigin}/${url.hostname}${url.pathname}${url.search}`, {
        ...init,
        redirect: 'manual',
      });
      const redirect = response.headers.get('location');
      if (redirect && response.status === 302 && init?.redirect !== 'manual') {
        await response.body?.cancel();
        return fakeFetch(new URL(redirect, url), init);
      }
      return response;
    }
    return realFetch(input, init);
  });
});

afterAll(async () => {
  await server?.close();
  await kit?.stop();
  await new Promise<void>((resolve) => mockServer?.close(() => resolve()));
  if (directory) await rm(directory, { recursive: true, force: true });
});

function location(response: LightMyRequestResponse): URL {
  expect(response.statusCode, response.body).toBe(302);
  return new URL(String(response.headers.location), BASE);
}

async function connectMicrosoft(
  provider: 'microsoft-onedrive' | 'microsoft-calendar' = 'microsoft-onedrive',
) {
  const start = location(
    await server.app.inject({
      url: `/api/oauth/start/${provider}`,
      headers: server.owner.headers,
    }),
  );
  const code = `ms-code-${randomUUID()}`;
  codes.set(code, {
    challenge: start.searchParams.get('code_challenge')!,
    redirectUri: start.searchParams.get('redirect_uri')!,
    scope: start.searchParams.get('scope') ?? '',
  });
  const callback = new URL(start.searchParams.get('redirect_uri')!);
  callback.searchParams.set('code', code);
  callback.searchParams.set('state', start.searchParams.get('state')!);
  const landed = location(
    await server.app.inject({
      url: `${callback.pathname}${callback.search}`,
      headers: { cookie: server.owner.headers.cookie },
    }),
  );
  expect(landed.searchParams.get('connected')).toBe(provider);
  return start;
}

async function disconnect(provider: 'microsoft-onedrive' | 'microsoft-calendar') {
  await server.app.inject({
    method: 'DELETE',
    url: `/api/connections/${provider}`,
    headers: server.owner.headers,
  });
}

async function createDatabase() {
  const databaseId = newId('database');
  const table = {
    id: newId('table'),
    name: 'Files',
    fields: [
      { id: newId('field'), name: 'Name', type: 'text' },
      { id: newId('field'), name: 'Files', type: 'attachment' },
    ],
    view: { id: newId('view'), name: 'Grid' },
    records: [],
  };
  const created = await server.app.inject({
    method: 'POST',
    url: '/api/databases',
    headers: server.owner.headers,
    payload: { id: databaseId, name: 'OneDrive Test', table },
  });
  expect(created.statusCode, created.body).toBe(200);
  const recordId = newId('record');
  const cmd = await server.app.inject({
    method: 'POST',
    url: `/api/databases/${databaseId}/commands`,
    headers: server.owner.headers,
    payload: {
      clientId: newId('client'),
      commands: [
        {
          id: newId('command'),
          groupId: newId('action'),
          kind: 'record.create',
          tableId: table.id,
          records: [{ id: recordId, values: { [table.fields[0]!.id]: 'Row' } }],
        },
      ],
    },
  });
  expect(cmd.json<CommandBatchResult>().results[0]!.status).toBe('applied');
  return {
    tableId: table.id,
    fieldId: table.fields[1]!.id,
    recordId,
    importUrl: `/api/tables/${table.id}/fields/${table.fields[1]!.id}/records/${recordId}/imports`,
  };
}

describe('Microsoft OneDrive and SharePoint picker', () => {
  it('requests only read-only delegated scopes plus offline_access and supports tenant configuration', async () => {
    const start = await connectMicrosoft('microsoft-onedrive');
    const scopes = (start.searchParams.get('scope') ?? '').split(/\s+/);
    expect(scopes).toEqual(['offline_access', 'User.Read', 'Files.Read.All', 'Sites.Read.All']);
    expect(scopes.some((s) => /ReadWrite|FullControl|Manage/i.test(s))).toBe(false);
    expect(start.pathname).toBe('/common/oauth2/v2.0/authorize');
    expect(vi.mocked(outbound.systemResolve).mock.calls.flat()).toEqual([
      'login.microsoftonline.com',
      'graph.microsoft.com',
    ]);

    const prev = server.config.oauthApps!['microsoft-onedrive']!;
    server.config.oauthApps!['microsoft-onedrive'] = { ...prev, tenantId: 'contoso.onmicrosoft.com' };
    try {
      const tenantStart = location(
        await server.app.inject({
          url: '/api/oauth/start/microsoft-onedrive',
          headers: server.owner.headers,
        }),
      );
      expect(tenantStart.pathname).toBe('/contoso.onmicrosoft.com/oauth2/v2.0/authorize');
    } finally {
      server.config.oauthApps!['microsoft-onedrive'] = prev;
    }
  });

  it('reuses an existing Microsoft connection with broader scopes without asking for more, and refuses insufficient scopes', async () => {
    await disconnect('microsoft-onedrive');
    await disconnect('microsoft-calendar');

    state.grantedScope = 'offline_access User.Read Calendars.ReadWrite';
    await connectMicrosoft('microsoft-calendar');
    const insufficient = await server.app.inject({
      url: '/api/connections/microsoft-onedrive/files',
      headers: server.owner.headers,
    });
    expect(insufficient.statusCode).toBe(403);
    expect(insufficient.json().error.messageKey).toBe('drives.notConnected');

    state.grantedScope =
      'offline_access User.Read Calendars.ReadWrite Files.ReadWrite.All Sites.ReadWrite.All';
    await connectMicrosoft('microsoft-calendar');
    const reused = await server.app.inject({
      url: '/api/connections/microsoft-onedrive/files',
      headers: server.owner.headers,
    });
    expect(reused.statusCode, reused.body).toBe(200);
    expect(reused.json<DriveListing>().entries.map((entry) => entry.name)).toEqual([
      'OneDrive',
      'Engineering',
    ]);
    const conns = (
      await server.app.inject({ url: '/api/connections', headers: server.owner.headers })
    ).json<ConnectionsView>();
    expect(conns.providers.find((p) => p.provider === 'microsoft-onedrive')?.account).toBeNull();
    await disconnect('microsoft-calendar');
  });

  it('checks the file permissions again after refreshing a borrowed Microsoft token', async () => {
    await disconnect('microsoft-onedrive');
    await disconnect('microsoft-calendar');
    const refreshToken = 'calendar-refresh';
    validRefresh.add(refreshToken);
    await saveConnection(
      server.ctx,
      server.pool,
      { userId: server.owner.userId, orgId: server.owner.info.org.id },
      'microsoft-calendar',
      { id: 'ms-user-1', name: 'Ada', email: null },
      { accessToken: 'expired', refreshToken, expiresAt: Date.now() - 1, scope: state.grantedScope },
    );
    state.grantedScope = 'offline_access User.Read Calendars.ReadWrite';

    const response = await server.app.inject({
      url: '/api/connections/microsoft-onedrive/files',
      headers: server.owner.headers,
    });
    expect(response.statusCode, response.body).toBe(403);
    expect(response.json().error.messageKey).toBe('drives.notConnected');
    expect(state.requests.map(({ host }) => host)).toEqual(['login.microsoftonline.com']);
    expect(vi.mocked(outbound.systemResolve).mock.calls.flat()).toEqual(['login.microsoftonline.com']);
    await disconnect('microsoft-calendar');
  });

  it('handles personal Microsoft accounts without SharePoint sites and work accounts with sites and libraries', async () => {
    state.accountType = 'personal';
    state.displayName = null;
    state.grantedScope = 'offline_access User.Read Files.Read.All';
    await connectMicrosoft('microsoft-onedrive');

    const root = (
      await server.app.inject({
        url: '/api/connections/microsoft-onedrive/files',
        headers: server.owner.headers,
      })
    ).json<DriveListing>();
    expect(root.entries).toEqual([
      {
        id: encodeDriveId(state.myDriveId),
        name: 'OneDrive',
        kind: 'folder',
        size: null,
        modifiedAt: null,
        thumbnail: false,
      },
    ]);

    const personalSearch = (
      await server.app.inject({
        url: '/api/connections/microsoft-onedrive/files?query=Summary',
        headers: server.owner.headers,
      })
    ).json<DriveListing>();
    expect(personalSearch.entries.map((e) => e.name)).toEqual(['Summary.txt']);

    state.accountType = 'work';
    state.displayName = 'Ada Lovelace';
    const workRoot = (
      await server.app.inject({
        url: '/api/connections/microsoft-onedrive/files',
        headers: server.owner.headers,
      })
    ).json<DriveListing>();
    expect(workRoot.entries.map((e) => e.name)).toEqual(['OneDrive', 'Engineering']);
    const siteId = workRoot.entries[1]!.id;
    const libraries = (
      await server.app.inject({
        url: `/api/connections/microsoft-onedrive/files?folder=${encodeURIComponent(siteId)}`,
        headers: server.owner.headers,
      })
    ).json<DriveListing>();
    expect(libraries.entries).toEqual([
      {
        id: encodeDriveId('b!eng-docs'),
        name: 'Documents',
        kind: 'folder',
        size: null,
        modifiedAt: null,
        thumbnail: false,
      },
    ]);
    const libFiles = (
      await server.app.inject({
        url: `/api/connections/microsoft-onedrive/files?folder=${encodeURIComponent(libraries.entries[0]!.id)}`,
        headers: server.owner.headers,
      })
    ).json<DriveListing>();
    expect(libFiles.entries.map((e) => e.name)).toEqual(['Architecture.pdf']);

    const workSearch = (
      await server.app.inject({
        url: '/api/connections/microsoft-onedrive/files?query=Architecture',
        headers: server.owner.headers,
      })
    ).json<DriveListing>();
    expect(workSearch.entries.map((e) => e.name)).toEqual(['Architecture.pdf']);
  });

  it('handles an empty drive and a site the person lost access to', async () => {
    await connectMicrosoft('microsoft-onedrive');
    state.emptyDrive = true;
    const emptyFolder = (
      await server.app.inject({
        url: `/api/connections/microsoft-onedrive/files?folder=${encodeURIComponent(encodeDriveId(state.myDriveId))}`,
        headers: server.owner.headers,
      })
    ).json<DriveListing>();
    expect(emptyFolder).toEqual({ entries: [], cursor: null });

    state.noPersonalDrive = true;
    state.accountType = 'personal';
    const emptyRoot = (
      await server.app.inject({
        url: '/api/connections/microsoft-onedrive/files',
        headers: server.owner.headers,
      })
    ).json<DriveListing>();
    expect(emptyRoot).toEqual({ entries: [], cursor: null });

    state.accountType = 'work';
    state.sites[0]!.lostAccess = true;
    const lostSite = await server.app.inject({
      url: `/api/connections/microsoft-onedrive/files?folder=${encodeURIComponent(encodeSiteId(state.sites[0]!.id))}`,
      headers: server.owner.headers,
    });
    expect(lostSite.statusCode).toBe(404);
    expect(lostSite.json().error.messageKey).toBe('drives.fileMissing');
  });

  it('follows @odata.nextLink across multiple pages and rejects off-origin next links', async () => {
    await connectMicrosoft('microsoft-onedrive');
    state.pageSize = 1;
    state.items = [
      {
        id: 'z',
        driveId: 'b!my-drive',
        parentId: 'root',
        name: 'Zebra.txt',
        kind: 'file',
        content: Buffer.from('z'),
      },
      {
        id: 'a',
        driveId: 'b!my-drive',
        parentId: 'root',
        name: 'Alpha.txt',
        kind: 'file',
        content: Buffer.from('a'),
      },
      { id: 'd', driveId: 'b!my-drive', parentId: 'root', name: 'Docs', kind: 'folder' },
    ];
    const listed = (
      await server.app.inject({
        url: `/api/connections/microsoft-onedrive/files?folder=${encodeURIComponent(encodeDriveId(state.myDriveId))}`,
        headers: server.owner.headers,
      })
    ).json<DriveListing>();
    expect(listed.entries.map((entry) => entry.name)).toEqual(['Docs', 'Alpha.txt', 'Zebra.txt']);
    expect(listed.cursor).toBeNull();

    state.badNextLink = true;
    const rejected = await server.app.inject({
      url: `/api/connections/microsoft-onedrive/files?folder=${encodeURIComponent(encodeDriveId(state.myDriveId))}`,
      headers: server.owner.headers,
    });
    expect(rejected.statusCode).toBe(503);
    expect(rejected.json().error.messageKey).toBe('drives.providerFailed');
  });

  const filesUrl = '/api/connections/microsoft-onedrive/files';

  async function listPage(params: Record<string, string> = {}): Promise<DriveListing> {
    const response = await server.app.inject({
      url: `${filesUrl}?${new URLSearchParams(params)}`,
      headers: server.owner.headers,
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<DriveListing>();
  }

  it('rejects client-supplied Graph URLs without making a request', async () => {
    await connectMicrosoft();
    state.requests.length = 0;
    const response = await server.app.inject({
      url: `${filesUrl}?${new URLSearchParams({ cursor: 'next:https://graph.microsoft.com/v1.0/me/messages' })}`,
      headers: server.owner.headers,
    });
    expect(response.statusCode, response.body).toBe(503);
    expect(response.json().error.messageKey).toBe('drives.providerFailed');
    expect(state.requests).toEqual([]);
  });

  function reports(driveId: string, count: number): MockItem[] {
    return Array.from({ length: count }, (_, index) => ({
      id: `report-${index}`,
      name: `Report ${index}.txt`,
      driveId,
      parentId: 'root',
      kind: 'file',
    }));
  }

  it('continues into SharePoint search after a paged OneDrive search', async () => {
    await connectMicrosoft();
    state.pageSize = 1_000;
    state.items = reports(state.myDriveId, 4_000);
    state.sharePointSearchItems = reports('b!eng-docs', 105);

    const first = await listPage({ query: 'Report' });
    expect(first.cursor).toBeTruthy();
    const second = await listPage({ query: 'Report', cursor: first.cursor! });
    expect(second.cursor).toBeTruthy();
    expect([...first.entries, ...second.entries].map(({ id }) => id)).toEqual(
      state.items.map(({ driveId, id }) => encodeItemId(driveId, id)),
    );
    const third = await listPage({ query: 'Report', cursor: second.cursor! });
    expect(third.cursor).toBeNull();
    expect(third.entries.map(({ id }) => id)).toEqual(
      state.sharePointSearchItems.map(({ driveId, id }) => encodeItemId(driveId, id)),
    );
  });

  it('gathers multiple SharePoint search pages in the initial listing', async () => {
    await connectMicrosoft();
    state.items = reports('b!eng-docs', 105);

    const first = await listPage({ query: 'Report' });
    expect(first.entries).toHaveLength(105);
    expect(first.cursor).toBeNull();
  });

  it('filters the personal SharePoint site on subsequent root pages', async () => {
    await connectMicrosoft();
    const personal = state.sites.pop()!;
    const sites = Array.from({ length: 2_001 }, (_, index) => ({
      id: `site-${index}`,
      displayName: `Site ${index}`,
      webUrl: `https://contoso.sharepoint.com/sites/site-${index}`,
      drives: [],
    }));
    state.pageSize = 1_000;
    state.sites = [...sites.slice(0, 2_000), personal, sites[2_000]!];

    const first = await listPage();
    expect(first.entries).toHaveLength(2_001);
    expect(first.cursor).toBeTruthy();

    state.requests.length = 0;
    const invalid: Record<string, string>[] = [
      { cursor: `${first.cursor}x` },
      { cursor: first.cursor!, query: 'Report' },
      { cursor: first.cursor!, folder: encodeDriveId(state.myDriveId) },
    ];
    for (const params of invalid) {
      const response = await server.app.inject({
        url: `${filesUrl}?${new URLSearchParams(params)}`,
        headers: server.owner.headers,
      });
      expect(response.statusCode, response.body).toBe(503);
    }
    expect(state.requests).toEqual([]);

    const second = await listPage({ cursor: first.cursor! });
    expect(second.entries.map(({ id }) => id)).toEqual([encodeSiteId('site-2000')]);
    expect(second.cursor).toBeNull();
  });

  it.each([
    ['a private address', 'https://169.254.169.254/file', undefined],
    ['a hostname with a private DNS answer', 'https://private.sharepoint.test/file', undefined],
    ['an HTTP redirect', undefined, 'http://127.0.0.1/file'],
    ['a private HTTPS redirect', undefined, 'https://169.254.169.254/file'],
    ['a redirect to a hostname with a private DNS answer', undefined, 'https://private.sharepoint.test/file'],
  ])('refuses a download through %s', async (_name, downloadUrl, redirect) => {
    await connectMicrosoft();
    if (downloadUrl) state.downloadUrls.set('file1', downloadUrl);
    if (redirect) state.downloadRedirects.set('dl.sharepoint.test/b!my-drive/file1', redirect);

    const f = await createDatabase();
    const response = await server.app.inject({
      method: 'POST',
      url: f.importUrl,
      headers: server.owner.headers,
      payload: { provider: 'microsoft-onedrive', fileId: encodeItemId(state.myDriveId, 'file1') },
    });
    expect(response.statusCode, response.body).toBe(503);
    expect(response.json().error.messageKey).toBe('drives.providerFailed');
    expect(
      state.requests.some(({ host }) =>
        ['127.0.0.1', '169.254.169.254', 'private.sharepoint.test'].includes(host),
      ),
    ).toBe(false);
  });

  it('pins every hop in a public content redirect chain and drops authorization', async () => {
    const drive = createMicrosoftOnedriveDrive();
    const access: DriveAccess = {
      provider: { id: 'microsoft-onedrive' } as DriveAccess['provider'],
      app: { ...client, apiKey: '' },
      accessToken: 'content-token',
      async refused() {
        throw new Error('refused');
      },
      async renew(): Promise<never> {
        throw new Error('Unexpected token renewal');
      },
    };
    validTokens.add(access.accessToken);
    state.downloadRedirects.set(
      'dl.sharepoint.test/b!eng-docs/spfile1',
      'https://cdn.sharepoint.test/redirect',
    );
    state.downloadRedirects.set('cdn.sharepoint.test/redirect', '/b!eng-docs/spfile1');

    const opened = await drive.open(
      access,
      encodeItemId('b!eng-docs', 'spfile1'),
      undefined,
      AbortSignal.timeout(5_000),
    );
    const chunks: Buffer[] = [];
    for await (const chunk of opened.body) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks)).toEqual(state.items.find(({ id }) => id === 'spfile1')!.content);
    expect(vi.mocked(outbound.systemResolve).mock.calls.flat()).toEqual([
      'graph.microsoft.com',
      'graph.microsoft.com',
      'dl.sharepoint.test',
      'cdn.sharepoint.test',
      'cdn.sharepoint.test',
    ]);
    expect(state.downloadAuthHeaders).toEqual([undefined, undefined, undefined]);
  });

  it('refuses an unsafe redirect returned by the Graph content endpoint', async () => {
    await connectMicrosoft();
    state.downloadRedirects.set(
      'graph.microsoft.com/v1.0/drives/b!eng-docs/items/spfile1/content',
      'https://private.sharepoint.test/file',
    );
    const f = await createDatabase();
    const response = await server.app.inject({
      method: 'POST',
      url: f.importUrl,
      headers: server.owner.headers,
      payload: { provider: 'microsoft-onedrive', fileId: encodeItemId('b!eng-docs', 'spfile1') },
    });
    expect(response.statusCode, response.body).toBe(503);
    expect(response.json().error.messageKey).toBe('drives.providerFailed');
    expect(state.requests.some(({ host }) => host === 'private.sharepoint.test')).toBe(false);
  });

  it.each([
    ['another person', 'microsoft-onedrive'],
    ['another organization', 'microsoft-onedrive'],
    ['another person', 'microsoft-calendar'],
    ['another organization', 'microsoft-calendar'],
  ])('cannot list or download using %s’s %s connection', async (scope, provider) => {
    await disconnect('microsoft-onedrive');
    await disconnect('microsoft-calendar');
    const actor = { userId: server.owner.userId, orgId: server.owner.info.org.id };
    if (scope === 'another person') {
      actor.userId = (await server.addMember()).userId;
    } else {
      actor.orgId = newId('org');
      await query(
        server.pool,
        sql`INSERT INTO ${ident(server.schemas.app, 'orgs')} (id, name)
        VALUES (${actor.orgId}, 'Other organization')`,
      );
    }
    await saveConnection(
      server.ctx,
      server.pool,
      actor,
      provider,
      { id: 'other', name: 'Other', email: null },
      {
        accessToken: 'other-token',
        refreshToken: null,
        expiresAt: null,
        scope: state.grantedScope,
      },
    );
    validTokens.add('other-token');

    const f = await createDatabase();
    const listing = await server.app.inject({ url: filesUrl, headers: server.owner.headers });
    const imported = await server.app.inject({
      method: 'POST',
      url: f.importUrl,
      headers: server.owner.headers,
      payload: { provider: 'microsoft-onedrive', fileId: encodeItemId(state.myDriveId, 'file1') },
    });
    for (const response of [listing, imported]) {
      expect(response.statusCode, response.body).toBe(403);
      expect(response.json().error.messageKey).toBe('drives.notConnected');
    }
    expect(state.requests).toEqual([]);
  });

  it('waits out 429 with Retry-After and fails promptly when Retry-After exceeds the cap', async () => {
    const drive = createMicrosoftOnedriveDrive({ maxRetryWaitMs: 2_000, retries: 2 });
    const access: DriveAccess = {
      provider: { id: 'microsoft-onedrive' } as DriveAccess['provider'],
      app: { ...client, apiKey: '' },
      accessToken: 'tok-429',
      async refused() {
        throw new Error('refused');
      },
      async renew(): Promise<never> {
        throw new Error('Unexpected token renewal');
      },
    };
    validTokens.add('tok-429');

    state.retry429Queue = [{ status: 429, retryAfter: '0' }];
    const listing = await drive.list(access, {
      folder: encodeDriveId(state.myDriveId),
      query: '',
      cursor: '',
      signal: AbortSignal.timeout(5_000),
    });
    expect(listing.entries.length).toBeGreaterThan(0);

    state.retry429Queue = [{ status: 429, retryAfter: '120' }];
    await expect(
      drive.list(access, {
        folder: encodeDriveId(state.myDriveId),
        query: '',
        cursor: '',
        signal: AbortSignal.timeout(5_000),
      }),
    ).rejects.toMatchObject({ messageKey: 'drives.providerFailed' });
  });

  it('answers a Retry-After beyond the Graph deadline with the upstream failure, not a 500', async () => {
    await connectMicrosoft('microsoft-onedrive');
    state.retry429Queue = [{ status: 429, retryAfter: '30' }];
    const rejected = await server.app.inject({
      url: `${filesUrl}?folder=${encodeURIComponent(encodeDriveId(state.myDriveId))}`,
      headers: server.owner.headers,
    });
    expect(rejected.statusCode).toBe(503);
    expect(rejected.json().error.messageKey).toBe('drives.providerFailed');
  });

  it('answers a malformed children collection with the upstream failure, not an empty folder', async () => {
    await connectMicrosoft('microsoft-onedrive');
    state.malformedChildren = true;
    const rejected = await server.app.inject({
      url: `${filesUrl}?folder=${encodeURIComponent(encodeDriveId(state.myDriveId))}`,
      headers: server.owner.headers,
    });
    expect(rejected.statusCode).toBe(503);
    expect(rejected.json().error.messageKey).toBe('drives.providerFailed');
  });

  it('handles files deleted between listing and download, unicode filenames, and streaming without sending Bearer to download URLs', async () => {
    await connectMicrosoft('microsoft-onedrive');
    const f = await createDatabase();

    // Unicode filename via @microsoft.graph.downloadUrl
    const unicodeId = encodeItemId('b!my-drive', 'file2');
    const imported = await server.app.inject({
      method: 'POST',
      url: f.importUrl,
      headers: server.owner.headers,
      payload: { provider: 'microsoft-onedrive', fileId: unicodeId },
    });
    expect(imported.statusCode).toBe(200);
    const events = imported.body
      .split('\n')
      .filter(Boolean)
      .map((line) => ImportEvent.parse(JSON.parse(line)));
    const done = events.at(-1) as Extract<ImportEvent, { kind: 'done' }>;
    expect(done.kind).toBe('done');
    const meta: AttachmentMeta = done.file;
    expect(meta.name).toBe('Café_日本語_📄.txt');
    const stored = await server.app.inject({ url: meta.url, headers: server.owner.headers });
    expect(stored.rawPayload.toString('utf8')).toBe('unicode payload');
    // Bearer token must never be sent to pre-authenticated download hosts.
    expect(state.downloadAuthHeaders).toEqual([undefined]);

    // Redirect-based download (/content -> 302) for SharePoint library file
    const spFile = await server.app.inject({
      method: 'POST',
      url: f.importUrl,
      headers: server.owner.headers,
      payload: { provider: 'microsoft-onedrive', fileId: encodeItemId('b!eng-docs', 'spfile1') },
    });
    expect(spFile.statusCode).toBe(200);
    const spEvents = spFile.body
      .split('\n')
      .filter(Boolean)
      .map((line) => ImportEvent.parse(JSON.parse(line)));
    expect((spEvents.at(-1) as Extract<ImportEvent, { kind: 'done' }>).file).toMatchObject({
      name: 'Architecture.pdf',
      type: 'application/pdf',
    });
    expect(state.downloadAuthHeaders).toEqual([undefined, undefined]);

    // File deleted after listing (on download host) -> drives.fileMissing
    state.deletedDownloadIds.add('file1');
    const deletedAtDownload = await server.app.inject({
      method: 'POST',
      url: f.importUrl,
      headers: server.owner.headers,
      payload: { provider: 'microsoft-onedrive', fileId: encodeItemId('b!my-drive', 'file1') },
    });
    expect(deletedAtDownload.statusCode).toBe(404);
    expect(deletedAtDownload.json().error.messageKey).toBe('drives.fileMissing');

    // File deleted before metadata check -> drives.fileMissing
    const missing = await server.app.inject({
      method: 'POST',
      url: f.importUrl,
      headers: server.owner.headers,
      payload: { provider: 'microsoft-onedrive', fileId: encodeItemId('b!my-drive', 'gone') },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.messageKey).toBe('drives.fileMissing');
  });

  it('enforces the upload size limit while streaming without buffering oversized files', async () => {
    await connectMicrosoft('microsoft-onedrive');
    const f = await createDatabase();
    const big = Buffer.alloc(64 * 1024 + 1, 0x61);
    state.items.push(
      {
        id: 'big1',
        driveId: 'b!my-drive',
        parentId: 'root',
        name: 'Big.bin',
        kind: 'file',
        content: big,
        includeDownloadUrl: true,
      },
      {
        id: 'quiet1',
        driveId: 'b!my-drive',
        parentId: 'root',
        name: 'Quiet.bin',
        kind: 'file',
        content: big,
        includeDownloadUrl: true,
        hideSize: true,
      },
    );
    const before = new Set(await readdir(directory));
    const declared = await server.app.inject({
      method: 'POST',
      url: f.importUrl,
      headers: server.owner.headers,
      payload: { provider: 'microsoft-onedrive', fileId: encodeItemId('b!my-drive', 'big1') },
    });
    expect(declared.statusCode).toBe(413);
    expect(declared.json().error.messageKey).toBe('data.file.tooLarge');

    const streamedOverLimit = await server.app.inject({
      method: 'POST',
      url: f.importUrl,
      headers: server.owner.headers,
      payload: { provider: 'microsoft-onedrive', fileId: encodeItemId('b!my-drive', 'quiet1') },
    });
    expect(streamedOverLimit.statusCode).toBe(200);
    const events = streamedOverLimit.body
      .split('\n')
      .filter(Boolean)
      .map((line) => ImportEvent.parse(JSON.parse(line)));
    expect(events.at(-1)).toMatchObject({ kind: 'failed', error: { messageKey: 'data.file.tooLarge' } });
    expect((await readdir(directory)).filter((name) => !before.has(name))).toEqual([]);
  });

  it('serves thumbnails and omits auth on thumbnail CDN redirects', async () => {
    await connectMicrosoft('microsoft-onedrive');
    state.items.push({
      id: 'pic1',
      driveId: 'b!my-drive',
      parentId: 'root',
      name: 'Garden.jpg',
      kind: 'file',
      content: Buffer.from('jpg'),
      thumbnail: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    });
    const ok = await server.app.inject({
      url: `/api/connections/microsoft-onedrive/thumbnails/${encodeURIComponent(encodeItemId('b!my-drive', 'pic1'))}`,
      headers: server.owner.headers,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toBe('image/jpeg');
    expect(state.downloadAuthHeaders).toEqual([undefined]);

    const miss = await server.app.inject({
      url: `/api/connections/microsoft-onedrive/thumbnails/${encodeURIComponent(encodeItemId('b!my-drive', 'file1'))}`,
      headers: server.owner.headers,
    });
    expect(miss.statusCode).toBe(404);

    state.downloadRedirects.set(
      'graph.microsoft.com/v1.0/drives/b!my-drive/items/pic1/thumbnails/0/medium/content',
      'https://169.254.169.254/file',
    );
    const blocked = await server.app.inject({
      url: `/api/connections/microsoft-onedrive/thumbnails/${encodeURIComponent(encodeItemId('b!my-drive', 'pic1'))}`,
      headers: server.owner.headers,
    });
    expect(blocked.statusCode).toBe(503);
    expect(blocked.json().error.messageKey).toBe('drives.providerFailed');
  });

  it('records audit events on connection and import', async () => {
    await connectMicrosoft('microsoft-onedrive');
    const audit = await query<{ action: string }>(
      server.pool,
      sql`SELECT action FROM ${ident(server.schemas.audit, 'events')} WHERE action = 'oauth.connection.created' ORDER BY id DESC LIMIT 1`,
    );
    expect(audit.rows[0]?.action).toBe('oauth.connection.created');
  });
});

describe('Microsoft Graph JSON handler refusals', () => {
  function driveAccess(): DriveAccess {
    const accessToken = `ms-acc-${randomUUID()}`;
    validTokens.add(accessToken);
    return {
      provider: { id: 'microsoft-onedrive' } as DriveAccess['provider'],
      app: { ...client, apiKey: '' },
      accessToken,
      async refused() {
        throw new Error('refused');
      },
      async renew(): Promise<never> {
        throw new Error('Unexpected token renewal');
      },
    };
  }

  const listRequest = (folder: string) => ({
    folder,
    query: '',
    cursor: '',
    signal: AbortSignal.timeout(5_000),
  });

  it('reports a null drive-children body as a provider failure, not a TypeError', async () => {
    state.nullChildren = true;
    const drive = createMicrosoftOnedriveDrive();
    await expect(drive.list(driveAccess(), listRequest(encodeDriveId('b!my-drive')))).rejects.toMatchObject({
      messageKey: 'drives.providerFailed',
    });
  });

  it('reports a null sites body as a provider failure, not a TypeError', async () => {
    state.nullSites = true;
    const drive = createMicrosoftOnedriveDrive();
    await expect(drive.list(driveAccess(), listRequest(''))).rejects.toMatchObject({
      messageKey: 'drives.providerFailed',
    });
  });

  it('reports a null site-drives body as a provider failure, not a TypeError', async () => {
    state.nullSiteDrives = true;
    const drive = createMicrosoftOnedriveDrive();
    await expect(
      drive.list(driveAccess(), listRequest(encodeSiteId('contoso.sharepoint.com,1111,2222'))),
    ).rejects.toMatchObject({ messageKey: 'drives.providerFailed' });
  });

  it('reports an item metadata body that fails the download schema as a provider failure', async () => {
    state.malformedItemMeta = true;
    const drive = createMicrosoftOnedriveDrive();
    await expect(
      drive.open(driveAccess(), encodeItemId('b!my-drive', 'file1'), undefined, AbortSignal.timeout(5_000)),
    ).rejects.toMatchObject({ messageKey: 'drives.providerFailed' });
  });

  it('reports a null item metadata body as a provider failure, not a TypeError', async () => {
    state.nullItemMeta = true;
    const drive = createMicrosoftOnedriveDrive();
    await expect(
      drive.open(driveAccess(), encodeItemId('b!my-drive', 'file1'), undefined, AbortSignal.timeout(5_000)),
    ).rejects.toMatchObject({ messageKey: 'drives.providerFailed' });
  });
});
