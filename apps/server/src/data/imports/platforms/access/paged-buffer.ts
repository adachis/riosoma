import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

export interface PagedFileBuffer {
  /** Buffer-compatible proxy backed by bounded LRU page reads from disk. */
  readonly buffer: Buffer;
  readonly size: number;
  close(): void;
}

/**
 * Exposes a file on disk through a Buffer-compatible Proxy with a small LRU page cache so
 * `mdb-reader` can read multi-gigabyte `.mdb` / `.accdb` files without loading them into memory.
 */
export function openPagedFileBuffer(
  filePath: string,
  pageSize = 4096,
  maxCachedPages = 256,
): PagedFileBuffer {
  const fd = openSync(filePath, 'r');
  let closed = false;
  let size = 0;
  try {
    size = fstatSync(fd).size;
  } catch (error) {
    closeSync(fd);
    throw error;
  }

  const cache = new Map<number, Buffer>();

  const readPage = (pageIndex: number): Buffer => {
    const cached = cache.get(pageIndex);
    if (cached) {
      // Refresh LRU order.
      cache.delete(pageIndex);
      cache.set(pageIndex, cached);
      return cached;
    }
    const offset = pageIndex * pageSize;
    if (offset >= size || offset < 0) return Buffer.alloc(0);
    const len = Math.min(pageSize, size - offset);
    const page = Buffer.allocUnsafe(len);
    let totalRead = 0;
    while (totalRead < len) {
      const n = readSync(fd, page, totalRead, len - totalRead, offset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    const result = totalRead === len ? page : page.subarray(0, totalRead);
    if (cache.size >= maxCachedPages) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(pageIndex, result);
    return result;
  };

  const readSlice = (start = 0, end = size): Buffer => {
    const from = Math.max(0, Math.min(size, start < 0 ? size + start : start));
    const to = Math.max(from, Math.min(size, end < 0 ? size + end : end));
    const total = to - from;
    if (total === 0) return Buffer.alloc(0);
    const out = Buffer.allocUnsafe(total);
    copyRange(out, 0, from, to);
    return out;
  };

  const copyRange = (target: Uint8Array, targetStart = 0, sourceStart = 0, sourceEnd = size): number => {
    const from = Math.max(0, Math.min(size, sourceStart));
    const to = Math.max(from, Math.min(size, sourceEnd));
    let written = 0;
    let pos = from;
    while (pos < to && targetStart + written < target.length) {
      const pageIndex = Math.floor(pos / pageSize);
      const inPage = pos % pageSize;
      const page = readPage(pageIndex);
      if (inPage >= page.length) break;
      const take = Math.min(page.length - inPage, to - pos, target.length - (targetStart + written));
      page.copy(target as Buffer, targetStart + written, inPage, inPage + take);
      written += take;
      pos += take;
    }
    return written;
  };

  const byteAt = (index: number): number | undefined => {
    if (!Number.isInteger(index) || index < 0 || index >= size) return undefined;
    const page = readPage(Math.floor(index / pageSize));
    return page[index % pageSize];
  };

  const backing = Buffer.alloc(0);
  const proxy = new Proxy(backing, {
    get(target, prop) {
      if (prop === 'length' || prop === 'byteLength') return size;
      if (prop === 'slice' || prop === 'subarray') return readSlice;
      if (prop === 'copy') return copyRange;
      if (prop === 'readUInt8') return (offset = 0) => readSlice(offset, offset + 1).readUInt8(0);
      if (prop === 'readUInt16LE') return (offset = 0) => readSlice(offset, offset + 2).readUInt16LE(0);
      if (prop === 'readUInt32LE') return (offset = 0) => readSlice(offset, offset + 4).readUInt32LE(0);
      if (typeof prop === 'string' && /^\d+$/.test(prop)) return byteAt(Number(prop));
      return Reflect.get(target, prop);
    },
  });

  return {
    buffer: proxy,
    size,
    close() {
      if (closed) return;
      closed = true;
      cache.clear();
      closeSync(fd);
    },
  };
}
