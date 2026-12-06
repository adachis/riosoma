import { createReadStream } from 'node:fs';
import type * as NodeFs from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { parseDdrXml, scanFmpxmlResult, streamFmpxmlRows } from './xml.js';

vi.mock('node:fs', async (load) => {
  const fs = await load<typeof NodeFs>();
  return { ...fs, createReadStream: vi.fn(fs.createReadStream) };
});

async function withXml(text: string, inspect: (path: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'rio-filemaker-xml-'));
  try {
    const path = join(dir, 'table.xml');
    await writeFile(path, text);
    await inspect(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it('closes the XML stream on early return without draining the remaining input', async () => {
  vi.mocked(createReadStream).mockClear();
  const row = '<ROW><COL><DATA>first</DATA></COL></ROW>';
  const text =
    '<FMPXMLRESULT><METADATA><FIELD NAME="A"/></METADATA><RESULTSET>' + row + row.repeat(10_000) + '</bad>';
  await withXml(text, async (path) => {
    const rows = streamFmpxmlRows(path, 1);
    expect((await rows.next()).value).toMatchObject([{ cells: [['first']] }]);
    await expect(rows.return(undefined)).resolves.toMatchObject({ done: true });
    const stream = vi.mocked(createReadStream).mock.results.at(-1)!.value;
    expect(stream.destroyed).toBe(true);
    expect(stream.bytesRead).toBeLessThan(Buffer.byteLength(text));
  });
}, 5_000);

it('bounds incomplete declarations, error codes, and DDR text split across events', async () => {
  await withXml('<!DOCTYPE FMPXMLRESULT [' + ' '.repeat(768 * 1024), async (path) => {
    await expect(scanFmpxmlResult(path)).rejects.toMatchObject({
      messageKey: 'import.platform.fileComplexity',
    });
  });
  await withXml(
    '<FMPXMLRESULT><ERRORCODE>' + '0'.repeat(65) + '</ERRORCODE></FMPXMLRESULT>',
    async (path) => {
      await expect(scanFmpxmlResult(path)).rejects.toMatchObject({
        messageKey: 'import.platform.fileComplexity',
      });
    },
  );
  const cdata = '<![CDATA[' + 'é'.repeat(140 * 1024) + ']]>';
  await withXml(
    '<FMPREPORT><ValueListCatalog><ValueList name="A"><CustomValues><Text>' +
      cdata +
      cdata +
      '</Text></CustomValues></ValueList></ValueListCatalog></FMPREPORT>',
    async (path) => {
      await expect(parseDdrXml(path)).rejects.toMatchObject({ messageKey: 'import.platform.fileComplexity' });
    },
  );
});
