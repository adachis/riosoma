import { Worker } from 'node:worker_threads';
import { AppError } from '@riosoma/contracts';
import { READER_READY, readerDeadline } from '../reader-deadline.js';

const invalid = () => new AppError('validation_failed', 'import.document.invalid');

/** Parsing hostile objects must have a separate heap and a deadline enforced by the parent. */
export async function pdfPages(bytes: Buffer, signal: AbortSignal): Promise<number> {
  if (signal.aborted) throw invalid();
  const built = import.meta.url.endsWith('.js');
  const worker = new Worker(
    new URL(built ? './document-pdf-worker.js' : './document-pdf-worker.ts', import.meta.url),
    {
      workerData: { bytes },
      execArgv: built ? [] : ['--import', 'tsx'],
      resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16, stackSizeMb: 2 },
    },
  );
  try {
    return await new Promise<number>((resolve, reject) => {
      let finished = false;
      const finish = (pages?: number) => {
        if (finished) return;
        finished = true;
        stopClock();
        signal.removeEventListener('abort', abort);
        if (Number.isSafeInteger(pages) && pages! > 0) resolve(pages!);
        else reject(invalid());
      };
      const abort = () => finish();
      const stopClock = readerDeadline(worker, abort);
      signal.addEventListener('abort', abort, { once: true });
      worker.on('message', (result: typeof READER_READY | { pages?: number }) => {
        if (result !== READER_READY) finish(result.pages);
      });
      worker.once('error', abort);
      worker.once('exit', abort);
      if (signal.aborted) abort();
    });
  } finally {
    await worker.terminate();
  }
}
