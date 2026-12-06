import { deflateSync, inflateSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { decodeAccessAttachment } from './attachment.js';
import { buildAccessFixture, encodeAttachmentFileData } from './fixtures/builder.js';
import { JetFile } from './jet.js';

vi.mock('node:zlib', { spy: true });

it('decodes one attachment with a bounded zlib output allocation', () => {
  const payload = Buffer.from('one attachment');
  expect(decodeAccessAttachment(encodeAttachmentFileData(payload), 'note.txt')).toMatchObject({
    filename: 'note.txt',
    bytes: payload,
  });
  expect(inflateSync).toHaveBeenCalledWith(expect.any(Buffer), { maxOutputLength: payload.length + 4 });
  const shortContent = deflateSync(Buffer.from([4, 0, 0, 0]));
  const header = Buffer.alloc(8);
  header.writeUInt32LE(1, 0);
  header.writeUInt32LE(100, 4);
  expect(decodeAccessAttachment(Buffer.concat([header, shortContent]), 'broken.txt').problem).toBe('failed');
});

it('rejects a usage bitmap referring to pages beyond the end of the file', () => {
  const fixture = buildAccessFixture({
    tables: [{ name: 'Items', columns: [{ name: 'Name', type: 'text' }], rows: [] }],
  });
  const file = new JetFile(fixture);
  // A valid, short inline map whose one marked page does not exist in this file.
  const usage = Buffer.from([0, 100, 0, 0, 0, 1]);
  const row = file.row(file.page(1, 1), 0);
  expect(row.length).toBeGreaterThanOrEqual(usage.length);
  usage.copy(row);
  expect(() => [...file.dataPages(1 << 8)]).toThrow('import.platform.malformedFile');
});
