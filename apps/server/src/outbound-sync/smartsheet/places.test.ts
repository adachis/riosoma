import { describe, expect, it } from 'vitest';
import { RateLimiter } from '../../data/imports/core/clock.js';
import { DestinationError, type DestinationContext, type OutboundRequest } from '../destination.js';
import { createSmartsheetDestination } from './adapter.js';

/**
 * A fake Smartsheet that answers immediately but is paced by the adapter's own limiter, with a
 * 60-second route deadline.  Discovery must answer within it even when a workspace holds hundreds
 * of folders.
 */
function deadlineContext(
  respond: (request: OutboundRequest<unknown>) => unknown,
  perSecond: number,
): DestinationContext {
  const controller = new AbortController();
  let now = 0;
  const limiter = new RateLimiter(
    {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        if (now >= 60_000) controller.abort(new Error('Places route deadline expired'));
      },
    },
    perSecond,
  );
  return {
    signal: controller.signal,
    http: {
      async send<T>(request: OutboundRequest<T>): Promise<T> {
        await limiter.take(controller.signal);
        return request.schema.parse(respond(request));
      },
    },
  };
}

const lookup = { kind: 'smartsheet', region: 'us', credential: { token: 'synthetic-token' } } as const;

describe('Smartsheet destination discovery', () => {
  it('lets an owner select a workspace when it already contains 241 folders', async () => {
    const adapter = createSmartsheetDestination();
    const folders = Array.from({ length: 241 }, (_, index) => ({
      id: 1000 + index,
      name: `Folder ${index + 1}`,
      resourceType: 'folder',
    }));
    const ctx = deadlineContext(({ path, query }) => {
      if (path === '/workspaces') return { data: [{ id: 90, name: 'Workspace', accessLevel: 'OWNER' }] };
      if (path === '/workspaces/90/children') {
        const offset = Number(query?.get('lastKey') ?? '0');
        return {
          data: folders.slice(offset, offset + 100),
          lastKey: offset + 100 < folders.length ? String(offset + 100) : null,
        };
      }
      if (path.startsWith('/folders/')) return { data: [] };
      if (path === '/sheets') return { data: [], pageNumber: 1, totalPages: 0 };
      throw new Error(`Unexpected path ${path}`);
    }, adapter.pacing.perSecond);

    const result = await adapter.places(ctx, lookup);

    expect(result.containers).toContainEqual(expect.objectContaining({ kind: 'workspace', id: '90' }));
    // Every folder is still offered as a place to create a sheet, without a request per folder.
    const foldersOffered = (result.containers ?? []).filter(
      (place: NonNullable<typeof result.containers>[number]) => place.kind === 'folder',
    );
    expect(foldersOffered).toHaveLength(241);
  });

  it('answers within the deadline when a Home sheet sits beside 241 folders', async () => {
    const adapter = createSmartsheetDestination();
    const folders = Array.from({ length: 241 }, (_, index) => ({
      id: 1000 + index,
      name: `Folder ${index + 1}`,
      resourceType: 'folder',
    }));
    let now = 0;
    let folderReads = 0;
    const controller = new AbortController();
    const limiter = new RateLimiter(
      {
        now: () => now,
        sleep: async (ms) => {
          now += ms;
          if (now >= 60_000) controller.abort(new Error('Places route deadline expired'));
        },
      },
      adapter.pacing.perSecond,
    );
    const ctx: DestinationContext = {
      signal: controller.signal,
      http: {
        async send<T>(request: OutboundRequest<T>): Promise<T> {
          await limiter.take(controller.signal);
          const { path, query } = request;
          if (path.startsWith('/folders/')) folderReads += 1;
          let answer: unknown;
          if (path === '/workspaces')
            answer = { data: [{ id: 90, name: 'Workspace', accessLevel: 'OWNER' }] };
          else if (path === '/workspaces/90/children') {
            const offset = Number(query?.get('lastKey') ?? '0');
            answer = {
              data: folders.slice(offset, offset + 100),
              lastKey: offset + 100 < folders.length ? String(offset + 100) : null,
            };
          } else if (path.startsWith('/folders/')) answer = { data: [] };
          else if (path === '/sheets')
            answer = {
              pageNumber: 1,
              totalPages: 1,
              data: [{ id: 7, name: 'Home sheet', accessLevel: 'OWNER' }],
            };
          else throw new Error(`Unexpected path ${path}`);
          return request.schema.parse(answer);
        },
      },
    };

    const result = await adapter.places(ctx, lookup);

    // A Home sheet can never be grouped, so it must not drag the pass past the route's deadline.
    expect(now).toBeLessThan(60_000);
    expect(result.containers).toContainEqual(expect.objectContaining({ kind: 'workspace', id: '90' }));
    const foldersOffered = (result.containers ?? []).filter(
      (place: NonNullable<typeof result.containers>[number]) => place.kind === 'folder',
    );
    expect(foldersOffered).toHaveLength(241);
    expect(result.places).toEqual([expect.objectContaining({ id: '7', group: null })]);
    // The grouping pass is bounded: it stops well short of one request per folder.
    expect(folderReads).toBeLessThan(241);
  });

  it('groups a sheet under its workspace and folder without walking every folder', async () => {
    const adapter = createSmartsheetDestination();
    const ctx = deadlineContext(({ path }) => {
      if (path === '/workspaces') return { data: [{ id: 90, name: 'Workspace', accessLevel: 'OWNER' }] };
      if (path === '/workspaces/90/children')
        return { data: [{ id: 91, name: 'Release folder', resourceType: 'folder' }] };
      if (path === '/folders/91/children')
        return { data: [{ id: 7, name: 'Projects', accessLevel: 'OWNER', resourceType: 'sheet' }] };
      if (path === '/sheets')
        return { pageNumber: 1, totalPages: 1, data: [{ id: 7, name: 'Projects', accessLevel: 'OWNER' }] };
      throw new Error(`Unexpected path ${path}`);
    }, adapter.pacing.perSecond);

    const result = await adapter.places(ctx, lookup);

    expect(result.containers).toEqual([
      expect.objectContaining({ kind: 'workspace', id: '90', canCreate: true }),
      expect.objectContaining({ kind: 'folder', id: '91', group: 'Workspace', canCreate: true }),
    ]);
    expect(result.places).toEqual([
      expect.objectContaining({ id: '7', group: 'Workspace / Release folder', canWrite: true }),
    ]);
  });

  it('groups every sheet of a small account exactly, leaving Home sheets ungrouped', async () => {
    const adapter = createSmartsheetDestination();
    const ctx = deadlineContext(({ path }) => {
      if (path === '/workspaces') return { data: [{ id: 90, name: 'Workspace', accessLevel: 'OWNER' }] };
      if (path === '/workspaces/90/children')
        return {
          data: [
            { id: 91, name: 'Alpha', resourceType: 'folder' },
            { id: 92, name: 'Beta', resourceType: 'folder' },
            { id: 1, name: 'Root sheet', accessLevel: 'OWNER', resourceType: 'sheet' },
          ],
        };
      if (path === '/folders/91/children')
        return { data: [{ id: 2, name: 'In alpha', accessLevel: 'OWNER', resourceType: 'sheet' }] };
      if (path === '/folders/92/children')
        return { data: [{ id: 3, name: 'In beta', accessLevel: 'OWNER', resourceType: 'sheet' }] };
      if (path === '/sheets')
        return {
          pageNumber: 1,
          totalPages: 1,
          data: [
            { id: 1, name: 'Root sheet', accessLevel: 'OWNER' },
            { id: 2, name: 'In alpha', accessLevel: 'OWNER' },
            { id: 3, name: 'In beta', accessLevel: 'OWNER' },
            { id: 4, name: 'Home sheet', accessLevel: 'OWNER' },
          ],
        };
      throw new Error(`Unexpected path ${path}`);
    }, adapter.pacing.perSecond);

    const result = await adapter.places(ctx, lookup);

    expect(result.places).toEqual([
      expect.objectContaining({ id: '1', group: 'Workspace' }),
      expect.objectContaining({ id: '2', group: 'Workspace / Alpha' }),
      expect.objectContaining({ id: '3', group: 'Workspace / Beta' }),
      expect.objectContaining({ id: '4', group: null }),
    ]);
  });

  it('answers a folder drill-down with its subfolders and sheets, in pages, within the deadline', async () => {
    const adapter = createSmartsheetDestination();
    const folders = Array.from({ length: 241 }, (_, index) => ({
      id: 2000 + index,
      name: `Subfolder ${index + 1}`,
      resourceType: 'folder',
    }));
    const asked: string[] = [];
    const ctx = deadlineContext(({ path, query }) => {
      asked.push(path);
      if (path === '/folders/91') return { id: 91, name: 'Release folder', accessLevel: 'OWNER' };
      if (path === '/folders/91/children') {
        const items = [...folders, { id: 7, name: 'Projects', accessLevel: 'OWNER', resourceType: 'sheet' }];
        const offset = Number(query?.get('lastKey') ?? '0');
        return {
          data: items.slice(offset, offset + 100),
          lastKey: offset + 100 < items.length ? String(offset + 100) : null,
        };
      }
      throw new Error(`Unexpected path ${path}`);
    }, adapter.pacing.perSecond);

    const result = await adapter.places(ctx, { ...lookup, container: { kind: 'folder', id: '91' } });

    expect(result.level).toBe('table');
    const offered = (result.containers ?? []).filter(
      (place: NonNullable<typeof result.containers>[number]) => place.kind === 'folder',
    );
    expect(offered).toHaveLength(241);
    expect(result.containers).toContainEqual(
      expect.objectContaining({ kind: 'folder', id: '2000', group: 'Release folder', canCreate: true }),
    );
    expect(result.places).toEqual([
      expect.objectContaining({ id: '7', group: 'Release folder', canWrite: true }),
    ]);
    // A drill-down reads only its own container, never the account's workspaces or sheets.
    expect(asked.filter((path) => path === '/workspaces' || path === '/sheets')).toEqual([]);
    expect(asked.filter((path) => path === '/folders/91/children')).toHaveLength(3);
  });

  it('answers a workspace drill-down with its immediate folders and sheets', async () => {
    const adapter = createSmartsheetDestination();
    const ctx = deadlineContext(({ path }) => {
      if (path === '/workspaces/90') return { id: 90, name: 'Workspace', accessLevel: 'OWNER' };
      if (path === '/workspaces/90/children')
        return {
          data: [
            { id: 91, name: 'Release folder', resourceType: 'folder' },
            { id: 7, name: 'Projects', accessLevel: 'OWNER', resourceType: 'sheet' },
          ],
        };
      throw new Error(`Unexpected path ${path}`);
    }, adapter.pacing.perSecond);

    const result = await adapter.places(ctx, { ...lookup, container: { kind: 'workspace', id: '90' } });

    expect(result.containers).toEqual([
      expect.objectContaining({ kind: 'folder', id: '91', group: 'Workspace', canCreate: true }),
    ]);
    expect(result.places).toEqual([expect.objectContaining({ id: '7', group: 'Workspace', canWrite: true })]);
  });

  it('offers nothing writable inside a container the token can only read', async () => {
    const adapter = createSmartsheetDestination();
    const ctx = deadlineContext(({ path }) => {
      if (path === '/folders/91') return { id: 91, name: 'Release folder', accessLevel: 'VIEWER' };
      if (path === '/folders/91/children')
        return {
          data: [
            { id: 92, name: 'Inherited', resourceType: 'folder' },
            { id: 93, name: 'Shared', accessLevel: 'OWNER', resourceType: 'folder' },
            { id: 7, name: 'Projects', accessLevel: 'VIEWER', resourceType: 'sheet' },
          ],
        };
      throw new Error(`Unexpected path ${path}`);
    }, adapter.pacing.perSecond);

    const result = await adapter.places(ctx, { ...lookup, container: { kind: 'folder', id: '91' } });

    expect(result.containers).toEqual([]);
    expect(result.places).toEqual([expect.objectContaining({ id: '7', canWrite: false, canCreate: false })]);
  });

  it('refuses a drill-down into a container the token cannot see', async () => {
    const adapter = createSmartsheetDestination();
    const ctx = deadlineContext(({ path }) => {
      if (path === '/folders/999')
        throw new DestinationError({ messageKey: 'syncOut.smartsheet.gone', scope: 'sync' }, { status: 404 });
      throw new Error(`Unexpected path ${path}`);
    }, adapter.pacing.perSecond);

    await expect(
      adapter.places(ctx, { ...lookup, container: { kind: 'folder', id: '999' } }),
    ).rejects.toMatchObject({ message: 'syncOut.smartsheet.gone', status: 404 });
  });
});
