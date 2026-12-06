import { createWriteStream, mkdtempSync } from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  AppError,
  LIMITS,
  newId,
  PLATFORM_IMPORT_LIMITS,
  type FileImportPlatform,
  type PlatformUploadFile,
  type PlatformUploadResponse,
} from '@riosoma/contracts';
import type { Actor } from '../../../http/policy.js';
import { fileName } from '../../files/detect.js';

export interface StagedFile extends PlatformUploadFile {
  path: string;
}

export interface StagedUpload {
  id: string;
  platform: FileImportPlatform;
  orgId: string;
  userId: string;
  dir: string;
  files: StagedFile[];
  totalBytes: number;
  createdAt: number;
  locked: boolean;
}

interface UploadEntry extends StagedUpload {
  nextFile: number;
  pendingFiles: number;
  pendingBytes: number;
  previews: number;
  removing?: Promise<void>;
  discarded?: boolean;
}

const MAX_SNIFF_BYTES = 8192;
const DEFAULT_TTL_MS = 60 * 60 * 1000;
const DIRECTORY_PREFIX = 'riosoma-platform-upload-';
const DIRECTORY_PATTERN = /^riosoma-platform-upload-(?:([1-9]\d*)-)?[A-Za-z0-9]{6}$/;
const liveDirectories = new Set<string>();

function hasLiveOwner(pid: number): boolean {
  if (pid > 2 ** 31 - 1 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function stripExtension(name: string): string {
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  return stem.trim().slice(0, LIMITS.nameLength) || 'Database';
}

function sniffXmlRole(head: Buffer): 'table' | 'ddr' {
  // Handle UTF-8/UTF-16 BOM and XML declaration before root element.
  let text: string;
  if (head.length >= 2 && head[0] === 0xff && head[1] === 0xfe) text = head.subarray(2).toString('utf16le');
  else if (head.length >= 2 && head[0] === 0xfe && head[1] === 0xff)
    text = Buffer.from(head.subarray(2, head.length & ~1))
      .swap16()
      .toString('utf16le');
  else text = head.toString('utf8').replace(/^\uFEFF/, '');
  if (/<FMPREPORT\b/i.test(text)) return 'ddr';
  return 'table';
}

/**
 * Streams uploaded Access and FileMaker files straight to temporary disk directories so
 * multi-gigabyte imports never buffer in server memory.
 */
export class PlatformUploadStore {
  private readonly uploads = new Map<string, UploadEntry>();
  private readonly root = tmpdir();
  private initialized?: Promise<void>;
  private stagedBytes = 0;
  maxBytes: number = PLATFORM_IMPORT_LIMITS.uploadBytes;

  initialize(): Promise<void> {
    return (this.initialized ??= this.sweepOrphans());
  }

  private async sweepOrphans(): Promise<void> {
    const uid = process.getuid?.();
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      const match = DIRECTORY_PATTERN.exec(entry.name);
      if (!entry.isDirectory() || !match) continue;
      const path = join(this.root, entry.name);
      if (liveDirectories.has(path) || (match[1] && hasLiveOwner(Number(match[1])))) continue;
      const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      // mkdtemp creates private directories.  Leave other users' or public directories alone.
      if (stat?.isDirectory() && (uid === undefined || (stat.uid === uid && !(stat.mode & 0o077))))
        await rm(path, { recursive: true, force: true });
    }
  }

  async receive(
    actor: Actor,
    platform: FileImportPlatform,
    options: {
      rawName: string | string[] | undefined;
      uploadId?: string;
      role?: 'table' | 'ddr';
      contentLength?: number;
    },
    body: Readable,
  ): Promise<PlatformUploadResponse> {
    if (actor.kind === 'guest') throw new AppError('forbidden', 'data.access.denied');
    const name = fileName(options.rawName);
    const ext = extname(name).toLowerCase();
    if (platform === 'access' && ext !== '.accdb' && ext !== '.mdb')
      throw new AppError('validation_failed', 'import.platform.malformedFile');
    if (platform === 'filemaker' && ext !== '.xml')
      throw new AppError('validation_failed', 'import.platform.malformedFile');
    const maxBytes = this.maxBytes;
    const tooLarge = () =>
      new AppError('payload_too_large', 'import.platform.fileTooLarge', {
        params: { megabytes: Math.round(maxBytes / 1024 ** 2) },
      });
    const declared = options.contentLength ?? 0;
    const expected = Number.isSafeInteger(declared) && declared > 0 ? declared : 0;
    if (expected > maxBytes) throw tooLarge();
    const stagingFull = () => new AppError('payload_too_large', 'import.platform.stagingFull');
    await this.initialize();

    let entry: UploadEntry | undefined;
    if (options.uploadId) {
      entry = this.uploads.get(options.uploadId);
      if (
        !entry ||
        entry.orgId !== actor.orgId ||
        entry.userId !== actor.userId ||
        entry.platform !== platform ||
        entry.locked ||
        entry.discarded ||
        entry.previews > 0
      )
        throw new AppError('not_found', 'import.platform.uploadUnavailable');
      if (platform === 'access') throw new AppError('validation_failed', 'import.platform.tooManyFiles');
      const replaces = options.role === 'ddr' && entry.files.some((file) => file.role === 'ddr');
      if (entry.files.length + entry.pendingFiles - Number(replaces) >= PLATFORM_IMPORT_LIMITS.uploadFiles)
        throw new AppError('validation_failed', 'import.platform.tooManyFiles');
      if (entry.totalBytes + entry.pendingBytes + expected > maxBytes) throw tooLarge();
    }

    if (this.stagedBytes + expected > maxBytes) throw stagingFull();
    const created = !entry;
    if (!entry) {
      const id = newId('platformUpload');
      // Register the directory before yielding so another app instance's sweep can see its owner.
      const dir = mkdtempSync(join(this.root, `${DIRECTORY_PREFIX}${process.pid}-`));
      liveDirectories.add(dir);
      entry = {
        id,
        platform,
        orgId: actor.orgId,
        userId: actor.userId,
        dir,
        files: [],
        totalBytes: 0,
        createdAt: Date.now(),
        locked: false,
        nextFile: 0,
        pendingFiles: 0,
        pendingBytes: 0,
        previews: 0,
      };
      this.uploads.set(id, entry);
    }

    const upload = entry;
    let reserved = 0;
    const reserve = (bytes: number) => {
      upload.pendingBytes += bytes;
      reserved += bytes;
      this.stagedBytes += bytes;
    };
    reserve(expected);
    upload.pendingFiles++;
    const diskName = String(upload.nextFile++);
    const targetPath = join(upload.dir, diskName);
    const headChunks: Buffer[] = [];
    let headSize = 0;
    let fileSize = 0;

    const meter = new Transform({
      transform: (chunk: Buffer, _encoding, callback) => {
        fileSize += chunk.length;
        const extra = Math.max(0, fileSize - reserved);
        if (upload.totalBytes + upload.pendingBytes + extra > maxBytes) {
          callback(tooLarge());
          return;
        }
        if (this.stagedBytes + extra > maxBytes) {
          callback(stagingFull());
          return;
        }
        reserve(extra);
        if (headSize < MAX_SNIFF_BYTES) {
          const take = chunk.subarray(0, MAX_SNIFF_BYTES - headSize);
          headChunks.push(Buffer.from(take));
          headSize += take.length;
        }
        callback(null, chunk);
      },
    });

    try {
      await pipeline(body, meter, createWriteStream(targetPath, { flags: 'wx', mode: 0o600 }));
      if (!fileSize) throw new AppError('validation_failed', 'import.platform.malformedFile');
      if (upload.discarded) throw new AppError('not_found', 'import.platform.uploadUnavailable');

      const role: StagedFile['role'] =
        platform === 'access'
          ? 'database'
          : (options.role ?? sniffXmlRole(Buffer.concat(headChunks, headSize)));
      const priorDdr = role === 'ddr' ? upload.files.findIndex((file) => file.role === 'ddr') : -1;
      const old = priorDdr < 0 ? undefined : upload.files.splice(priorDdr, 1)[0];
      upload.files.push({ name, path: targetPath, size: fileSize, role });
      upload.totalBytes += fileSize;
      this.stagedBytes -= reserved - fileSize;
      upload.pendingBytes -= reserved;
      reserved = 0;
      upload.createdAt = Date.now();
      if (old) {
        try {
          await rm(old.path, { force: true });
          upload.totalBytes -= old.size;
          this.stagedBytes -= old.size;
        } catch {
          // Continue charging for the file until the upload directory is removed.
        }
      }
    } catch (error) {
      try {
        await rm(targetPath, { force: true });
      } catch {
        // Keep charging for a partial file when deletion fails.
        upload.totalBytes += reserved;
        upload.pendingBytes -= reserved;
        reserved = 0;
      }
      if (created) upload.discarded = true;
      throw error;
    } finally {
      this.stagedBytes -= reserved;
      upload.pendingBytes -= reserved;
      upload.pendingFiles--;
      if (upload.discarded && !upload.pendingFiles) await this.remove(upload.id);
    }

    const firstMain = entry.files.find((file) => file.role !== 'ddr') ?? entry.files[0]!;
    return {
      uploadId: entry.id,
      name: stripExtension(firstMain.name),
      files: entry.files.map(({ name: fileName_, size, role: fileRole }) => ({
        name: fileName_,
        size,
        role: fileRole,
      })),
    };
  }

  get(actor: Actor, platform: FileImportPlatform, uploadId: string): StagedUpload {
    const entry = this.uploads.get(uploadId);
    if (
      !entry ||
      entry.orgId !== actor.orgId ||
      entry.userId !== actor.userId ||
      entry.platform !== platform ||
      entry.pendingFiles > 0 ||
      entry.discarded ||
      entry.locked
    )
      throw new AppError('not_found', 'import.platform.uploadUnavailable');
    return entry;
  }

  async preview<T>(uploadId: string, read: () => Promise<T>): Promise<T> {
    const entry = this.uploads.get(uploadId)!;
    entry.previews++;
    try {
      return await read();
    } finally {
      entry.previews--;
    }
  }

  byId(uploadId: string): StagedUpload | undefined {
    const entry = this.uploads.get(uploadId);
    return entry?.discarded ? undefined : entry;
  }

  lock(uploadId: string): void {
    const entry = this.uploads.get(uploadId);
    if (!entry || entry.previews || entry.pendingFiles || entry.locked || entry.discarded)
      throw new AppError('not_found', 'import.platform.uploadUnavailable');
    entry.locked = true;
  }

  async remove(uploadId: string): Promise<void> {
    const entry = this.uploads.get(uploadId);
    if (!entry) return;
    entry.discarded = true;
    if (entry.pendingFiles) return;
    return (entry.removing ??= rm(entry.dir, { recursive: true, force: true }).then(
      () => {
        liveDirectories.delete(entry.dir);
        this.uploads.delete(uploadId);
        this.stagedBytes -= entry.totalBytes;
      },
      () => {
        // Retain the charge and retry removal during pruning.
        delete entry.removing;
      },
    ));
  }

  async prune(maxAgeMs = DEFAULT_TTL_MS): Promise<void> {
    await this.initialize();
    const cutoff = Date.now() - maxAgeMs;
    const stale = [...this.uploads.values()].filter(
      (entry) =>
        !entry.removing &&
        !entry.pendingFiles &&
        (entry.discarded || (!entry.locked && !entry.previews && entry.createdAt < cutoff)),
    );
    await Promise.all(stale.map((entry) => this.remove(entry.id)));
  }

  async close(): Promise<void> {
    const all = [...this.uploads.keys()];
    await Promise.all(all.map((id) => this.remove(id)));
  }
}
