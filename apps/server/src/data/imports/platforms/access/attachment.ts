import { inflateSync } from 'node:zlib';
import { PLATFORM_IMPORT_LIMITS } from '@riosoma/contracts';
import type { Attachment } from '../../core/files.js';

// Jet limits stored OLE values to 24-bit lengths.  Decode one file after the download worker
// reserves capacity, with a separate memory ceiling for the expanded bytes.
export const MAX_STORED_ATTACHMENT_BYTES = 0xff_ffff;
const MAX_DECODED_ATTACHMENT_BYTES = Math.min(32 * 1024 ** 2, PLATFORM_IMPORT_LIMITS.fileBytes);

export function decodeAccessAttachment(raw: unknown, filename: unknown): Attachment {
  try {
    if (!Buffer.isBuffer(raw) || raw.length < 8) throw new Error('Invalid Access attachment');
    const expected = raw.readUInt32LE(4);
    if (expected > MAX_DECODED_ATTACHMENT_BYTES) throw new Error('Access attachment exceeds decode limit');
    const type = raw.readUInt32LE(0);
    let content = raw.subarray(8);
    if (type === 1) {
      content = inflateSync(content, { maxOutputLength: Math.max(1, expected) });
    } else if (type !== 0) {
      throw new Error('Invalid Access attachment encoding');
    }
    if (content.length !== expected) throw new Error('Invalid Access attachment length');
    const start = content.readUInt32LE(0);
    if (start < 4 || start > content.length) throw new Error('Invalid Access attachment header');
    const bytes = content.subarray(start);
    return { url: '', filename, size: bytes.length, bytes };
  } catch {
    return { url: '', filename, size: null, problem: 'failed' };
  }
}
