import { createHash, generateKeyPairSync, verify as verifySignature } from 'node:crypto';
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { readServiceAccountKey } from '@riosoma/connectors/internal/sheets/google.js';
import { ConfigurationError } from '../../configuration-error.js';
import { serviceAccount } from '../../service-account.test-helpers.js';
import {
  GCS_SCOPE,
  GCS_TOKEN_URL,
  GCS_URL,
  gcsStorage,
  objectSignedUrl,
  type GcsSettings,
} from './gcs-storage.js';
import { MissingFile, PART_BYTES, StorageServiceError } from './remote.js';
import type { FileStorage } from './storage.js';

/**
 * The GCS JSON API as the store speaks it: the assertion a service account signs and trades for a
 * token, media and resumable uploads, chunks that resume from the service's own offset after a
 * dropped connection, a 401 carried on past with one fresh token, busy answers retried, ranges,
 * copies, deletes, and V4 signed addresses.  The stand-in keeps objects and sessions in memory and
 * answers the way Google documents, so every refusal and every retry is watched without a network.
 */

const CLIENT_EMAIL = 'riosoma-files@stand-in-project.iam.gserviceaccount.com';
const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const serviceAccountJson = JSON.stringify(
  serviceAccount({
    project_id: 'stand-in-project',
    private_key_id: 'stand-in-key-id',
    private_key: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    client_email: CLIENT_EMAIL,
    token_uri: GCS_TOKEN_URL,
  }),
);
const account = readServiceAccountKey(serviceAccountJson)!;

const CHUNK = 256 * 1024;

const settings: GcsSettings = {
  bucket: 'files',
  prefix: 'riosoma/',
  endpoint: 'https://storage.googleapis.com',
  serviceAccountJson,
};

/** A source that sends `bytes` and then fails, the way a dropped upload does. */
function failing(bytes: number): Readable {
  return Readable.from(
    (async function* () {
      yield Buffer.alloc(bytes, 1);
      throw new Error('The upload was dropped');
    })(),
    { objectMode: false },
  );
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function bytesOf(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

interface Request {
  method: string;
  url: URL;
  range: string | null;
  requestRange: string | null;
  authorization: string | null;
  body: Buffer;
}

/**
 * An in-memory GCS: objects, resumable sessions, and the token exchange.  `behavior` lets a test
 * drop a connection partway through a chunk, refuse one request with 401, or answer one with a
 * busy status, each exactly once.
 */
function standIn(options: { tokens?: string[]; expiresIn?: number; bucket?: string } = {}) {
  const bucket = options.bucket ?? 'files';
  const tokens = options.tokens ?? ['stand-in-token'];
  const expiresIn = options.expiresIn ?? 3_600;
  const objects = new Map<string, Buffer>();
  const sessions = new Map<string, { name: string; bytes: Buffer; committed: number; finished: boolean }>();
  const requests: Request[] = [];
  const assertions: string[] = [];
  let tokenIndex = 0;
  let sessionCount = 0;
  const behavior = {
    dropAfter: null as number | null,
    unauthorized: false,
    busyInit: null as number | null,
    busyChunk: null as number | null,
    rewriteSteps: 1,
  };
  const objectJson = (name: string, size: number) => ({
    kind: 'storage#object',
    name,
    bucket,
    size: String(size),
    contentType: 'application/octet-stream',
  });
  const notFound = (message = 'Not Found') =>
    new Response(JSON.stringify({ error: { code: 404, message, errors: [{ reason: 'notFound' }] } }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  const rangeHeader = (committed: number) => (committed > 0 ? { range: `bytes=0-${committed - 1}` } : {});

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const body = Buffer.from(await new Response(init?.body ?? null).arrayBuffer());
    const range = headers.get('content-range');
    requests.push({
      method,
      url,
      range,
      requestRange: headers.get('range'),
      authorization: headers.get('authorization'),
      body,
    });

    if (url.href === GCS_TOKEN_URL) {
      const form = new URLSearchParams(body.toString('utf8'));
      assertions.push(form.get('assertion') ?? '');
      const token = tokens[Math.min(tokenIndex, tokens.length - 1)]!;
      tokenIndex++;
      return new Response(
        JSON.stringify({ access_token: token, expires_in: expiresIn, token_type: 'Bearer' }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    }

    const upload = /^\/upload\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname);
    const object = /^\/storage\/v1\/b\/([^/]+)\/o\/(.+)$/.exec(url.pathname);
    const rewrite = /^\/storage\/v1\/b\/([^/]+)\/o\/(.+)\/rewriteTo\/b\/([^/]+)\/o\/(.+)$/.exec(url.pathname);

    if (upload && method === 'POST') {
      if (upload[1] !== bucket) return notFound('The specified bucket does not exist.');
      const name = url.searchParams.get('name')!;
      if (url.searchParams.get('uploadType') === 'media') {
        objects.set(name, body);
        return new Response(JSON.stringify(objectJson(name, body.length)), { status: 200 });
      }
      if (behavior.busyInit !== null) {
        const status = behavior.busyInit;
        behavior.busyInit = null;
        return new Response(null, { status });
      }
      const id = `session-${++sessionCount}`;
      sessions.set(id, { name, bytes: Buffer.alloc(0), committed: 0, finished: false });
      const location = `${url.origin}/upload/storage/v1/b/${bucket}/o?uploadType=resumable&name=${encodeURIComponent(name)}&upload_id=${id}`;
      return new Response(null, { status: 200, headers: { location } });
    }

    if (upload && url.searchParams.has('upload_id')) {
      const session = sessions.get(url.searchParams.get('upload_id')!);
      if (!session) return notFound();
      if (method === 'DELETE') {
        sessions.delete(url.searchParams.get('upload_id')!);
        return new Response(null, { status: 204 });
      }
      if (behavior.unauthorized) {
        behavior.unauthorized = false;
        return new Response(JSON.stringify({ error: { code: 401, message: 'Invalid Credentials' } }), {
          status: 401,
        });
      }
      if (/^bytes \*\/(?:\*|\d+)$/.test(range ?? '')) {
        if (session.finished)
          return new Response(JSON.stringify(objectJson(session.name, session.committed)), { status: 200 });
        return new Response(null, { status: 308, headers: rangeHeader(session.committed) });
      }
      if (behavior.busyChunk !== null) {
        const status = behavior.busyChunk;
        behavior.busyChunk = null;
        return new Response(null, { status });
      }
      const data = /^bytes (\d+)-(\d+)\/(\*|\d+)$/.exec(range ?? '');
      if (!data) return new Response(null, { status: 400 });
      const start = Number(data[1]);
      if (
        Number(data[2]) !== start + body.length - 1 ||
        (data[3] === '*' && body.length % CHUNK !== 0) ||
        start > session.committed
      )
        return new Response(null, { status: 400 });
      const remaining = body.subarray(session.committed - start);
      if (behavior.dropAfter !== null) {
        const keep = Math.min(behavior.dropAfter, remaining.length);
        behavior.dropAfter = null;
        session.bytes = Buffer.concat([session.bytes, remaining.subarray(0, keep)]);
        session.committed += keep;
        throw new TypeError('fetch failed');
      }
      session.bytes = Buffer.concat([session.bytes, remaining]);
      session.committed += remaining.length;
      if (data[3] !== '*' && session.committed === Number(data[3])) {
        session.finished = true;
        objects.set(session.name, session.bytes);
        return new Response(JSON.stringify(objectJson(session.name, session.committed)), { status: 200 });
      }
      return new Response(null, { status: 308, headers: rangeHeader(session.committed) });
    }

    if (rewrite && method === 'POST') {
      if (rewrite[1] !== bucket || rewrite[3] !== bucket)
        return notFound('The specified bucket does not exist.');
      const from = decodeURIComponent(rewrite[2]!);
      const to = decodeURIComponent(rewrite[4]!);
      const source = objects.get(from);
      if (!source) return notFound(`No such object: ${bucket}/${from}`);
      if (behavior.rewriteSteps > 1) {
        behavior.rewriteSteps--;
        return new Response(JSON.stringify({ done: false, rewriteToken: `step-${behavior.rewriteSteps}` }), {
          status: 200,
        });
      }
      objects.set(to, source);
      return new Response(JSON.stringify({ done: true, resource: objectJson(to, source.length) }), {
        status: 200,
      });
    }

    if (object && object[1] === bucket) {
      if (behavior.unauthorized) {
        behavior.unauthorized = false;
        return new Response(JSON.stringify({ error: { code: 401, message: 'Invalid Credentials' } }), {
          status: 401,
        });
      }
      const name = decodeURIComponent(object[2]!);
      const stored = objects.get(name);
      if (method === 'DELETE') {
        if (!stored) return notFound(`No such object: ${bucket}/${name}`);
        objects.delete(name);
        return new Response(null, { status: 204 });
      }
      if (!stored && url.searchParams.get('alt') === 'media')
        // The service answers a media download in plain text, not JSON.
        return new Response(`No such object: ${bucket}/${name}`, {
          status: 404,
          headers: { 'content-type': 'text/html; charset=UTF-8' },
        });
      if (!stored) return notFound(`No such object: ${bucket}/${name}`);
      const ask = headers.get('range');
      const match = ask ? /bytes=(\d+)-(\d+)/.exec(ask) : null;
      if (match) {
        const start = Number(match[1]);
        const end = Math.min(Number(match[2]), stored.length - 1);
        return new Response(new Uint8Array(stored.subarray(start, end + 1)), {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/${stored.length}` },
        });
      }
      return new Response(new Uint8Array(stored), { status: 200 });
    }

    return notFound();
  };

  return {
    fetch: fetchImpl,
    objects,
    sessions,
    requests,
    assertions,
    behavior,
    tokensAsked: () => tokenIndex,
  };
}

function storeOf(stand: ReturnType<typeof standIn>, overrides: Partial<GcsSettings> = {}): FileStorage {
  return gcsStorage({ ...settings, ...overrides }, { fetch: stand.fetch, partBytes: CHUNK });
}

describe('service account sign-in', () => {
  it('rejects a plaintext endpoint before requesting a bearer token', () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const token = vi.fn(async () => 'stand-in-token');
    const endpoint = 'http://storage.example.test';
    expect(() => gcsStorage({ ...settings, endpoint }, { fetch })).toThrow('RIOSOMA_FILES_GCS_ENDPOINT');
    expect(() =>
      gcsStorage({ ...settings, endpoint, serviceAccountJson: undefined }, { fetch, token }),
    ).toThrow('RIOSOMA_FILES_GCS_ENDPOINT');
    expect(fetch).not.toHaveBeenCalled();
    expect(token).not.toHaveBeenCalled();
  });

  it('uses a plaintext emulator without a bearer token even if credential sources are present', async () => {
    const stand = standIn();
    const token = vi.fn(async () => 'stand-in-token');
    const storage = gcsStorage(
      { ...settings, endpoint: 'http://storage.example.test', anonymous: true },
      { fetch: stand.fetch, token, partBytes: CHUNK },
    );
    await storage.write('att_file', Readable.from([Buffer.alloc(CHUNK + 1)]));
    expect(
      stand.requests.every((request) => request.url.protocol === 'http:' && !request.authorization),
    ).toBe(true);
    expect(token).not.toHaveBeenCalled();
  });

  it('rejects a plaintext resumable session before sending its bearer token', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(null, { headers: { location: 'http://storage.example.test/upload?upload_id=fixture' } }),
      )
      .mockResolvedValue(new Response(null, { status: 400 }));
    const storage = gcsStorage(settings, { fetch, token: async () => 'stand-in-token', partBytes: CHUNK });

    await expect(storage.write('att_file', Readable.from([Buffer.alloc(CHUNK + 1)]))).rejects.toBeInstanceOf(
      StorageServiceError,
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('signs an assertion with the account key and trades it for a token', async () => {
    const stand = standIn();
    const storage = storeOf(stand);
    await storage.write('att_1', Readable.from([Buffer.from('hello')]));
    expect(stand.assertions).toHaveLength(1);
    const [header, claims, signature] = stand.assertions[0]!.split('.');
    const signed = `${header}.${claims}`;
    expect(
      verifySignature(
        'RSA-SHA256',
        Buffer.from(signed),
        pair.publicKey,
        Buffer.from(signature!, 'base64url'),
      ),
    ).toBe(true);
    expect(JSON.parse(Buffer.from(header!, 'base64url').toString())).toMatchObject({
      alg: 'RS256',
      typ: 'JWT',
      kid: 'stand-in-key-id',
    });
    const parsed = JSON.parse(Buffer.from(claims!, 'base64url').toString());
    expect(parsed).toMatchObject({ iss: CLIENT_EMAIL, scope: GCS_SCOPE, aud: GCS_TOKEN_URL });
    expect(parsed.exp - parsed.iat).toBe(3_600);
    expect(stand.requests[1]!.authorization).toBe('Bearer stand-in-token');
  });

  it('keeps the token until shortly before it expires, and asks again when it is nearly spent', async () => {
    const fresh = standIn();
    const storage = storeOf(fresh);
    await storage.write('att_1', Readable.from([Buffer.from('a')]));
    await storage.write('att_2', Readable.from([Buffer.from('b')]));
    expect(fresh.tokensAsked()).toBe(1);
    // A token that lives only as long as the refresh margin is fetched again every time.
    const nearly = standIn({ expiresIn: 300 });
    const again = storeOf(nearly);
    await again.write('att_1', Readable.from([Buffer.from('a')]));
    await again.write('att_2', Readable.from([Buffer.from('b')]));
    expect(nearly.tokensAsked()).toBe(2);
  });

  it('carries on past a 401 with one fresh token, mid-upload and on a plain call', async () => {
    const stand = standIn({ tokens: ['spent-token', 'fresh-token'] });
    const storage = storeOf(stand);
    stand.behavior.unauthorized = true;
    const bytes = Buffer.alloc(CHUNK * 2 + 100, 7);
    await storage.write('att_1', Readable.from([bytes]));
    expect(stand.tokensAsked()).toBe(2);
    expect(stand.objects.get('riosoma/att_1')!.equals(bytes)).toBe(true);
    const retried = stand.requests.filter((request) => request.range?.startsWith('bytes 0-'));
    expect(retried.at(-1)!.authorization).toBe('Bearer fresh-token');
    stand.behavior.unauthorized = true;
    await storage.delete('att_1');
    expect(stand.tokensAsked()).toBe(3);
    expect(stand.objects.has('riosoma/att_1')).toBe(false);
  });

  it('takes a token from the options instead of signing in, and never signs one when anonymous', async () => {
    const stand = standIn();
    const storage = gcsStorage(
      { ...settings, serviceAccountJson: undefined },
      { fetch: stand.fetch, token: () => Promise.resolve('synthetic-token') },
    );
    await storage.write('att_1', Readable.from([Buffer.from('hello')]));
    expect(stand.requests[0]!.authorization).toBe('Bearer synthetic-token');
    expect(stand.tokensAsked()).toBe(0);
    const anonymous = standIn();
    const open = gcsStorage(
      { ...settings, serviceAccountJson: undefined, anonymous: true },
      { fetch: anonymous.fetch },
    );
    await open.write('att_1', Readable.from([Buffer.from('hello')]));
    expect(anonymous.requests.every((request) => request.authorization === null)).toBe(true);
    expect(anonymous.tokensAsked()).toBe(0);
    expect(
      await open.signedUrl!('att_1', { seconds: 60, type: 'text/plain', disposition: 'inline' }),
    ).toBeNull();
  });

  it('refuses a key that is not a service account key, without echoing it', () => {
    // A key with no private key or email, which the code must refuse.
    // nosemgrep: generic.secrets.security.detected-google-gcm-service-account.detected-google-gcm-service-account
    expect(() => gcsStorage({ ...settings, serviceAccountJson: '{"type":"service_account"}' })).toThrow(
      ConfigurationError,
    );
    expect(() => gcsStorage({ ...settings, serviceAccountJson: undefined })).toThrow(
      'RIOSOMA_FILES_GCS_SERVICE_ACCOUNT_JSON is required',
    );
  });
});

describe('writes and reads', () => {
  it.each([
    { name: 'one byte past a part', part: PART_BYTES, tail: 1, emptyTail: false },
    { name: 'an exact multiple', part: CHUNK, tail: CHUNK, emptyTail: false },
    { name: 'an exact multiple with a zero-length tail', part: CHUNK, tail: CHUNK, emptyTail: true },
  ])('declares the total on the last data chunk for $name', async ({ part, tail, emptyTail }) => {
    const total = part + tail;
    const requests: Array<{ range: string | null; size: number }> = [];
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      if (init?.method === 'POST') {
        return new Response(null, {
          headers: { location: `${GCS_URL}/upload/storage/v1/b/files/o?upload_id=fixture` },
        });
      }
      if (init?.method === 'DELETE') return new Response(null, { status: 499 });
      const range = new Headers(init?.headers).get('content-range');
      const size = (init?.body as Uint8Array).byteLength;
      requests.push({ range, size });
      if (range === `bytes 0-${part - 1}/*` && size === part) {
        return new Response(null, { status: 308, headers: { range: `bytes=0-${part - 1}` } });
      }
      if (range === `bytes ${part}-${total - 1}/${total}` && size === tail) {
        return Response.json({ size: String(total) });
      }
      return Response.json({ error: { errors: [{ reason: 'invalid' }] } }, { status: 400 });
    };
    const storage = gcsStorage(
      { endpoint: GCS_URL, bucket: 'files', prefix: '', anonymous: true },
      { fetch, partBytes: part },
    );
    const bytes = Buffer.alloc(total);
    const source = Readable.from(emptyTail ? [bytes, Buffer.alloc(0)] : [bytes]);

    await expect(storage.write('att_file', source)).resolves.toBeUndefined();
    expect(requests).toEqual([
      { range: `bytes 0-${part - 1}/*`, size: part },
      { range: `bytes ${part}-${total - 1}/${total}`, size: tail },
    ]);
  });

  it('writes a small file in one media request, and a zero-byte file too', async () => {
    const stand = standIn();
    const storage = storeOf(stand);
    await storage.write('att_1', Readable.from([Buffer.from('hello')]));
    expect(stand.requests).toHaveLength(2); // the token, then the upload
    const upload = stand.requests[1]!;
    expect(upload.method).toBe('POST');
    expect(upload.url.searchParams.get('uploadType')).toBe('media');
    expect(upload.url.searchParams.get('name')).toBe('riosoma/att_1');
    expect(upload.body.toString()).toBe('hello');
    expect((await bytesOf(storage.read('att_1'))).toString()).toBe('hello');
    await storage.write('att_empty', Readable.from([]));
    expect(stand.objects.get('riosoma/att_empty')).toEqual(Buffer.alloc(0));
    expect(await bytesOf(storage.read('att_empty'))).toEqual(Buffer.alloc(0));
  });

  it('writes a larger file through a resumable session in chunks that are multiples of 256 KiB', async () => {
    const stand = standIn();
    const storage = storeOf(stand);
    const bytes = Buffer.alloc(CHUNK * 2 + 100, 7);
    await storage.write('att_1', Readable.from([bytes.subarray(0, 50), bytes.subarray(50)]));
    const init = stand.requests.find(
      (request) => request.url.searchParams.get('uploadType') === 'resumable',
    )!;
    expect(init.method).toBe('POST');
    expect(init.url.pathname).toBe('/upload/storage/v1/b/files/o');
    const chunks = stand.requests.filter((request) => request.range);
    expect(chunks.map((request) => request.body.length)).toEqual([CHUNK, CHUNK, 100]);
    expect(chunks[0]!.range).toBe(`bytes 0-${CHUNK - 1}/*`);
    expect(chunks[1]!.range).toBe(`bytes ${CHUNK}-${CHUNK * 2 - 1}/*`);
    expect(chunks[2]!.range).toBe(`bytes ${CHUNK * 2}-${bytes.length - 1}/${bytes.length}`);
    expect(stand.objects.get('riosoma/att_1')!.equals(bytes)).toBe(true);
    expect((await bytesOf(storage.read('att_1'))).equals(bytes)).toBe(true);
  });

  it('resumes a non-final chunk from an aligned offset after the connection drops partway', async () => {
    const stand = standIn();
    const storage = gcsStorage(settings, { fetch: stand.fetch, partBytes: CHUNK * 2 });
    const bytes = Buffer.alloc(CHUNK * 3 + 100, 7);
    stand.behavior.dropAfter = CHUNK + CHUNK / 2;
    await storage.write('att_1', Readable.from([bytes]));
    const status = stand.requests.find((request) => request.range === 'bytes */*')!;
    expect(status.method).toBe('PUT');
    const resumed = stand.requests.filter((request) => request.range === `bytes ${CHUNK}-${CHUNK * 2 - 1}/*`);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.body.length).toBe(CHUNK);
    expect(stand.objects.get('riosoma/att_1')!.equals(bytes)).toBe(true);
  });

  it('checks the total when the final response is lost after GCS finished the upload', async () => {
    const stand = standIn();
    const bytes = Buffer.alloc(CHUNK + 1, 7);
    const finalRange = `bytes ${CHUNK}-${CHUNK}/${bytes.length}`;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const response = await stand.fetch(input, init);
      if (new Headers(init?.headers).get('content-range') === finalRange) {
        await response.body?.cancel();
        throw new TypeError('fetch failed');
      }
      return response;
    };
    const storage = gcsStorage(settings, { fetch, partBytes: CHUNK });

    await storage.write('att_1', Readable.from([bytes]));
    expect(stand.requests.filter((request) => request.range).map((request) => request.range)).toEqual([
      `bytes 0-${CHUNK - 1}/*`,
      finalRange,
      `bytes */${bytes.length}`,
    ]);
    expect(await bytesOf(storage.read('att_1'))).toEqual(bytes);
  });

  it('retries a busy answer with backoff, on the session and on a read', async () => {
    const stand = standIn();
    const storage = storeOf(stand);
    stand.behavior.busyInit = 503;
    stand.behavior.busyChunk = 429;
    const bytes = Buffer.alloc(CHUNK + 5, 3);
    await storage.write('att_1', Readable.from([bytes]));
    expect(stand.objects.get('riosoma/att_1')!.equals(bytes)).toBe(true);
    expect((await bytesOf(storage.read('att_1'))).equals(bytes)).toBe(true);
  });

  it('reads ranges, and a file that is gone reads as missing', async () => {
    const stand = standIn();
    const storage = storeOf(stand);
    const bytes = Buffer.alloc(CHUNK + 500, 9);
    await storage.write('att_1', Readable.from([bytes]));
    for (const [start, end] of [
      [0, 0],
      [CHUNK - 10, CHUNK + 10],
      [bytes.length - 1, bytes.length - 1],
    ] as const) {
      const read = await bytesOf(storage.read('att_1', { start, end }));
      expect(read.equals(bytes.subarray(start, end + 1)), `${start}-${end}`).toBe(true);
    }
    const range = stand.requests.find(
      (request) => request.method === 'GET' && request.requestRange === 'bytes=0-0',
    );
    expect(range).toBeDefined();
    expect(range!.url.searchParams.get('alt')).toBe('media');
    await expect(bytesOf(storage.read('att_gone'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(new MissingFile().code).toBe('ENOENT');
  });

  it('keeps spaces, unicode, and slashes in object names intact', async () => {
    const stand = standIn();
    const storage = storeOf(stand, { prefix: 'dir with spaces/ünïcode/' });
    const bytes = Buffer.from('hello');
    await storage.write('att_1', Readable.from([bytes]));
    const upload = stand.requests.find(
      (request) => request.method === 'POST' && request.url.searchParams.has('uploadType'),
    )!;
    expect(upload.url.searchParams.get('name')).toBe('dir with spaces/ünïcode/att_1');
    expect(upload.url.search).toContain(encodeURIComponent('dir with spaces/ünïcode/att_1'));
    expect((await bytesOf(storage.read('att_1'))).equals(bytes)).toBe(true);
    const read = stand.requests.find((request) => request.method === 'GET')!;
    expect(read.url.pathname).toBe(
      `/storage/v1/b/files/o/${encodeURIComponent('dir with spaces/ünïcode/att_1')}`,
    );
  });

  it('names a missing bucket as a refusal, never as a missing file, and never echoes the key', async () => {
    const stand = standIn({ bucket: 'files' });
    const storage = storeOf(stand, { bucket: 'other-bucket' });
    const failure = await storage.write('att_1', Readable.from([Buffer.from('hello')])).then(
      () => null,
      (error: unknown) => error as StorageServiceError,
    );
    expect(failure).toMatchObject({ status: 404, serviceCode: 'notFound' });
    expect(failure!.message).toBe('File storage answered 404 notFound');
    expect(failure!.message).not.toContain('stand-in');
    expect(failure!.message).not.toContain('PRIVATE');
  });

  it.each([
    { failure: 'refused', status: 403 },
    { failure: 'missing its session address', status: 200 },
  ])('closes a partially consumed stream if initialization is $failure', async ({ status }) => {
    const source = new Readable({
      read() {
        this.push(Buffer.alloc(CHUNK));
      },
    });
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      expect(String(input)).toContain('uploadType=resumable');
      expect(init?.method).toBe('POST');
      return new Response(null, { status });
    });
    const storage = gcsStorage({ ...settings, anonymous: true }, { fetch, partBytes: CHUNK });
    try {
      await expect(storage.write('att_file', source)).rejects.toMatchObject({ status });
      expect(source.destroyed).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      await source[Symbol.asyncDispose]().catch(() => undefined);
    }
  });

  it('sends each full part without reading a second full part from an unknown-size source', async () => {
    const stand = standIn();
    const step = CHUNK / 4;
    let produced = 0;
    const bytes = Buffer.alloc(CHUNK * 2 + step);
    for (let offset = 0; offset < bytes.length; offset += step) {
      bytes.fill(offset / step, offset, offset + step);
    }
    const source = Readable.from(
      (function* () {
        for (let offset = 0; offset < bytes.length; offset += step) {
          produced += step;
          yield bytes.subarray(offset, offset + step);
        }
      })(),
      { highWaterMark: 0 },
    );
    const producedAtRequest: number[] = [];
    const fetch: typeof globalThis.fetch = (input, init) => {
      producedAtRequest.push(produced);
      return stand.fetch(input, init);
    };
    const storage = gcsStorage({ ...settings, anonymous: true }, { fetch, partBytes: CHUNK });

    await storage.write('att_file', source);
    expect(producedAtRequest).toEqual([CHUNK + step, CHUNK + step, bytes.length, bytes.length]);
    expect(stand.objects.get('riosoma/att_file')).toEqual(bytes);
  });

  it('uses the known size to start a resumable session and send non-final parts before reading ahead', async () => {
    const stand = standIn();
    let consumed = 0;
    const bytes = Buffer.alloc(CHUNK * 2, 7);
    const source = Readable.from(
      (function* () {
        for (let offset = 0; offset < bytes.length; offset += CHUNK) {
          consumed += CHUNK;
          yield bytes.subarray(offset, offset + CHUNK);
        }
      })(),
      { highWaterMark: 0 },
    );
    const consumedAtRequest: number[] = [];
    const fetch: typeof globalThis.fetch = (input, init) => {
      consumedAtRequest.push(consumed);
      return stand.fetch(input, init);
    };
    const storage = gcsStorage({ ...settings, anonymous: true }, { fetch, partBytes: CHUNK });

    await storage.write('att_file', source, bytes.length);
    expect(consumedAtRequest).toEqual([0, CHUNK, bytes.length]);
    expect(stand.objects.get('riosoma/att_file')).toEqual(bytes);
  });

  it('closes an unread known-size source if the session address is missing', async () => {
    const read = vi.fn();
    const source = new Readable({ read });
    const storage = gcsStorage(
      { ...settings, anonymous: true },
      { fetch: async () => new Response(), partBytes: CHUNK },
    );
    // Supply bytes on a read so an implementation that reads first can still reach initialization.
    read.mockImplementation(() => source.push(Buffer.alloc(CHUNK)));
    try {
      await expect(storage.write('att_file', source, CHUNK * 2)).rejects.toBeInstanceOf(StorageServiceError);
      expect(read).not.toHaveBeenCalled();
      expect(source.destroyed).toBe(true);
    } finally {
      await source[Symbol.asyncDispose]().catch(() => undefined);
    }
  });

  it.each([-1, 1])(
    'cancels the session if the input differs from the known size by %i byte',
    async (delta) => {
      const stand = standIn();
      const storage = storeOf(stand);
      const size = CHUNK * 2;
      const source = Readable.from([Buffer.alloc(CHUNK), Buffer.alloc(CHUNK + delta)]);

      await expect(storage.write('att_file', source, size)).rejects.toThrow('Upload size does not match');
      expect(stand.objects.has('riosoma/att_file')).toBe(false);
      expect(stand.requests.at(-1)?.method).toBe('DELETE');
      expect(source.destroyed).toBe(true);
    },
  );

  it('cancels the session when the source fails partway, leaving nothing behind', async () => {
    const stand = standIn();
    const storage = storeOf(stand);
    await expect(storage.write('att_1', failing(CHUNK * 2 + 10))).rejects.toThrow('The upload was dropped');
    expect(stand.objects.has('riosoma/att_1')).toBe(false);
    expect(stand.sessions.size).toBe(0);
    expect(stand.requests.some((request) => request.method === 'DELETE')).toBe(true);
  });
});

describe('deletes and copies', () => {
  it('propagates a missing bucket as a storage error so archive copy cannot skip its attachments', async () => {
    const message = 'The specified bucket does not exist.';
    const fetch: typeof globalThis.fetch = async () =>
      Response.json(
        { error: { code: 404, errors: [{ domain: 'global', reason: 'notFound', message }], message } },
        { status: 404 },
      );
    const storage = gcsStorage({ ...settings, bucket: 'missing-bucket', anonymous: true }, { fetch });

    await expect(storage.copy('att_source', 'att_copy')).rejects.toBeInstanceOf(StorageServiceError);
    await expect(bytesOf(storage.read('att_source'))).rejects.toBeInstanceOf(StorageServiceError);
    await expect(storage.delete('att_source')).rejects.toBeInstanceOf(StorageServiceError);
  });

  it('treats the JSON API missing-object message as a missing file', async () => {
    const message = 'No such object: files/riosoma/att_gone';
    const fetch: typeof globalThis.fetch = async () =>
      Response.json(
        { error: { code: 404, errors: [{ domain: 'global', reason: 'notFound', message }], message } },
        { status: 404 },
      );
    const storage = gcsStorage(settings, { fetch, token: async () => 'stand-in-token' });

    await expect(storage.copy('att_gone', 'att_copy')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(bytesOf(storage.read('att_gone'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(storage.delete('att_gone')).resolves.toBeUndefined();
  });

  it('treats the media download missing-object text as a missing file', async () => {
    const plain = (text: string) => async () =>
      new Response(text, { status: 404, headers: { 'content-type': 'text/html; charset=UTF-8' } });
    const storage = gcsStorage(settings, {
      fetch: plain('No such object: files/riosoma/att_gone'),
      token: async () => 'stand-in-token',
    });
    await expect(bytesOf(storage.read('att_gone'))).rejects.toMatchObject({ code: 'ENOENT' });

    const missingBucket = gcsStorage(settings, {
      fetch: plain('The specified bucket does not exist.'),
      token: async () => 'stand-in-token',
    });
    await expect(bytesOf(missingBucket.read('att_gone'))).rejects.toBeInstanceOf(StorageServiceError);
  });

  it('propagates an ambiguous authenticated 404 as a storage error', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: 404, message: 'Not Found', errors: [{ reason: 'notFound' }] } },
          { status: 404 },
        ),
      );
    const storage = gcsStorage(settings, { fetch, token: async () => 'stand-in-token' });

    await expect(storage.copy('att_source', 'att_copy')).rejects.toBeInstanceOf(StorageServiceError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    'checks whether the emulator bucket exists on a generic 404 (%s)',
    async (exists) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(Response.json({ error: { code: 404, message: 'Not Found' } }, { status: 404 }))
        .mockResolvedValueOnce(new Response(null, { status: exists ? 200 : 404 }));
      const storage = gcsStorage({ ...settings, anonymous: true }, { fetch });
      const copy = storage.copy('att_source', 'att_copy');

      if (exists) await expect(copy).rejects.toBeInstanceOf(MissingFile);
      else await expect(copy).rejects.toBeInstanceOf(StorageServiceError);
      expect(fetch).toHaveBeenLastCalledWith(
        new URL(`${GCS_URL}/storage/v1/b/files`),
        expect.objectContaining({ method: 'GET' }),
      );
    },
  );

  it('deletes, and deleting what is already gone is fine', async () => {
    const stand = standIn();
    const storage = storeOf(stand);
    await storage.write('att_1', Readable.from([Buffer.from('hello')]));
    await storage.delete('att_1');
    await storage.delete('att_1');
    expect(stand.objects.size).toBe(0);
  });

  it('copies within the bucket, following a rewrite token, and a copy of something missing reads as missing', async () => {
    const stand = standIn();
    const storage = storeOf(stand);
    const bytes = Buffer.alloc(CHUNK + 3, 4);
    await storage.write('att_1', Readable.from([bytes]));
    stand.behavior.rewriteSteps = 3;
    await storage.copy('att_1', 'att_2');
    const rewrites = stand.requests.filter((request) => request.url.pathname.includes('/rewriteTo/'));
    expect(rewrites).toHaveLength(3);
    expect(rewrites[1]!.url.searchParams.get('rewriteToken')).toBe('step-2');
    expect(stand.objects.get('riosoma/att_2')!.equals(bytes)).toBe(true);
    await expect(storage.copy('att_gone', 'att_3')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('signed addresses', () => {
  const overrides = { type: 'text/plain', disposition: `attachment; filename="r.txt"` };
  const now = new Date('2026-09-28T00:00:00.000Z');

  it('signs a V4 address the account key verifies, with the type and disposition it answers with', () => {
    const url = new URL(
      objectSignedUrl(
        account,
        'https://storage.googleapis.com',
        'files',
        'riosoma/att_1',
        300,
        overrides,
        now,
      ),
    );
    expect(url.origin).toBe('https://storage.googleapis.com');
    expect(url.pathname).toBe('/files/riosoma/att_1');
    expect(url.searchParams.get('X-Goog-Algorithm')).toBe('GOOG4-RSA-SHA256');
    expect(url.searchParams.get('X-Goog-Date')).toBe('20260928T000000Z');
    expect(url.searchParams.get('X-Goog-Expires')).toBe('300');
    expect(url.searchParams.get('X-Goog-SignedHeaders')).toBe('host');
    expect(url.searchParams.get('X-Goog-Credential')).toBe(
      `${CLIENT_EMAIL}/20260928/auto/storage/goog4_request`,
    );
    expect(url.searchParams.get('response-content-type')).toBe(overrides.type);
    expect(url.searchParams.get('response-content-disposition')).toBe(overrides.disposition);
    // The canonical request, rebuilt from the address, signed independently.
    const query = [...url.searchParams.entries()]
      .filter(([name]) => name !== 'X-Goog-Signature')
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
      .join('&');
    const canonical = ['GET', url.pathname, query, `host:${url.host}`, '', 'host', 'UNSIGNED-PAYLOAD'].join(
      '\n',
    );
    const toSign = [
      'GOOG4-RSA-SHA256',
      '20260928T000000Z',
      '20260928/auto/storage/goog4_request',
      createHash('sha256').update(canonical).digest('hex'),
    ].join('\n');
    expect(
      verifySignature(
        'RSA-SHA256',
        Buffer.from(toSign),
        pair.publicKey,
        Buffer.from(url.searchParams.get('X-Goog-Signature')!, 'hex'),
      ),
    ).toBe(true);
  });

  it('encodes spaces, unicode, and slashes in the signed path', () => {
    const url = new URL(
      objectSignedUrl(
        account,
        'https://storage.googleapis.com',
        'files',
        'dir with spaces/ünïcode/att_1',
        60,
        overrides,
        now,
      ),
    );
    expect(url.pathname).toBe('/files/dir%20with%20spaces/%C3%BCn%C3%AFcode/att_1');
  });

  it('signs through the store with the prefix and key it was given', async () => {
    const stand = standIn();
    const storage = storeOf(stand);
    const url = await storage.signedUrl!('att_1', { seconds: 120, ...overrides });
    expect(url).toContain('/files/riosoma/att_1?');
    expect(url).toContain('X-Goog-Expires=120');
  });
});

describe('token refresh races and retry budget', () => {
  it('reports a JSON null error body as a refusal, never a TypeError', async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.href === GCS_TOKEN_URL)
        return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
      return new Response('null', { status: 400, headers: { 'content-type': 'application/json' } });
    };
    const storage = gcsStorage(settings, { fetch: fetchImpl });
    await expect(storage.write('att_null', Readable.from([Buffer.from('hi')]))).rejects.toBeInstanceOf(
      StorageServiceError,
    );
  });

  it('shares one forced token refresh among requests that used the same rejected grant', async () => {
    const writes = 8;
    const allRejected = deferred();
    const grantReady = deferred();
    let oldRequests = 0;
    let exchanges = 0;
    const fetch: typeof globalThis.fetch = async (resource, init) => {
      const url = new URL(resource instanceof Request ? resource.url : String(resource));
      if (url.href === GCS_TOKEN_URL) {
        const exchange = ++exchanges;
        if (exchange > 1) await grantReady.promise;
        return Response.json({
          access_token: exchange === 1 ? 'expired-fixture' : 'fresh-fixture',
          expires_in: 3600,
        });
      }
      const auth = new Headers(init?.headers).get('authorization');
      if (url.searchParams.get('name') !== 'riosoma/seed' && auth === 'Bearer expired-fixture') {
        oldRequests++;
        if (oldRequests === writes) allRejected.resolve();
        await allRejected.promise;
        return new Response(null, { status: 401 });
      }
      return new Response(null, { status: 200 });
    };
    const storage = gcsStorage(settings, { fetch });
    await storage.write('seed', Readable.from([Buffer.from('seed')]));
    const pending = Promise.all(
      Array.from({ length: writes }, (_, index) => {
        return storage.write(`part_${index}`, Readable.from([Buffer.from('fixture')]));
      }),
    );
    await allRejected.promise;
    await setImmediate();
    grantReady.resolve();
    await pending;
    expect(exchanges).toBe(2);
  });

  it.each(['pending', 'finished'])(
    'keeps the newer grant when an older request gets a 401 with the refresh %s',
    async (refresh) => {
      const oldRequest = deferred();
      const rejectOld = deferred();
      const refreshStarted = deferred();
      const refreshResponse = deferred<Response>();
      let exchanges = 0;
      const authorizations: string[] = [];
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const url = new URL(String(input));
        if (url.href === GCS_TOKEN_URL) {
          switch (++exchanges) {
            case 1:
              return Response.json({ access_token: 'old', expires_in: 60 });
            case 2:
              refreshStarted.resolve();
              return refreshResponse.promise;
            default:
              return Response.json({ access_token: 'extra', expires_in: 3600 });
          }
        }
        const name = url.searchParams.get('name');
        const auth = new Headers(init?.headers).get('authorization')!;
        if (name === 'riosoma/att_old' && auth === 'Bearer old') {
          oldRequest.resolve();
          await rejectOld.promise;
          return new Response(null, { status: 401 });
        }
        authorizations.push(auth);
        return new Response(null, { status: 200 });
      };
      const storage = gcsStorage(settings, { fetch });
      const write = (key: string) => storage.write(key, Readable.from([Buffer.from(key)]));
      const old = write('att_old');
      await oldRequest.promise;
      // The old grant is already within the refresh margin, so another request starts a refresh.
      const newer = write('att_new');
      await refreshStarted.promise;
      const provideGrant = () =>
        refreshResponse.resolve(Response.json({ access_token: 'new', expires_in: 3600 }));
      if (refresh === 'finished') {
        provideGrant();
        await newer;
      }
      rejectOld.resolve();
      await setImmediate();
      provideGrant();
      await Promise.all([old, newer]);
      await write('att_later');
      expect(exchanges).toBe(2);
      expect(authorizations).toEqual(['Bearer new', 'Bearer new', 'Bearer new']);
    },
  );

  it('carries a dropped-chunk status probe past a 401 with one fresh token', async () => {
    let tokenCalls = 0;
    let droppedOnce = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      const auth = headers.get('authorization');
      if (url.href === GCS_TOKEN_URL) {
        tokenCalls++;
        return new Response(JSON.stringify({ access_token: `token-${tokenCalls}`, expires_in: 3600 }), {
          status: 200,
        });
      }
      if (method === 'POST' && url.searchParams.get('uploadType') === 'resumable')
        return new Response(null, {
          status: 200,
          headers: { location: 'https://storage.googleapis.com/upload/storage/v1/b/files/o?upload_id=s1' },
        });
      if (method === 'DELETE') return new Response(null, { status: 204 });
      const range = headers.get('content-range');
      if (range?.startsWith('bytes 0-') && !droppedOnce) {
        droppedOnce = true;
        throw new TypeError('fetch failed');
      }
      if (range === 'bytes */*' && auth === 'Bearer token-1')
        return new Response(JSON.stringify({ error: { code: 401, status: 'UNAUTHENTICATED' } }), {
          status: 401,
        });
      if (range === 'bytes */*') return new Response(null, { status: 308 });
      if (range === `bytes ${CHUNK}-${CHUNK + 9}/${CHUNK + 10}`) return new Response('{}', { status: 200 });
      return new Response(null, { status: 308, headers: { range: `bytes=0-${CHUNK - 1}` } });
    };
    const storage = gcsStorage(settings, { fetch: fetchImpl, partBytes: CHUNK });
    await expect(
      storage.write('att_drop_401', Readable.from([Buffer.alloc(CHUNK + 10, 1)])),
    ).resolves.toBeUndefined();
  });

  it('spends retry budget only on retryable failures, not on a 401 refresh or advancing 308', async () => {
    let tokenCalls = 0;
    let putCalls = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      if (url.href === GCS_TOKEN_URL) {
        tokenCalls++;
        return new Response(JSON.stringify({ access_token: `token-${tokenCalls}`, expires_in: 3600 }), {
          status: 200,
        });
      }
      if (method === 'POST' && url.searchParams.get('uploadType') === 'resumable')
        return new Response(null, {
          status: 200,
          headers: { location: 'https://storage.googleapis.com/upload/storage/v1/b/files/o?upload_id=s1' },
        });
      if (method === 'DELETE') return new Response(null, { status: 204 });
      const range = headers.get('content-range');
      if (range?.startsWith('bytes 0-')) {
        putCalls++;
        // 1st: 401 (auth refresh); 2nd & 3rd: 503 (two transient retries); 4th: success.
        if (putCalls === 1) return new Response('{}', { status: 401 });
        if (putCalls === 2 || putCalls === 3) return new Response('{}', { status: 503 });
        return new Response(null, { status: 308, headers: { range: `bytes=0-${CHUNK - 1}` } });
      }
      if (range === `bytes ${CHUNK}-${CHUNK + 9}/${CHUNK + 10}`) return new Response('{}', { status: 200 });
      return new Response(null, { status: 400 });
    };
    const storage = gcsStorage(settings, { fetch: fetchImpl, partBytes: CHUNK });
    await expect(
      storage.write('att_retry_budget', Readable.from([Buffer.alloc(CHUNK + 10, 1)])),
    ).resolves.toBeUndefined();
  });
});

describe('signed addresses through a path-prefixed endpoint', () => {
  const overrides = { type: 'text/plain', disposition: 'inline' };
  const now = new Date('2026-09-28T00:00:00.000Z');

  it('signs the canonical path with the endpoint prefix the request actually uses', () => {
    const endpoint = 'https://storage.example.test/gateway';
    const url = new URL(objectSignedUrl(account, endpoint, 'files', 'riosoma/att_1', 300, overrides, now));
    expect(url.pathname).toBe('/gateway/files/riosoma/att_1');
    // Rebuild the canonical request from the address and verify the signature over the prefixed path.
    const query = [...url.searchParams.entries()]
      .filter(([name]) => name !== 'X-Goog-Signature')
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
      .join('&');
    const canonical = ['GET', url.pathname, query, `host:${url.host}`, '', 'host', 'UNSIGNED-PAYLOAD'].join(
      '\n',
    );
    const toSign = [
      'GOOG4-RSA-SHA256',
      '20260928T000000Z',
      '20260928/auto/storage/goog4_request',
      createHash('sha256').update(canonical).digest('hex'),
    ].join('\n');
    expect(
      verifySignature(
        'RSA-SHA256',
        Buffer.from(toSign),
        pair.publicKey,
        Buffer.from(url.searchParams.get('X-Goog-Signature')!, 'hex'),
      ),
    ).toBe(true);
  });
});
