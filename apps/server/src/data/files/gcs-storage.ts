import { createHash, sign } from 'node:crypto';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import {
  googleProblem,
  readServiceAccountKey,
  serviceAccountAssertion,
  type GoogleProblem,
  type ServiceAccountKey,
} from '@riosoma/connectors/internal/sheets/google.js';
import { strictEncode } from '@riosoma/connectors/s3';
import { ConfigurationError } from '../../configuration-error.js';
import type { FileStorage, SignedUrlOptions } from './storage.js';
import {
  answerText,
  checkedKey,
  lazyDownload,
  MissingFile,
  PART_BYTES,
  REQUEST_TIMEOUT_MS,
  RETRIED,
  StorageServiceError,
  withRetries,
  type RemoteOptions,
} from './remote.js';

/**
 * Attachments in a Google Cloud Storage bucket, through the JSON API.  A service account signs an
 * assertion with its own RSA key and trades it for an access token, which is kept until shortly
 * before it expires; Node's crypto does the signing, so no client library is needed.  Small files
 * go up in one request, and larger ones through a resumable session with one reusable part buffer.
 * The final data chunk declares the total, and earlier chunks are multiples of 256 KiB.  A chunk
 * whose connection drops resumes from the persisted offset or an earlier aligned offset.  An
 * upload that fails partway is canceled.  An emulator takes unauthenticated requests with `anonymous`.
 */

export interface GcsSettings {
  bucket: string;
  /** Put before every object name, such as `riosoma/`, or empty */
  prefix: string;
  /** The JSON API's address, such as `https://storage.googleapis.com` */
  endpoint: string;
  /** The service account's whole JSON key, or absent when `anonymous` is on */
  serviceAccountJson?: string;
  /** Skip sign-in entirely, for an emulator such as fake-gcs-server; never for real Google */
  anonymous?: boolean;
}

/** The JSON API's own address, and the address assertions are traded at. */
export const GCS_URL = 'https://storage.googleapis.com';
export const GCS_TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** The only scope asked for: reading, writing, and deleting objects, and nothing else. */
export const GCS_SCOPE = 'https://www.googleapis.com/auth/devstorage.read_write';

/** How much earlier a token is fetched again than its expiry. */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

/** How long a token lasts when the service doesn't say: the hour Google hands out. */
const DEFAULT_LIFETIME_MS = 3_600_000;

const CHUNK_ALIGNMENT = 256 * 1024;

/** A token and the moment it stops working, in milliseconds since the epoch. */
interface Grant {
  value: string;
  expiresAt: number;
}

async function responseProblem(response: Response): Promise<GoogleProblem> {
  const text = await answerText(response);
  const problem = googleProblem(Buffer.from(text));
  if (problem.status || problem.reason || problem.message) return problem;
  // A media download answers in plain text, such as "No such object: bucket/name", not JSON.
  const line = text.split('\n', 1)[0]!.replace(/\s+/g, ' ').trim();
  return { ...problem, message: line.length > 300 ? `${line.slice(0, 300)}…` : line };
}

function storageError(response: Response, problem: GoogleProblem): StorageServiceError {
  return new StorageServiceError(response.status, problem.reason || problem.status || null);
}

/** How many bytes the service holds, from the `Range` header a resumable answer carries. */
function rangeHave(response: Response): number {
  const match = /bytes=(\d+)-(\d+)/.exec(response.headers.get('range') ?? '');
  return match ? Number(match[2]) + 1 : 0;
}

/** A full part with an unknown total waits only until the next nonempty source chunk or EOF. */
async function* uploadParts(source: Readable, partBytes: number, size?: number) {
  const part = Buffer.allocUnsafe(Math.min(partBytes, size ?? partBytes));
  let received = 0;
  let length = 0;
  for await (const value of source) {
    const bytes = value instanceof Uint8Array ? value : Buffer.from(value as Uint8Array);
    received += bytes.length;
    if (size !== undefined && received > size) throw new Error('Upload size does not match the stream');
    for (let offset = 0; ;) {
      if (length === partBytes && (offset < bytes.length || (size !== undefined && received < size))) {
        yield { body: part, final: false };
        length = 0;
      }
      if (offset === bytes.length) break;
      const count = Math.min(partBytes - length, bytes.length - offset);
      part.set(bytes.subarray(offset, offset + count), length);
      length += count;
      offset += count;
    }
  }
  if (size !== undefined && received !== size) throw new Error('Upload size does not match the stream');
  yield { body: part.subarray(0, length), final: true };
}

/**
 * A read-only V4 signed address for one object, which Google accepts until `seconds` pass.  The
 * browser gets the content type and disposition Riosoma would have sent itself.
 */
export function objectSignedUrl(
  account: ServiceAccountKey,
  endpoint: string,
  bucket: string,
  object: string,
  seconds: number,
  overrides: { type: string; disposition: string },
  now: Date,
): string {
  const url = new URL(endpoint);
  const googDate = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
  const scope = `${googDate.slice(0, 8)}/auto/storage/goog4_request`;
  const query: Record<string, string> = {
    'X-Goog-Algorithm': 'GOOG4-RSA-SHA256',
    'X-Goog-Credential': `${account.clientEmail}/${scope}`,
    'X-Goog-Date': googDate,
    'X-Goog-Expires': String(seconds),
    'X-Goog-SignedHeaders': 'host',
    'response-content-type': overrides.type,
    'response-content-disposition': overrides.disposition,
  };
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((name) => `${strictEncode(name)}=${strictEncode(query[name]!)}`)
    .join('&');
  const path = `/${bucket}/${object.split('/').map(strictEncode).join('/')}`;
  // The request path carries any endpoint prefix, so the canonical URI must carry it too.
  const canonicalPath = `${url.pathname.replace(/\/+$/, '')}${path}`;
  const canonical = [
    'GET',
    canonicalPath,
    canonicalQuery,
    `host:${url.host}`,
    '',
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const toSign = [
    'GOOG4-RSA-SHA256',
    googDate,
    scope,
    createHash('sha256').update(canonical, 'utf8').digest('hex'),
  ].join('\n');
  const signature = sign('RSA-SHA256', Buffer.from(toSign, 'utf8'), account.privateKey).toString('hex');
  return `${endpoint.replace(/\/+$/, '')}${path}?${canonicalQuery}&X-Goog-Signature=${signature}`;
}

interface Call {
  headers?: Record<string, string>;
  body?: Buffer;
  /** The statuses that mean it worked */
  ok?: readonly number[];
  /** How to handle a confirmed missing object on an object request */
  missingFile?: 'throw' | 'ignore';
}

export function gcsStorage(settings: GcsSettings, options: RemoteOptions = {}): FileStorage {
  const send = options.fetch ?? fetch;
  const partBytes = options.partBytes ?? PART_BYTES;
  if (partBytes < CHUNK_ALIGNMENT || partBytes % CHUNK_ALIGNMENT !== 0)
    throw new RangeError('GCS part size must be a positive multiple of 256 KiB');
  const endpoint = new URL(settings.endpoint);
  if (endpoint.protocol !== 'https:' && !(settings.anonymous === true && endpoint.protocol === 'http:'))
    throw new ConfigurationError('RIOSOMA_FILES_GCS_ENDPOINT', 'gcsHttps');
  const account = settings.serviceAccountJson ? readServiceAccountKey(settings.serviceAccountJson) : null;
  if (settings.serviceAccountJson && !account)
    throw new ConfigurationError(
      'RIOSOMA_FILES_GCS_SERVICE_ACCOUNT_JSON',
      'invalid',
      'is not a service account key',
    );
  if (!settings.anonymous && !account && !options.token)
    throw new ConfigurationError('RIOSOMA_FILES_GCS_SERVICE_ACCOUNT_JSON', 'requiredGcs');
  const base = settings.endpoint.replace(/\/+$/, '');

  // One exchange at a time, whether the cached grant is near expiry or a request gets a 401.
  let current: Grant | null = null;
  let pending: Promise<Grant> | null = null;
  async function fetchGrant(): Promise<Grant> {
    if (options.token) return { value: await options.token(), expiresAt: Infinity };
    const assertion = serviceAccountAssertion(
      account!,
      GCS_SCOPE,
      GCS_TOKEN_URL,
      Math.floor(Date.now() / 1_000),
    );
    const response = await withRetries(() =>
      send(GCS_TOKEN_URL, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }).toString(),
        signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
      }),
    );
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new StorageServiceError(response.status, null);
    }
    let answer: Record<string, unknown> = {};
    try {
      answer = JSON.parse(await answerText(response)) as Record<string, unknown>;
    } catch {
      // An answer that isn't JSON carries no token, which the check below reports.
    }
    const value = typeof answer.access_token === 'string' ? answer.access_token : '';
    if (!value) throw new StorageServiceError(200, 'no_token');
    const seconds = Number(answer.expires_in);
    const lifetime = Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : DEFAULT_LIFETIME_MS;
    return { value, expiresAt: Date.now() + lifetime };
  }
  async function grantFor(rejected?: Grant): Promise<Grant | null> {
    if (settings.anonymous) return null;
    if (rejected) {
      if (current === rejected) current = null;
      else if (current && current.expiresAt > Date.now()) return current;
    } else if (!options.token && current && current.expiresAt - REFRESH_MARGIN_MS > Date.now()) {
      return current;
    }
    pending ??= fetchGrant()
      .then((grant) => (current = grant))
      .finally(() => {
        pending = null;
      });
    return pending;
  }

  const bucketPath = `/storage/v1/b/${encodeURIComponent(settings.bucket)}`;
  const objectName = (key: string) => `${settings.prefix}${checkedKey(key)}`;
  const objectUrl = (key: string) => new URL(`${base}${bucketPath}/o/${encodeURIComponent(objectName(key))}`);
  const uploadUrl = (key: string, uploadType: string) =>
    new URL(
      `${base}/upload${bucketPath}/o?uploadType=${uploadType}&name=${encodeURIComponent(objectName(key))}`,
    );

  async function isMissingObject({ reason, message }: GoogleProblem): Promise<boolean> {
    if (reason === 'NoSuchBucket' || /^(The specified bucket does not exist|No such bucket)\b/i.test(message))
      return false;
    if (reason === 'NoSuchKey' || /^No such object:/i.test(message)) return true;
    if (!settings.anonymous || (message && message !== 'Not Found')) return false;
    // fake-gcs-server can give both kinds of 404 the same body.  Check the bucket on that path.
    const bucket = await call('GET', new URL(`${base}${bucketPath}`), { ok: [200, 404] });
    await bucket.body?.cancel();
    return bucket.status === 200;
  }

  async function call(
    method: string,
    url: URL,
    { headers = {}, body, ok = [200], missingFile }: Call,
  ): Promise<Response> {
    let refreshed = false;
    // The grant is fetched outside withRetries so its own retry loop is never nested in another.
    let grant = await grantFor();
    for (;;) {
      const response = await withRetries(async () => {
        const sent: Record<string, string> = { ...headers };
        if (grant) sent.authorization = `Bearer ${grant.value}`;
        const signal =
          options.timeoutMs !== undefined
            ? AbortSignal.timeout(options.timeoutMs)
            : body
              ? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
              : undefined;
        return send(url, {
          method,
          redirect: 'manual',
          headers: sent,
          ...(body ? { body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength) } : {}),
          ...(signal ? { signal } : {}),
        });
      });
      if (response.status === 401 && grant && !refreshed) {
        refreshed = true;
        await response.body?.cancel();
        grant = await grantFor(grant);
        continue;
      }
      if (ok.includes(response.status)) return response;
      const problem = await responseProblem(response);
      if (response.status === 404 && missingFile && (await isMissingObject(problem))) {
        if (missingFile === 'ignore') return response;
        throw new MissingFile();
      }
      throw storageError(response, problem);
    }
  }

  async function done(response: Promise<Response>): Promise<void> {
    await (await response).body?.cancel();
  }

  /** A PUT to the upload session, with the token and the time limit every request with a body gets. */
  function sessionPut(session: URL, range: string, body: Buffer, grant: Grant | null): Promise<Response> {
    const headers: Record<string, string> = { 'content-range': range };
    if (grant) headers.authorization = `Bearer ${grant.value}`;
    const signal =
      options.timeoutMs !== undefined
        ? AbortSignal.timeout(options.timeoutMs)
        : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    return send(session, {
      method: 'PUT',
      redirect: 'manual',
      headers,
      body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
      signal,
    });
  }

  /** How many bytes the service holds of the session, asked with an empty status range. */
  async function committed(session: URL, total: number | undefined): Promise<number> {
    let refreshed = false;
    let grant = await grantFor();
    for (;;) {
      const response = await withRetries(() =>
        sessionPut(session, `bytes */${total ?? '*'}`, Buffer.alloc(0), grant),
      );
      if (response.status === 401 && grant && !refreshed) {
        refreshed = true;
        await response.body?.cancel();
        grant = await grantFor(grant);
        continue;
      }
      if (response.status === 200 || response.status === 201) {
        await response.body?.cancel();
        return Infinity;
      }
      if (response.status === 308) {
        const have = rangeHave(response);
        await response.body?.cancel();
        return have;
      }
      throw storageError(response, await responseProblem(response));
    }
  }

  /**
   * One chunk of a resumable upload.  When retrying a non-final chunk, round the confirmed offset
   * down so the request stays aligned.  GCS ignores any bytes it has already persisted.
   */
  async function sendChunk(session: URL, chunk: Buffer, start: number, total?: number): Promise<void> {
    const end = start + chunk.length - 1;
    let confirmed = start;
    let refreshed = false;
    let retryGrant: Grant | null = null;
    // Only retryable failures spend the budget; a 401 refresh or an advancing 308 never does.
    let tries = 0;
    for (;;) {
      const offset =
        total === undefined
          ? start + Math.floor((confirmed - start) / CHUNK_ALIGNMENT) * CHUNK_ALIGNMENT
          : confirmed;
      const grant = retryGrant ?? (await grantFor());
      retryGrant = null;
      let response: Response;
      try {
        response = await sessionPut(
          session,
          `bytes ${offset}-${end}/${total ?? '*'}`,
          chunk.subarray(offset - start),
          grant,
        );
      } catch (error) {
        if (tries >= 2 || (error instanceof Error && error.name === 'TimeoutError')) throw error;
        await delay(250 * 4 ** tries);
        tries++;
        // The connection may have dropped after the service kept part of the chunk.
        const have = await committed(session, total);
        if (have === Infinity || (total === undefined && have > end)) return;
        if (have <= end) confirmed = Math.max(confirmed, have);
        continue;
      }
      if (response.status === 308) {
        const have = rangeHave(response);
        await response.body?.cancel();
        if (total === undefined && have > end) return;
        if (have <= confirmed || have > end) {
          if (tries >= 2) throw new StorageServiceError(308, null);
          await delay(250 * 4 ** tries);
          tries++;
        } else confirmed = have;
        continue;
      }
      if (response.status === 200 || response.status === 201) {
        await response.body?.cancel();
        return;
      }
      if (response.status === 401 && grant && !refreshed) {
        refreshed = true;
        await response.body?.cancel();
        retryGrant = await grantFor(grant);
        continue;
      }
      if (RETRIED.has(response.status) && tries < 2) {
        await response.body?.cancel();
        await delay(250 * 4 ** tries);
        tries++;
        continue;
      }
      throw storageError(response, await responseProblem(response));
    }
  }

  return {
    async write(key, source, size) {
      const parts = uploadParts(source, partBytes, size);
      let session: URL | undefined;
      try {
        if (size !== undefined && (!Number.isSafeInteger(size) || size < 0))
          throw new RangeError('Invalid upload size');
        const first = size !== undefined && size > partBytes ? undefined : await parts.next();
        if (first && !first.done && first.value.final) {
          await done(
            call('POST', uploadUrl(key, 'media'), {
              headers: { 'content-type': 'application/octet-stream' },
              body: first.value.body,
            }),
          );
          return;
        }
        const url = uploadUrl(key, 'resumable');
        const init = await call('POST', url, {
          headers: {
            'content-type': 'application/json',
            'x-upload-content-type': 'application/octet-stream',
          },
          body: Buffer.from('{}', 'utf8'),
        });
        const location = init.headers.get('location');
        await init.body?.cancel();
        if (!location || !URL.canParse(location, url.href)) throw new StorageServiceError(init.status, null);
        const address = new URL(location, url);
        if (address.protocol !== 'https:' && !(settings.anonymous === true && address.protocol === 'http:'))
          throw new StorageServiceError(init.status, 'InvalidSessionProtocol');
        session = address;
        let start = 0;
        for (let next = first ?? (await parts.next()); !next.done; next = await parts.next()) {
          const { body, final } = next.value;
          await sendChunk(session, body, start, final ? start + body.length : undefined);
          start += body.length;
        }
        session = undefined;
      } finally {
        await parts.return(undefined).catch(() => undefined);
        if (!source.readableEnded && !source.destroyed) source.destroy();
        if (session) await done(call('DELETE', session, { ok: [200, 204, 404, 499] })).catch(() => undefined);
      }
    },
    read(key, range) {
      const url = objectUrl(key);
      url.searchParams.set('alt', 'media');
      return lazyDownload(() =>
        call('GET', url, {
          headers: range ? { range: `bytes=${range.start}-${range.end}` } : {},
          ok: [200, 206],
          missingFile: 'throw',
        }),
      );
    },
    async delete(key) {
      await done(call('DELETE', objectUrl(key), { ok: [200, 204], missingFile: 'ignore' }));
    },
    async copy(from, to) {
      const url = new URL(
        `${objectUrl(from).href}/rewriteTo/b/${encodeURIComponent(settings.bucket)}/o/${encodeURIComponent(objectName(to))}`,
      );
      // One call rewrites a small object whole; a large one answers with a token to carry on with.
      for (let tries = 0; ; tries++) {
        const response = await call('POST', url, { missingFile: 'throw' });
        const answer = (await response.json()) as { done?: boolean; rewriteToken?: string };
        if (answer.done) return;
        if (!answer.rewriteToken || tries >= 10_000) throw new StorageServiceError(200, 'CopyPending');
        url.searchParams.set('rewriteToken', answer.rewriteToken);
      }
    },
    signedUrl(key, { seconds, type, disposition }: SignedUrlOptions) {
      if (!account) return Promise.resolve(null);
      return Promise.resolve(
        objectSignedUrl(
          account,
          base,
          settings.bucket,
          objectName(key),
          seconds,
          { type, disposition },
          new Date(),
        ),
      );
    },
  };
}
