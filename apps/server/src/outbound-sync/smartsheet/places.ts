import type { DestinationPlace, DestinationPlaces, SmartsheetContainer } from '@riosoma/contracts';
import { z } from 'zod';
import { SmartsheetId } from '../../data/imports/platforms/smartsheet/api.js';
import {
  DestinationError,
  PLACES_DEADLINE_MS,
  type DestinationContext,
  type OutboundRequest,
} from '../destination.js';

export const Item = z.object({
  id: SmartsheetId,
  name: z.string(),
  accessLevel: z.string().optional(),
  readOnly: z.boolean().optional(),
});
type Item = z.infer<typeof Item>;

export function canCreate(access: string | undefined): boolean {
  return access === 'OWNER' || access === 'ADMIN';
}

export function canWrite(access: string | undefined): boolean {
  return canCreate(access) || access === 'EDITOR' || access === 'EDITOR_SHARE';
}

export function unreadable(unconfirmed = false): DestinationError {
  return new DestinationError(
    { messageKey: 'syncOut.destination.unreadable', scope: 'run' },
    { unconfirmed },
  );
}

const SheetList = z.object({
  pageNumber: z.number().int().nonnegative(),
  totalPages: z.number().int().nonnegative(),
  data: z.array(Item),
});

async function* sheets(ctx: DestinationContext) {
  for (let page = 1; ; page += 1) {
    const answer = await ctx.http.send({
      method: 'GET',
      path: '/sheets',
      query: new URLSearchParams({ page: String(page), pageSize: '200' }),
      schema: SheetList,
      idempotent: true,
    });
    if (!answer.data.length && answer.totalPages === 0) return;
    if (answer.pageNumber !== page || (page < answer.totalPages && !answer.data.length)) throw unreadable();
    yield* answer.data;
    if (page >= answer.totalPages) return;
  }
}

async function* children<T>(
  ctx: DestinationContext,
  path: string,
  query: Record<string, string>,
  item: z.ZodType<T>,
) {
  const schema = z.object({ data: z.array(item), lastKey: z.string().nullish() });
  const seen = new Set<string>();
  let lastKey: string | null | undefined;
  do {
    const params = new URLSearchParams(query);
    if (lastKey) params.set('lastKey', lastKey);
    const answer = await ctx.http.send({ method: 'GET', path, query: params, schema, idempotent: true });
    yield* answer.data;
    lastKey = answer.lastKey;
    if (lastKey && seen.has(lastKey)) throw unreadable();
    if (lastKey) seen.add(lastKey);
  } while (lastKey);
}

const Child = Item.extend({ resourceType: z.enum(['folder', 'sheet']) });
type WorkspaceEntry =
  (DestinationPlace & { kind: SmartsheetContainer['kind'] }) | { sheetId: string; group: string };

export function containerPath({ kind, id }: SmartsheetContainer): string {
  return `/${kind}s/${id}`;
}

/**
 * The grouping pass is cosmetic, so it is bounded.  A sheet outside every workspace (a Home sheet)
 * can never be grouped, and must not drag the pass into one request per folder past the route's
 * deadline.  Stop at this many folder-child requests, or when too little of the route's deadline is
 * left to write the response; whatever is still ungrouped stays under its workspace if known, or
 * the null group.  At Smartsheet's pacing this budget answers well inside the deadline.
 */
const GROUP_REQUEST_BUDGET = 180;
/** Room left under the route's deadline to serialize and send the answer. */
const GROUP_RESPONSE_MARGIN_MS = 10_000;

export async function* containerSheets(ctx: DestinationContext, container: SmartsheetContainer) {
  for await (const child of children(
    ctx,
    `${containerPath(container)}/children`,
    { childrenResourceTypes: 'sheets' },
    Child,
  )) {
    if (child.resourceType === 'sheet') yield child;
  }
}

async function* workspaceTree(ctx: DestinationContext): AsyncGenerator<WorkspaceEntry> {
  const work: Array<{ kind: 'workspace' | 'folder'; item: Item; group: string | null; create: boolean }> = [];
  for await (const item of children(ctx, '/workspaces', { paginationType: 'token' }, Item))
    work.push({
      kind: 'workspace',
      item,
      group: null,
      create: !item.readOnly && canCreate(item.accessLevel),
    });

  const seen = new Set<string>();
  for (const { kind, item, group, create } of work) {
    const path = containerPath({ kind, id: item.id });
    if (seen.has(path)) continue;
    seen.add(path);
    const name = group ? `${group} / ${item.name}` : item.name;
    yield { kind, id: item.id, name: item.name, group, canWrite: create, canCreate: create };
    try {
      for await (const child of children(
        ctx,
        `${path}/children`,
        { childrenResourceTypes: 'folders,sheets' },
        Child,
      )) {
        if (child.resourceType === 'folder') {
          work.push({
            kind: 'folder',
            item: child,
            group: name,
            create: create && !child.readOnly && (!child.accessLevel || canCreate(child.accessLevel)),
          });
        } else {
          yield { sheetId: child.id, group: name };
        }
      }
    } catch (error) {
      // Sharing or a move can revoke access after listing a container.
      if (!(error instanceof DestinationError) || (error.status !== 403 && error.status !== 404)) throw error;
    }
  }
}

export async function writableContainer(ctx: DestinationContext, container: SmartsheetContainer) {
  for await (const item of workspaceTree(ctx)) {
    if ('kind' in item && item.kind === container.kind && item.id === container.id) return item.canCreate;
  }
  return false;
}

/**
 * One container's own listing, for drilling into a folder without walking the whole tree.  The
 * container is read first, so a workspace or folder the token can't see answers 403 or 404 here,
 * and its name groups the children.  Only the immediate children are read, in Smartsheet's pages,
 * well within the route's deadline.
 */
async function containerPlaces(
  ctx: DestinationContext,
  container: SmartsheetContainer,
): Promise<DestinationPlaces> {
  const parent = await ctx.http.send({
    method: 'GET',
    path: containerPath(container),
    schema: Item.extend({ accessLevel: z.string().nullish(), readOnly: z.boolean().nullish() }),
    idempotent: true,
  });
  const create = !parent.readOnly && (!parent.accessLevel || canCreate(parent.accessLevel));
  const containers: NonNullable<DestinationPlaces['containers']> = [];
  const places: DestinationPlace[] = [];
  for await (const child of children(
    ctx,
    `${containerPath(container)}/children`,
    { childrenResourceTypes: 'folders,sheets' },
    Child,
  )) {
    if (child.resourceType === 'folder') {
      const folderCreate = create && !child.readOnly && (!child.accessLevel || canCreate(child.accessLevel));
      if (folderCreate)
        containers.push({
          kind: 'folder',
          id: child.id,
          name: child.name,
          group: parent.name,
          canWrite: folderCreate,
          canCreate: folderCreate,
        });
    } else {
      places.push({
        id: child.id,
        name: child.name,
        group: parent.name,
        canWrite: !child.readOnly && canWrite(child.accessLevel),
        canCreate: !child.readOnly && canCreate(child.accessLevel),
      });
    }
  }
  return { level: 'table', places, containers };
}

export async function places(
  ctx: DestinationContext,
  lookup: { container?: SmartsheetContainer } = {},
): Promise<DestinationPlaces> {
  if (lookup.container) return containerPlaces(ctx, lookup.container);
  const startedAt = Date.now();
  const containers: NonNullable<DestinationPlaces['containers']> = [];
  const groups = new Map<string, string>();
  // The workspace's immediate folders, kept so sheets inside them can be grouped later without a
  // request per folder up front.
  const folders: Array<{ id: string; name: string; group: string }> = [];

  // Workspaces and their immediate children answer first, within the route's deadline.  Deeper
  // folder children are read lazily below, never one blocking request per folder before this.
  for await (const item of children(ctx, '/workspaces', { paginationType: 'token' }, Item)) {
    const create = !item.readOnly && canCreate(item.accessLevel);
    if (create)
      containers.push({
        kind: 'workspace',
        id: item.id,
        name: item.name,
        group: null,
        canWrite: create,
        canCreate: create,
      });
    try {
      for await (const child of children(
        ctx,
        `${containerPath({ kind: 'workspace', id: item.id })}/children`,
        { childrenResourceTypes: 'folders,sheets' },
        Child,
      )) {
        if (child.resourceType === 'folder') {
          const folderCreate =
            create && !child.readOnly && (!child.accessLevel || canCreate(child.accessLevel));
          folders.push({ id: child.id, name: child.name, group: item.name });
          if (folderCreate)
            containers.push({
              kind: 'folder',
              id: child.id,
              name: child.name,
              group: item.name,
              canWrite: folderCreate,
              canCreate: folderCreate,
            });
        } else {
          groups.set(child.id, item.name);
        }
      }
    } catch (error) {
      // Sharing or a move can revoke access after listing a workspace.
      if (!(error instanceof DestinationError) || (error.status !== 403 && error.status !== 404)) throw error;
    }
  }

  const places: DestinationPlace[] = [];
  const ungrouped = new Set<string>();
  for await (const sheet of sheets(ctx)) {
    const group = groups.get(sheet.id) ?? null;
    if (group === null) ungrouped.add(sheet.id);
    places.push({
      id: sheet.id,
      name: sheet.name,
      group,
      canWrite: !sheet.readOnly && canWrite(sheet.accessLevel),
      canCreate: !sheet.readOnly && canCreate(sheet.accessLevel),
    });
  }

  // Group the sheets that sit in folders by reading those folders' children in pages, and only
  // while a sheet still needs a group.  An account with hundreds of empty folders costs nothing.
  // The pass is bounded by a request budget and by the route's deadline, so a Home sheet (which no
  // folder can ever group) can't force one request per folder past the deadline.
  if (ungrouped.size) {
    let reads = 0;
    const counting: DestinationContext = {
      ...ctx,
      http: {
        send<T>(request: OutboundRequest<T>): Promise<T> {
          reads += 1;
          return ctx.http.send(request);
        },
      },
    };
    const groupDeadline = startedAt + PLACES_DEADLINE_MS - GROUP_RESPONSE_MARGIN_MS;
    for (const folder of folders) {
      if (!ungrouped.size) break;
      if (reads >= GROUP_REQUEST_BUDGET || ctx.signal.aborted || Date.now() >= groupDeadline) break;
      try {
        for await (const child of children(
          counting,
          `${containerPath({ kind: 'folder', id: folder.id })}/children`,
          { childrenResourceTypes: 'sheets' },
          Child,
        )) {
          if (child.resourceType === 'sheet' && ungrouped.has(child.id)) {
            groups.set(child.id, `${folder.group} / ${folder.name}`);
            ungrouped.delete(child.id);
          }
        }
      } catch (error) {
        // The route deadline can expire mid-read; keep what is grouped and answer.
        if (ctx.signal.aborted) break;
        if (!(error instanceof DestinationError) || (error.status !== 403 && error.status !== 404))
          throw error;
      }
    }
    for (const place of places) {
      const group = groups.get(place.id);
      if (place.group === null && group !== undefined) place.group = group;
    }
  }

  return { level: 'table', places, containers };
}
