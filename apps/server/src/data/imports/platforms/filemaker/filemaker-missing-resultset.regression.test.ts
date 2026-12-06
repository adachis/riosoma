import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { scanFmpxmlResult } from './xml.js';

it.each(['', '<RESULTSET FOUND="4"><ROW><COL><DATA>Ada</DATA></COL></ROW></RESULTSET>', '<RESULTSET/>'])(
  'rejects an export missing its result set or declared rows (%s)',
  async (resultSet) => {
    const dir = await mkdtemp(join(tmpdir(), 'rio-filemaker-resultset-'));
    try {
      const path = join(dir, 'missing-resultset.xml');
      await writeFile(
        path,
        '<FMPXMLRESULT><ERRORCODE>0</ERRORCODE><DATABASE NAME="Contacts.fmp12" RECORDS="4"/>' +
          '<METADATA><FIELD NAME="Name" TYPE="TEXT"/></METADATA>' +
          resultSet +
          '</FMPXMLRESULT>',
      );
      await expect(scanFmpxmlResult(path)).rejects.toMatchObject({
        messageKey: 'import.platform.malformedFile',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it('accepts a filtered result set smaller than the database record count', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rio-filemaker-resultset-'));
  try {
    const path = join(dir, 'filtered.xml');
    await writeFile(
      path,
      '<FMPXMLRESULT><DATABASE RECORDS="4"/><METADATA><FIELD NAME="Name"/></METADATA>' +
        '<RESULTSET FOUND="1"><ROW><COL><DATA>Ada</DATA></COL></ROW></RESULTSET></FMPXMLRESULT>',
    );
    const rows: string[][][] = [];
    await scanFmpxmlResult(path, (row) => rows.push(row.cells));
    expect(rows).toEqual([[['Ada']]]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
