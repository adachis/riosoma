import { parentPort, workerData } from 'node:worker_threads';
import { countPdfPages } from '../library-text-parser.js';
import { READER_READY } from '../reader-deadline.js';

const { bytes } = workerData as { bytes: Uint8Array };
parentPort!.postMessage(READER_READY);
try {
  parentPort!.postMessage({ pages: await countPdfPages(Buffer.from(bytes)) });
} catch {
  parentPort!.postMessage({ error: 'import.document.invalid' });
}
