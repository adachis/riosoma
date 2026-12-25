import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { AppError } from '@riosoma/contracts';
import { prepareLibraryText } from './library-text.js';

const state = vi.hoisted(() => ({
  workers: [] as Array<EventEmitter & { terminate: () => Promise<number> }>,
}));
vi.mock('node:worker_threads', () => ({
  Worker: class extends EventEmitter {
    terminate = vi.fn(async () => 0);
    constructor() {
      super();
      state.workers.push(this);
    }
  },
}));
afterEach(() => {
  state.workers = [];
  vi.useRealTimers();
});

const read = () => prepareLibraryText('Guide.md', Buffer.from('Orchard'));

it('names the limit only when reading the file took too long', async () => {
  vi.useFakeTimers();
  const slow = expect(read()).rejects.toMatchObject({ messageKey: 'libraries.limit' });
  await vi.advanceTimersByTimeAsync(20_000);
  state.workers[0]!.emit('message', 'ready');
  await vi.advanceTimersByTimeAsync(5_000);
  await slow;
  expect(state.workers[0]!.terminate).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('leaves a file whose reader never started to be tried again', async () => {
  vi.useFakeTimers();
  const never = read().catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(30_000);
  const error = await never;
  expect(error).toBeInstanceOf(Error);
  // The indexing job reports a named refusal for good, and puts anything else back on its queue.
  expect(error).not.toBeInstanceOf(AppError);
  expect(state.workers[0]!.terminate).toHaveBeenCalledOnce();
});
