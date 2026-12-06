import { createHmac, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { AppError, type DriveEntry, type DriveListing } from '@riosoma/contracts';
import type { DriveAccess } from './connections.js';
import { microsoftAccount, microsoftCalendar } from './calendars.js';
import {
  bodyStream,
  extensionOf,
  fileMissing,
  gatherListing,
  PICTURE_EXTENSIONS,
  providerFailed,
  type BrowsableDrive,
  type ImportableDrive,
  type ListRequest,
} from './drive.js';
import { guardedOAuthFetch } from './network.js';
import { API_TIMEOUT_MS, limited, type OAuthProvider } from './providers.js';

/**
 * Microsoft OneDrive and SharePoint, through Microsoft Graph v1.0.  At the top of the picker,
 * people see their OneDrive and the SharePoint sites they can reach; inside a site, its document
 * libraries; and inside any drive, its folders and files.  Large files stream directly from
 * Graph's pre-authenticated download URL without loading into memory.
 */
export const MICROSOFT_GRAPH_API = 'https://graph.microsoft.com';
const ITEM_SELECT = 'id,name,size,lastModifiedDateTime,file,folder,package,parentReference,remoteItem';
const PAGE_SIZE = '200';
const SEARCH_PAGE = 100;
const DEFAULT_RETRIES = 4;
const DEFAULT_RETRY_WAIT_MS = 60_000;
const RETRY_STATUSES = new Set([429, 503, 504]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DOWNLOAD_REDIRECTS = 5;
const ID_PART = /^[A-Za-z0-9._,~!+=:-]{1,250}$/;

const DriveOwner = z.object({
  id: z.string(),
  owner: z
    .object({
      user: z
        .object({
          id: z.string().optional(),
          displayName: z.string().nullable().optional(),
          email: z.string().nullable().optional(),
        })
        .optional(),
    })
    .optional(),
});

export const microsoftOnedrive: OAuthProvider = {
  id: 'microsoft-onedrive',
  authorizeUrl: microsoftCalendar.authorizeUrl,
  tokenUrl: microsoftCalendar.tokenUrl,
  scope: 'offline_access User.Read Files.Read.All Sites.Read.All',
  async account(accessToken, signal) {
    try {
      return await microsoftAccount(accessToken, signal, guardedOAuthFetch);
    } catch {
      signal.throwIfAborted();
    }
    const response = await guardedOAuthFetch(`${MICROSOFT_GRAPH_API}/v1.0/me/drive?$select=id,owner`, {
      headers: { authorization: `Bearer ${accessToken}` },
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw providerFailed();
    }
    const drive = DriveOwner.parse(await response.json());
    const user = drive.owner?.user;
    const email = user?.email ?? null;
    return {
      id: user?.id || drive.id,
      name: user?.displayName?.trim() || email || drive.id,
      email,
    };
  },
};

export interface MicrosoftDriveOptions {
  graphUrl?: string;
  retries?: number;
  maxRetryWaitMs?: number;
  now?: () => number;
}

function validIdPart(value: string): string {
  if (!ID_PART.test(value) || value === '.' || value.includes('..')) throw fileMissing();
  return value;
}

export function encodeSiteId(siteId: string): string {
  return `site:${encodeURIComponent(validIdPart(siteId))}`;
}

export function encodeDriveId(driveId: string): string {
  return `drive:${encodeURIComponent(validIdPart(driveId))}`;
}

export function encodeItemId(driveId: string, itemId: string): string {
  return `item:${encodeURIComponent(validIdPart(driveId))}:${encodeURIComponent(validIdPart(itemId))}`;
}

type FolderTarget =
  | { kind: 'root' }
  | { kind: 'site'; siteId: string }
  | { kind: 'drive'; driveId: string }
  | { kind: 'item'; driveId: string; itemId: string };

function decodePart(encoded: string): string {
  try {
    return validIdPart(decodeURIComponent(encoded));
  } catch {
    throw fileMissing();
  }
}

function parseFolder(folder: string): FolderTarget {
  if (!folder) return { kind: 'root' };
  if (folder.startsWith('site:')) return { kind: 'site', siteId: decodePart(folder.slice(5)) };
  if (folder.startsWith('drive:')) return { kind: 'drive', driveId: decodePart(folder.slice(6)) };
  if (folder.startsWith('item:')) {
    const rest = folder.slice(5);
    const sep = rest.indexOf(':');
    if (sep <= 0) throw fileMissing();
    return {
      kind: 'item',
      driveId: decodePart(rest.slice(0, sep)),
      itemId: decodePart(rest.slice(sep + 1)),
    };
  }
  throw fileMissing();
}

function parseItemId(fileId: string): { driveId: string; itemId: string } {
  const parsed = parseFolder(fileId);
  if (parsed.kind !== 'item') throw fileMissing();
  return { driveId: parsed.driveId, itemId: parsed.itemId };
}

function retryAfterMs(header: string | null, now: number): number | null {
  const text = header?.trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) return Number(text) * 1_000;
  const date = Date.parse(text);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

const Site = z.object({
  id: z.string(),
  displayName: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  webUrl: z.string().optional(),
});

const Drive = z.object({
  id: z.string(),
  name: z.string().nullable().optional(),
  driveType: z.string().optional(),
  webUrl: z.string().optional(),
});

const DriveItemRef = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  size: z.number().int().nonnegative().optional(),
  lastModifiedDateTime: z.string().optional(),
  file: z.record(z.string(), z.unknown()).optional(),
  folder: z.record(z.string(), z.unknown()).optional(),
  package: z.record(z.string(), z.unknown()).optional(),
  parentReference: z.object({ driveId: z.string().optional() }).optional(),
});

const DriveItem = DriveItemRef.extend({
  id: z.string(),
  name: z.string(),
  remoteItem: DriveItemRef.optional(),
});

function entryOf(raw: unknown, fallbackDriveId?: string): DriveEntry | null {
  const parsed = DriveItem.safeParse(raw);
  if (!parsed.success) return null;
  const item = parsed.data;
  const remote = item.remoteItem;
  const isFolder = Boolean(item.folder ?? remote?.folder);
  const isFile = Boolean(item.file ?? remote?.file);
  // OneNote notebooks and packages have neither file nor folder facets (or have package without file).
  if (!isFolder && (!isFile || item.package)) return null;
  const driveId = remote?.parentReference?.driveId ?? item.parentReference?.driveId ?? fallbackDriveId;
  const itemId = remote?.id ?? item.id;
  if (!driveId || !itemId) return null;
  const size = remote?.size ?? item.size ?? null;
  return {
    id: encodeItemId(driveId, itemId),
    name: item.name,
    kind: isFolder ? 'folder' : 'file',
    size: isFolder ? null : size,
    modifiedAt: remote?.lastModifiedDateTime ?? item.lastModifiedDateTime ?? null,
    thumbnail: !isFolder && PICTURE_EXTENSIONS.has(extensionOf(item.name)),
  };
}

const SearchResponse = z.object({
  value: z.array(
    z.object({
      hitsContainers: z
        .array(
          z.object({
            hits: z.array(z.object({ resource: z.unknown() })).optional(),
            moreResultsAvailable: z.boolean().optional(),
          }),
        )
        .optional(),
    }),
  ),
});

const DownloadItem = z.object({
  id: z.string(),
  name: z.string(),
  size: z.number().int().nonnegative().optional(),
  file: z.record(z.string(), z.unknown()).optional(),
  folder: z.record(z.string(), z.unknown()).optional(),
  package: z.record(z.string(), z.unknown()).optional(),
  '@microsoft.graph.downloadUrl': z.string().optional(),
});

function deduplicate(entries: readonly DriveEntry[]): DriveEntry[] {
  const seen = new Set<string>();
  const result: DriveEntry[] = [];
  for (const entry of entries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    result.push(entry);
  }
  return result;
}

function cursorSignature(access: DriveAccess, { folder, query }: ListRequest, position: string): string {
  if (!access.cursorKey) throw providerFailed();
  return createHmac('sha256', access.cursorKey)
    .update(JSON.stringify([folder, query, position]))
    .digest('base64url');
}

function readCursor(access: DriveAccess, request: ListRequest): string {
  if (!request.cursor) return '';
  const parts = /^([A-Za-z0-9_-]{43})\.(.+)$/s.exec(request.cursor);
  if (!parts) throw providerFailed();
  const signature = parts[1]!;
  const position = parts[2]!;
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(cursorSignature(access, request, position))))
    throw providerFailed();
  return position;
}

export function createMicrosoftOnedriveDrive(
  options: MicrosoftDriveOptions = {},
): BrowsableDrive & ImportableDrive {
  const graphBase = (options.graphUrl ?? MICROSOFT_GRAPH_API).replace(/\/+$/, '');
  const graphOrigin = new URL(graphBase).origin;
  const retries = options.retries ?? DEFAULT_RETRIES;
  const maxRetryWaitMs = options.maxRetryWaitMs ?? DEFAULT_RETRY_WAIT_MS;
  const now = options.now ?? Date.now;

  function checkedGraphUrl(link: string): string {
    if (!URL.canParse(link) || new URL(link).origin !== graphOrigin) throw providerFailed();
    return link;
  }

  async function request(
    access: DriveAccess,
    url: string,
    init: {
      method?: 'GET' | 'POST';
      headers?: Record<string, string>;
      body?: string;
      signal: AbortSignal;
      missing?: number[];
      content?: boolean;
      sendAuth?: boolean;
      /** When the bounded request must finish, so a retry wait never outlives it. */
      deadline?: number;
    },
  ): Promise<Response> {
    const { missing = [404], content = false, sendAuth = true, signal, headers, method, body } = init;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      let response: Response;
      try {
        response = await guardedOAuthFetch(url, {
          method,
          body,
          headers: {
            ...(sendAuth ? { authorization: `Bearer ${access.accessToken}` } : {}),
            ...headers,
          },
          stream: content,
          signal,
        });
      } catch (error) {
        if (signal.aborted) throw error;
        throw providerFailed(error);
      }
      if (response.status === 401 && sendAuth) {
        await response.body?.cancel().catch(() => undefined);
        return access.refused();
      }
      if (RETRY_STATUSES.has(response.status)) {
        const asked = retryAfterMs(response.headers.get('retry-after'), now());
        const waitMs = asked ?? Math.min(1_000 * 2 ** attempt, maxRetryWaitMs);
        await response.body?.cancel().catch(() => undefined);
        // A wait the request deadline would cut short is the provider's failure, not an abort
        // escaping to the caller as an internal error.
        const remaining = init.deadline === undefined ? Infinity : init.deadline - now();
        if (attempt < retries && waitMs <= maxRetryWaitMs && waitMs < remaining) {
          try {
            await delay(waitMs, undefined, { signal });
          } catch (error) {
            if (signal.reason instanceof Error && signal.reason.name === 'TimeoutError')
              throw providerFailed(error);
            throw error;
          }
          continue;
        }
        throw providerFailed();
      }
      if (response.ok || (content && REDIRECT_STATUSES.has(response.status))) return response;
      await response.body?.cancel().catch(() => undefined);
      if (missing.includes(response.status)) throw fileMissing();
      throw providerFailed();
    }
  }

  async function json<T>(
    access: DriveAccess,
    url: string,
    init: {
      method?: 'GET' | 'POST';
      headers?: Record<string, string>;
      body?: string;
      signal: AbortSignal;
      missing?: number[];
    },
  ): Promise<T> {
    const response = await request(access, url, {
      ...init,
      signal: limited(init.signal),
      deadline: now() + API_TIMEOUT_MS,
    });
    let answer: unknown;
    try {
      answer = await response.json();
    } catch (error) {
      throw providerFailed(error);
    }
    // Graph answers are JSON objects; a null or primitive body is a provider failure, not a
    // TypeError thrown while reading its properties.
    if (typeof answer !== 'object' || answer === null) throw providerFailed();
    return answer as T;
  }

  function nextCursor(link: unknown): string | null {
    if (typeof link !== 'string' || !link) return null;
    return `next:${checkedGraphUrl(link)}`;
  }

  async function listItemsPage(
    access: DriveAccess,
    url: string,
    driveId: string | undefined,
    signal: AbortSignal,
    missing: number[] = [403, 404],
  ): Promise<DriveListing> {
    const answer = await json<{ value?: unknown[]; '@odata.nextLink'?: unknown }>(access, url, {
      signal,
      missing,
    });
    // A collection without an array of items is a broken answer, not an empty folder.
    if (!Array.isArray(answer.value)) throw providerFailed();
    const entries = answer.value.flatMap((item) => {
      const entry = entryOf(item, driveId);
      return entry ? [entry] : [];
    });
    return { entries, cursor: nextCursor(answer['@odata.nextLink']) };
  }

  async function listSitesPage(
    access: DriveAccess,
    url: string,
    signal: AbortSignal,
    myDriveWebUrl?: string,
    missing: number[] = [],
  ): Promise<DriveListing> {
    const answer = await json<{ value?: unknown[]; '@odata.nextLink'?: unknown }>(access, url, {
      signal,
      missing,
    });
    if (!Array.isArray(answer.value)) throw providerFailed();
    const entries: DriveEntry[] = [];
    for (const item of answer.value) {
      const parsed = Site.safeParse(item);
      if (!parsed.success || !parsed.data.id) continue;
      const site = parsed.data;
      if (
        myDriveWebUrl &&
        site.webUrl &&
        myDriveWebUrl.toLowerCase().startsWith(`${site.webUrl.replace(/\/+$/, '').toLowerCase()}/`)
      )
        continue;
      entries.push({
        id: encodeSiteId(site.id),
        name: site.displayName?.trim() || site.name?.trim() || site.id,
        kind: 'folder',
        size: null,
        modifiedAt: null,
        thumbnail: false,
      });
    }
    return { entries, cursor: nextCursor(answer['@odata.nextLink']) };
  }

  async function searchSharePointPage(
    access: DriveAccess,
    query: string,
    from: number,
    signal: AbortSignal,
  ): Promise<DriveListing | null> {
    const response = await request(access, `${graphBase}/v1.0/search/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requests: [
          {
            entityTypes: ['driveItem'],
            query: { queryString: query },
            from,
            size: SEARCH_PAGE,
          },
        ],
      }),
      signal: limited(signal),
      deadline: now() + API_TIMEOUT_MS,
      missing: [400, 403, 404, 501],
    }).catch((error: unknown) => {
      if (error instanceof AppError && error.code === 'not_found') return null;
      throw error;
    });
    if (!response) return null;
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      throw providerFailed(error);
    }
    const parsed = SearchResponse.safeParse(body);
    if (!parsed.success) throw providerFailed(parsed.error);
    const container = parsed.data.value[0]?.hitsContainers?.[0];
    const hits = container?.hits ?? [];
    const entries = hits.flatMap((hit) => {
      const entry = entryOf(hit.resource);
      return entry ? [entry] : [];
    });
    const nextFrom = from + hits.length;
    return {
      entries,
      cursor: container?.moreResultsAvailable && hits.length > 0 ? `sp:${nextFrom}` : null,
    };
  }

  async function getContent(
    access: DriveAccess,
    url: string,
    signal: AbortSignal,
    sendAuth: boolean,
    missing: number[],
  ): Promise<Response> {
    for (let hop = 0; ; hop++) {
      const response = await request(access, url, {
        signal,
        missing: sendAuth ? [403, 404] : missing,
        content: true,
        sendAuth,
      });
      if (!REDIRECT_STATUSES.has(response.status)) return response;
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (!location || hop >= DOWNLOAD_REDIRECTS || !URL.canParse(location, url)) throw providerFailed();
      url = new URL(location, url).href;
      // The Bearer token is only for the original Graph request, even on same-origin redirects.
      sendAuth = false;
    }
  }

  async function listFiles(
    access: DriveAccess,
    { folder, query, cursor, signal }: ListRequest,
  ): Promise<DriveListing> {
    const target = parseFolder(folder);
    if (query) {
      const escaped = encodeURIComponent(query.replace(/'/g, "''"));
      if (target.kind === 'drive') {
        const firstUrl = cursor.startsWith('next:')
          ? checkedGraphUrl(cursor.slice(5))
          : `${graphBase}/v1.0/drives/${encodeURIComponent(target.driveId)}/root/search(q='${escaped}')?$select=${ITEM_SELECT}&$top=${PAGE_SIZE}`;
        return gatherListing(
          () => listItemsPage(access, firstUrl, target.driveId, signal),
          (next) => listItemsPage(access, checkedGraphUrl(next.slice(5)), target.driveId, signal),
          { sort: false },
        );
      }
      const oneDriveUrl = `${graphBase}/v1.0/me/drive/root/search(q='${escaped}')?$select=${ITEM_SELECT}&$top=${PAGE_SIZE}`;
      const page = async (position: string): Promise<DriveListing> => {
        if (position.startsWith('sp:')) {
          return (
            (await searchSharePointPage(access, query, Number(position.slice(3)), signal)) ?? {
              entries: [],
              cursor: null,
            }
          );
        }
        const url = position ? checkedGraphUrl(position.slice(5)) : oneDriveUrl;
        try {
          const personal = await listItemsPage(access, url, undefined, signal, [400, 403, 404]);
          return { entries: personal.entries, cursor: personal.cursor ?? 'sp:0' };
        } catch (error) {
          if (error instanceof AppError && error.code === 'not_found') return { entries: [], cursor: 'sp:0' };
          throw error;
        }
      };
      const result = await gatherListing(() => page(cursor), page, { sort: false });
      return { ...result, entries: deduplicate(result.entries) };
    }

    if (target.kind === 'root') {
      let myDrive: z.infer<typeof Drive> | null = null;
      const driveResponse = await request(
        access,
        `${graphBase}/v1.0/me/drive?$select=id,name,driveType,webUrl`,
        {
          signal: limited(signal),
          deadline: now() + API_TIMEOUT_MS,
          missing: [400, 403, 404],
        },
      ).catch((error: unknown) => {
        if (error instanceof AppError && error.code === 'not_found') return null;
        throw error;
      });
      if (driveResponse) {
        try {
          myDrive = Drive.parse(await driveResponse.json());
        } catch (error) {
          throw providerFailed(error);
        }
      }

      const sitesUrl = `${graphBase}/v1.0/sites?search=*&$select=id,displayName,name,webUrl&$top=${PAGE_SIZE}`;
      const firstUrl = cursor ? checkedGraphUrl(cursor.slice(5)) : sitesUrl;
      let sitesResult: DriveListing | null;
      try {
        sitesResult = await gatherListing(
          () => listSitesPage(access, firstUrl, signal, myDrive?.webUrl, cursor ? [] : [400, 403, 404, 501]),
          (next) => listSitesPage(access, checkedGraphUrl(next.slice(5)), signal, myDrive?.webUrl),
          { sort: !cursor },
        );
      } catch (error) {
        if (!(error instanceof AppError && error.code === 'not_found')) throw error;
        // Personal Microsoft accounts and tokens without Sites.Read.All cannot list SharePoint sites.
        sitesResult = null;
      }

      const entries: DriveEntry[] = [];
      if (myDrive && !cursor) {
        entries.push({
          id: encodeDriveId(myDrive.id),
          name: 'OneDrive',
          kind: 'folder',
          size: null,
          modifiedAt: null,
          thumbnail: false,
        });
      }
      if (sitesResult) entries.push(...sitesResult.entries);
      return { entries, cursor: sitesResult?.cursor ?? null };
    }

    if (target.kind === 'site') {
      const firstUrl = cursor.startsWith('next:')
        ? checkedGraphUrl(cursor.slice(5))
        : `${graphBase}/v1.0/sites/${encodeURIComponent(target.siteId)}/drives?$select=id,name,driveType,webUrl`;
      const page = async (url: string): Promise<DriveListing> => {
        const answer = await json<{ value?: unknown[]; '@odata.nextLink'?: unknown }>(access, url, {
          signal,
          missing: [403, 404],
        });
        if (!Array.isArray(answer.value)) throw providerFailed();
        const entries: DriveEntry[] = [];
        for (const item of answer.value) {
          const parsed = Drive.safeParse(item);
          if (!parsed.success || !parsed.data.id) continue;
          entries.push({
            id: encodeDriveId(parsed.data.id),
            name: parsed.data.name?.trim() || 'Documents',
            kind: 'folder',
            size: null,
            modifiedAt: null,
            thumbnail: false,
          });
        }
        return { entries, cursor: nextCursor(answer['@odata.nextLink']) };
      };
      return gatherListing(
        () => page(firstUrl),
        (next) => page(checkedGraphUrl(next.slice(5))),
        { sort: true },
      );
    }

    const driveUrl =
      target.kind === 'drive'
        ? `${graphBase}/v1.0/drives/${encodeURIComponent(target.driveId)}/root/children?$select=${ITEM_SELECT}&$top=${PAGE_SIZE}`
        : `${graphBase}/v1.0/drives/${encodeURIComponent(target.driveId)}/items/${encodeURIComponent(target.itemId)}/children?$select=${ITEM_SELECT}&$top=${PAGE_SIZE}`;
    const firstUrl = cursor.startsWith('next:') ? checkedGraphUrl(cursor.slice(5)) : driveUrl;
    return gatherListing(
      () => listItemsPage(access, firstUrl, target.driveId, signal),
      (next) => listItemsPage(access, checkedGraphUrl(next.slice(5)), target.driveId, signal),
      { sort: true },
    );
  }

  return {
    async list(access, input) {
      const listing = await listFiles(access, { ...input, cursor: readCursor(access, input) });
      if (!listing.cursor) return listing;
      return { ...listing, cursor: `${cursorSignature(access, input, listing.cursor)}.${listing.cursor}` };
    },

    async thumbnail(access, fileId, signal) {
      let driveId: string;
      let itemId: string;
      try {
        ({ driveId, itemId } = parseItemId(fileId));
      } catch {
        return null;
      }
      const thumbUrl = `${graphBase}/v1.0/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/thumbnails/0/medium/content`;
      let response: Response;
      try {
        response = await getContent(access, thumbUrl, limited(signal), true, [403, 404]);
      } catch (error) {
        if (error instanceof AppError && error.code === 'not_found') return null;
        throw error;
      }
      return {
        type: response.headers.get('content-type') || 'image/jpeg',
        body: bodyStream(response),
      };
    },

    async open(access, fileId, exportAs, signal) {
      if (exportAs) throw new AppError('validation_failed', 'drives.exportFormat');
      const { driveId, itemId } = parseItemId(fileId);
      const itemUrl = `${graphBase}/v1.0/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}?$select=id,name,size,file,folder,package,@microsoft.graph.downloadUrl`;
      const parsed = DownloadItem.safeParse(
        await json(access, itemUrl, {
          signal,
          missing: [403, 404],
        }),
      );
      if (!parsed.success) throw providerFailed(parsed.error);
      const item = parsed.data;
      if (!item.file || item.folder || item.package) throw fileMissing();
      const downloadUrl = item['@microsoft.graph.downloadUrl'];
      const contentUrl = `${graphBase}/v1.0/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/content`;
      const response = await getContent(
        access,
        downloadUrl || contentUrl,
        signal,
        !downloadUrl,
        [403, 404, 410],
      );
      const rawLength = response.headers.get('content-length');
      const headerLength = rawLength && /^\d+$/.test(rawLength.trim()) ? Number(rawLength.trim()) : NaN;
      const size =
        item.size ?? (Number.isSafeInteger(headerLength) && headerLength >= 0 ? headerLength : null);
      return {
        name: item.name || 'file',
        size,
        body: bodyStream(response),
      };
    },
  };
}

export const microsoftOnedriveDrive = createMicrosoftOnedriveDrive();
