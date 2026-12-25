import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { runLimitedWorker } from './limited-worker.js';

const state = vi.hoisted(() => ({ hosts: [] as Array<EventEmitter & { kill: () => void }> }));
vi.mock('node:child_process', () => ({
  fork: () => {
    const host = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      kill: vi.fn(() => void host.emit('close')),
    });
    state.hosts.push(host);
    return host;
  },
}));
afterEach(() => {
  state.hosts = [];
  vi.useRealTimers();
});

const url = new URL('file:///reader.js');
const result = { status: 'empty', messageKey: 'ingest.extract.empty', sniffedType: 'text/plain' } as const;

it('counts only the time a reader spends on the file', async () => {
  vi.useFakeTimers();
  const pending = runLimitedWorker(url, {}, { milliseconds: 100 });
  await vi.advanceTimersByTimeAsync(9_000);
  state.hosts[0]!.emit('message', { kind: 'ready' });
  await vi.advanceTimersByTimeAsync(9_000);
  state.hosts[0]!.emit('message', { kind: 'reading' });
  await vi.advanceTimersByTimeAsync(99);
  state.hosts[0]!.emit('message', { kind: 'result', result });
  expect(await pending).toEqual(result);
  expect(vi.getTimerCount()).toBe(0);
});

it('ends a reader that runs past its limit, and one that never starts', async () => {
  vi.useFakeTimers();
  const slow = runLimitedWorker(url, {}, { milliseconds: 100 });
  state.hosts[0]!.emit('message', { kind: 'reading' });
  await vi.advanceTimersByTimeAsync(100);
  expect(await slow).toMatchObject({ status: 'failed', code: 'timeout' });
  const never = runLimitedWorker(url, {}, { milliseconds: 100 });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await never).toMatchObject({ status: 'failed', code: 'timeout' });
  expect(state.hosts.every((host) => vi.mocked(host.kill).mock.calls.length === 1)).toBe(true);
});
