import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { checkPdf } from './files/safety-pdf.js';
import { pdfPages } from './imports/document-pdf.js';
import { prepareLibraryText } from './library-text.js';

/** Holds every new thread back for longer than a file may take to read, the way a busy server does. */
const late = `import { isMainThread } from 'node:worker_threads';
if (!isMainThread) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5500);`;
beforeAll(() => {
  vi.stubEnv('NODE_OPTIONS', `--import data:text/javascript,${encodeURIComponent(late)}`);
});
afterAll(() => {
  vi.unstubAllEnvs();
});

it('reads a small file whose reader took longer to start than a file may take to read', async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const bytes = Buffer.from(await pdf.save());
  const from = performance.now();
  const [text, checked, pages] = await Promise.all([
    prepareLibraryText('Guide.md', Buffer.from('# Harvest\nOrchard apples ripen in fall')),
    checkPdf(bytes),
    pdfPages(bytes, new AbortController().signal),
  ]);
  expect(performance.now() - from).toBeGreaterThan(5000);
  expect(text.text).toContain('Orchard apples ripen in fall');
  expect(checked).toEqual({ encrypted: false, activeContent: false });
  expect(pages).toBe(1);
});
