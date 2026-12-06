import {
  newId,
  type DestinationInput,
  type SyncOutCommand,
  type SyncOutCommandResult,
  type ViewSyncOut,
} from '@riosoma/contracts';
import { expect } from 'vitest';
import type { ServerFixture } from '../../test/fixture.js';

export async function source(server: ServerFixture) {
  const databaseId = newId('database');
  const tableId = newId('table');
  const viewId = newId('view');
  const name = newId('field');
  const amount = newId('field');
  const date = newId('field');
  const answer = await server.app.inject({
    method: 'POST',
    url: '/api/databases',
    headers: server.owner.headers,
    payload: {
      id: databaseId,
      name: 'Sync out test',
      table: {
        id: tableId,
        name: 'Projects',
        fields: [
          { id: name, name: 'Name', type: 'text' },
          { id: amount, name: 'Amount', type: 'number' },
          { id: date, name: 'Due', type: 'date' },
        ],
        view: { id: viewId, name: 'All' },
      },
    },
  });
  expect(answer.statusCode, answer.body).toBe(200);
  return { databaseId, tableId, viewId, name, amount, date };
}

type Source = Awaited<ReturnType<typeof source>>;

export function syncSheet(server: ServerFixture, source: Source) {
  async function command(action: SyncOutCommand['action']) {
    const answer = await server.app.inject({
      method: 'POST',
      url: `/api/databases/${source.databaseId}/sync-out/commands`,
      headers: server.owner.headers,
      payload: { id: newId('command'), action },
    });
    expect(answer.statusCode, answer.body).toBe(200);
    // Let PostgreSQL's sub-millisecond queue timestamp fall before the fixture's cutoff.
    await server.ctx.outboundSyncs!.drain(new Date(Date.now() + 1000));
    return answer.json<SyncOutCommandResult>();
  }
  return {
    async create(destination: DestinationInput, token: string) {
      const result = await command({
        kind: 'create',
        input: {
          viewId: source.viewId,
          name: 'Projects to Smartsheet',
          destination,
          credential: { token },
          settings: {
            everyMinutes: null,
            removeMissing: true,
            createColumns: true,
            timeZone: 'UTC',
            locale: 'en-US',
          },
        },
      });
      return result.sync!.id;
    },
    async read(syncId: string) {
      const response = await server.app.inject({
        method: 'GET',
        url: `/api/views/${source.viewId}/sync-out`,
        headers: server.owner.headers,
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json<ViewSyncOut>().syncs.find((sync) => sync.id === syncId)!;
    },
    async rerun(syncId: string) {
      await command({ kind: 'run', syncId });
      return this.read(syncId);
    },
  };
}
