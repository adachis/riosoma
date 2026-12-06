import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { buildAccessFixture } from './access/fixtures/builder.js';

const run = promisify(execFile);
const CHILD_TIMEOUT_MS = 5_000;
const CHILD_MAX_RSS_KIB = 160 * 1024;

const accessScript = `
  import { accessReader } from './src/data/imports/platforms/access/reader.ts';
  const path = process.argv[1];
  const source = accessReader({
    credential: { kind: 'upload', upload: { files: [{ role: 'database', path }] } },
  }).source('test');
  try {
    await source.schema();
  } catch (error) {
    console.log(JSON.stringify({ key: error.messageKey, rss: process.resourceUsage().maxRSS }));
  } finally {
    source.close();
  }
`;

const fileMakerScript = `
  import { scanFmpxmlResult } from './src/data/imports/platforms/filemaker/xml.ts';
  try {
    await scanFmpxmlResult(process.argv[1]);
  } catch (error) {
    console.log(JSON.stringify({ key: error.messageKey, rss: process.resourceUsage().maxRSS }));
  }
`;

it.each([
  {
    name: 'invalid Access row count',
    script: accessScript,
    bytes: () =>
      buildAccessFixture({
        tables: [
          {
            name: 'Items',
            columns: [{ name: 'Tags', type: 'complex' }],
            rows: [{ Tags: 1 }],
            declaredRowCount: 10,
          },
        ],
      }),
    key: 'import.platform.malformedFile',
  },
  {
    name: 'oversized FileMaker cell',
    script: fileMakerScript,
    bytes: () =>
      Buffer.from(
        '<FMPXMLRESULT><METADATA><FIELD NAME="Notes"/></METADATA><RESULTSET><ROW><COL><DATA>' +
          'é'.repeat(300 * 1024) +
          '</DATA></COL></ROW></RESULTSET></FMPXMLRESULT>',
      ),
    key: 'import.platform.fileComplexity',
  },
])('refuses $name within a fixed process time and memory budget', async ({ script, bytes, key }) => {
  const dir = await mkdtemp(join(tmpdir(), 'rio-import-bounds-'));
  try {
    const path = join(dir, 'input');
    await writeFile(path, bytes());
    const { stdout } = await run(
      process.execPath,
      ['--max-old-space-size=64', '--import', 'tsx', '--input-type=module', '-e', script, path],
      { timeout: CHILD_TIMEOUT_MS, maxBuffer: 2048 },
    );
    expect(JSON.parse(stdout)).toMatchObject({ key, rss: expect.any(Number) });
    // Node reports peak resident memory in KiB, including off-heap buffers.
    expect(JSON.parse(stdout).rss).toBeLessThan(CHILD_MAX_RSS_KIB);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
