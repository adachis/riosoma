import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { startServer, type ServerFixture } from './test/fixture.js';

let kit: TestPostgres;
let server: ServerFixture;

beforeAll(async () => {
  kit = await startTestPostgres();
  server = await startServer(kit, 'bgdrain', {
    aiFieldsPollMs: 0,
    automationsPollMs: 0,
    reportsPollMs: 0,
    routinesPollMs: 0,
    webhooksPollMs: 0,
  });
}, 60_000);

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await server?.close();
  await kit?.stop();
});

/** What every worker that claims rows has in common. */
interface Worker {
  tick(): Promise<void>;
  drain(): Promise<void>;
  claim(limit: number): Promise<unknown[]>;
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

it.each([
  ['AI fields', () => server.ctx.aiFields, 'run'],
  ['automations', () => server.ctx.automations, 'run'],
  ['reports', () => server.ctx.reports, 'run'],
  ['routines', () => server.ctx.routines, 'run'],
  ['webhooks', () => server.ctx.webhooks, 'deliver'],
])('draining %s waits for work that a pass on the timer has just claimed', async (_name, find, method) => {
  const worker = find() as unknown as Worker & Record<string, (row: unknown) => Promise<unknown>>;
  const held = gate();
  const claiming = gate();
  const finished: unknown[] = [];
  const claim = vi.spyOn(worker as Worker, 'claim').mockResolvedValue([]);
  claim.mockImplementationOnce(async () => {
    claiming.open();
    await held.opened;
    return ['held row'];
  });
  vi.spyOn(worker, method).mockImplementation(async (row) => {
    finished.push(row);
  });

  const pass = worker.tick();
  await claiming.opened;
  // The pass has the only row there is, so the drain finds none to claim.
  const drained = worker.drain().then(() => [...finished]);
  await vi.waitFor(() => expect(claim).toHaveBeenCalledTimes(2));
  await new Promise((resolve) => setImmediate(resolve));
  held.open();
  expect(await drained).toEqual(['held row']);
  await pass;
});
