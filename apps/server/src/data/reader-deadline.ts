import type { Worker } from 'node:worker_threads';

/** What a reader posts once its own code has loaded and before it touches the file. */
export const READER_READY = 'ready';
/** The longest a reader may take to load.  Nothing in the file can slow this part down. */
export const READER_START_MS = 30_000;
/** The longest a reader may spend on one file. */
export const READER_READ_MS = 5_000;

/**
 * Times a reader's work on a file apart from the time its thread took to start, so a busy server
 * never reports a small file as too much to read.  Answers a function that stops the clock.
 */
export function readerDeadline(worker: Worker, expired: () => void, unstarted = expired): () => void {
  let timer = setTimeout(unstarted, READER_START_MS);
  const ready = (message: unknown) => {
    if (message !== READER_READY) return;
    worker.off('message', ready);
    clearTimeout(timer);
    timer = setTimeout(expired, READER_READ_MS);
  };
  worker.on('message', ready);
  return () => {
    worker.off('message', ready);
    clearTimeout(timer);
  };
}
