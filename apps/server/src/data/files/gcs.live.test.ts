/**
 * Google Cloud Storage against the real service.  It runs only when both of these are set, and
 * skips otherwise:
 *
 * - `RIOSOMA_TEST_GCS_BUCKET`, a bucket the service account may read, write, and delete objects in
 * - `RIOSOMA_TEST_GOOGLE_SA_KEY`, a service account's whole JSON key with the Storage Object User
 *   role on that bucket (see `test/google-live.ts`)
 *
 * The suite writes objects of its own under a `rio_test_` prefix, reads them back whole and in
 * ranges, copies one, and deletes every object it made, leaving the bucket as it was.  Nothing
 * here prints the key or a token: a failure quotes the service's own status and code, never the
 * request that carried the assertion.
 */
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { liveGoogleKey, TEST_PREFIX } from '../../test/google-live.js';
import { GCS_URL, gcsStorage, type GcsSettings } from './gcs-storage.js';
import type { FileStorage } from './storage.js';

const bucket = process.env.RIOSOMA_TEST_GCS_BUCKET?.trim() || undefined;
const keyJson = liveGoogleKey();

async function bytesOf(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

describe.skipIf(!bucket || !keyJson)('Google Cloud Storage against the real service', () => {
  const prefix = `${TEST_PREFIX}${randomBytes(4).toString('hex')}/`;
  const settings: GcsSettings = {
    bucket: bucket!,
    prefix,
    endpoint: GCS_URL,
    serviceAccountJson: keyJson!,
  };
  // A chunk of 256 KiB keeps the resumable path's transfer small while still spanning chunks.
  // The store is made in beforeAll so a skipped suite never reads the absent key.
  let storage: FileStorage;
  beforeAll(() => {
    storage = gcsStorage(settings, { partBytes: 256 * 1024 });
  });
  const made: Array<{ store: FileStorage; key: string }> = [];
  const write = async (store: FileStorage, key: string, bytes: Buffer) => {
    made.push({ store, key });
    await store.write(key, Readable.from([bytes]));
  };

  afterAll(async () => {
    for (const { store, key } of made) await store.delete(key).catch(() => undefined);
  });

  it('writes, reads, ranges, copies, and deletes an object', async () => {
    const key = `att_${randomBytes(4).toString('hex')}`;
    const bytes = randomBytes(5000);
    await write(storage, key, bytes);
    expect((await bytesOf(storage.read(key))).equals(bytes)).toBe(true);
    const part = await bytesOf(storage.read(key, { start: 10, end: 19 }));
    expect(part.equals(bytes.subarray(10, 20))).toBe(true);
    const copy = `copy_${randomBytes(4).toString('hex')}`;
    made.push({ store: storage, key: copy });
    await storage.copy(key, copy);
    expect((await bytesOf(storage.read(copy))).equals(bytes)).toBe(true);
    await storage.delete(key);
    await storage.delete(key);
    await expect(bytesOf(storage.read(key))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(storage.copy(key, copy)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('writes a zero-byte object', async () => {
    const key = `empty_${randomBytes(4).toString('hex')}`;
    await write(storage, key, Buffer.alloc(0));
    expect(await bytesOf(storage.read(key))).toEqual(Buffer.alloc(0));
  });

  it.each([256 * 1024 + 1, 256 * 1024 * 2, 256 * 1024 * 2 + 100])(
    'writes a %i-byte file through a resumable session',
    async (size) => {
      const key = `large_${randomBytes(4).toString('hex')}`;
      const bytes = randomBytes(size);
      await write(storage, key, bytes);
      expect((await bytesOf(storage.read(key))).equals(bytes)).toBe(true);
      const start = 256 * 1024 - 5;
      const end = Math.min(size - 1, 256 * 1024 + 5);
      const range = await bytesOf(storage.read(key, { start, end }));
      expect(range.equals(bytes.subarray(start, end + 1))).toBe(true);
    },
    120_000,
  );

  it('writes a known-size file that ends on a resumable part boundary', async () => {
    const key = `known_${randomBytes(4).toString('hex')}`;
    const bytes = randomBytes(2 * 256 * 1024);
    made.push({ store: storage, key });
    await storage.write(key, Readable.from([bytes]), bytes.length);
    expect(await bytesOf(storage.read(key))).toEqual(bytes);
  });

  it('keeps spaces, unicode, and slashes in object names intact', async () => {
    const odd = gcsStorage({ ...settings, prefix: `${prefix}dir with spaces/ünïcode/` });
    const key = `att_${randomBytes(4).toString('hex')}`;
    const bytes = randomBytes(256);
    made.push({ store: odd, key });
    await odd.write(key, Readable.from([bytes]));
    expect((await bytesOf(odd.read(key))).equals(bytes)).toBe(true);
  });

  it('signs a short-lived address that answers with the bytes', async () => {
    const key = `signed_${randomBytes(4).toString('hex')}`;
    const bytes = randomBytes(1000);
    await write(storage, key, bytes);
    const url = await storage.signedUrl!(key, {
      seconds: 120,
      type: 'text/plain',
      disposition: 'attachment; filename="rio_test.txt"',
    });
    expect(url).toContain('X-Goog-Algorithm=GOOG4-RSA-SHA256');
    const response = await fetch(url!);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain');
    expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
  });
});
