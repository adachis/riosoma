import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import type { Actor } from '../../../http/policy.js';
import { PlatformUploadStore } from './uploads.js';

const actor: Actor = {
  kind: 'owner',
  orgId: 'org',
  userId: 'user',
  sessionId: 'session',
  adminRoles: [],
  csrfToken: 'csrf',
};

it('keeps every table file when replacing a DDR and uploading a repeated filename', async () => {
  const store = new PlatformUploadStore();
  try {
    const receive = (name: string, text: string, uploadId?: string) =>
      store.receive(actor, 'filemaker', { rawName: name, uploadId }, Readable.from([Buffer.from(text)]));
    const { uploadId } = await receive('report.xml', '<FMPREPORT/>');
    await receive('table.xml', '<FMPXMLRESULT/>', uploadId);
    await receive('report.xml', '<FMPREPORT version="2"/>', uploadId);
    await receive('report.xml', '<FMPXMLRESULT/>', uploadId);
    await receive('report.xml', '<FMPXMLRESULT version="2"/>', uploadId);
    const entry = store.get(actor, 'filemaker', uploadId);
    expect(entry.files.map((file) => file.role)).toEqual(['table', 'ddr', 'table', 'table']);
    expect(await readdir(entry.dir)).toHaveLength(4);
    expect(await Promise.all(entry.files.slice(-2).map((file) => readFile(file.path, 'utf8')))).toEqual([
      '<FMPXMLRESULT/>',
      '<FMPXMLRESULT version="2"/>',
    ]);
  } finally {
    await store.close();
  }
});

it.each([false, true])(
  'counts concurrent upload bytes against one budget (declared: %s)',
  async (declared) => {
    const store = new PlatformUploadStore();
    store.maxBytes = 16;
    try {
      const receive = (name: string, stream: Readable, uploadId?: string, contentLength?: number) =>
        store.receive(actor, 'filemaker', { rawName: name, uploadId, contentLength }, stream);
      const { uploadId } = await receive('first.xml', Readable.from([Buffer.alloc(4)]));
      const pending = new PassThrough();
      const one = receive('second.xml', pending, uploadId, declared ? 8 : undefined);
      pending.write(Buffer.alloc(8));
      const two = receive('third.xml', Readable.from([Buffer.alloc(8)]), uploadId, declared ? 8 : undefined);
      pending.end();
      const results = await Promise.allSettled([one, two]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.find((result) => result.status === 'rejected')).toMatchObject({
        reason: { code: 'payload_too_large', messageKey: 'import.platform.fileTooLarge' },
      });
      const upload = store.get(actor, 'filemaker', uploadId);
      expect(upload.totalBytes).toBe(12);
      expect(await readdir(upload.dir)).toHaveLength(2);
      await receive('fourth.xml', Readable.from([Buffer.alloc(4)]), uploadId);
      expect(upload.totalBytes).toBe(16);
    } finally {
      await store.close();
    }
  },
);

it.each([false, true])(
  'shares staging capacity across upload sets and queued imports (declared: %s)',
  async (declared) => {
    const store = new PlatformUploadStore();
    store.maxBytes = 16;
    try {
      const receive = (name: string, size: number) =>
        store.receive(
          actor,
          'filemaker',
          { rawName: name, contentLength: declared ? size : undefined },
          Readable.from([Buffer.alloc(size)]),
        );
      const queued = await receive('queued.xml', 4);
      store.lock(queued.uploadId);
      const results = await Promise.allSettled([receive('one.xml', 8), receive('two.xml', 8)]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.find((result) => result.status === 'rejected')).toMatchObject({
        reason: { code: 'payload_too_large', messageKey: 'import.platform.stagingFull' },
      });
      await store.remove(queued.uploadId);
      await expect(receive('retry.xml', 8)).resolves.toMatchObject({ files: [{ size: 8 }] });
    } finally {
      await store.close();
    }
  },
);

it('sweeps orphaned staging directories and preserves live uploads, unrelated paths, and symlinks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rio-platform-staging-test-'));
  vi.stubEnv('TMPDIR', root);
  const live = new PlatformUploadStore();
  const restarted = new PlatformUploadStore();
  try {
    const { uploadId } = await live.receive(
      actor,
      'filemaker',
      { rawName: 'live.xml' },
      Readable.from([Buffer.from('live')]),
    );
    live.lock(uploadId);
    const orphan = await mkdtemp(join(root, 'riosoma-platform-upload-'));
    await writeFile(join(orphan, 'source.xml'), 'stale');
    const unrelated = 'riosoma-platform-upload-backup-dir';
    await mkdir(join(root, unrelated));
    const publicDir = 'riosoma-platform-upload-public';
    await mkdir(join(root, publicDir));
    await chmod(join(root, publicDir), 0o755);
    const unowned = await mkdtemp(join(root, `riosoma-platform-upload-${process.pid}-`));
    await writeFile(join(unowned, '0'), 'orphan');
    const matchingFile = 'riosoma-platform-upload-file12';
    await writeFile(join(root, matchingFile), 'unrelated');
    const link = 'riosoma-platform-upload-link12';
    await symlink(join(root, unrelated), join(root, link), 'dir');

    await restarted.prune();

    const [file] = live.byId(uploadId)!.files;
    expect(await readFile(file!.path, 'utf8')).toBe('live');
    expect((await readdir(root)).sort()).toEqual(
      [basename(live.byId(uploadId)!.dir), unrelated, publicDir, matchingFile, link].sort(),
    );
  } finally {
    await restarted.close();
    await live.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
