import { createHash } from 'node:crypto';
import { DESTINATION_LIMITS, SMARTSHEET_REGIONS } from '@riosoma/contracts';
import { z } from 'zod';
import { SmartsheetId } from '../../data/imports/platforms/smartsheet/api.js';
import {
  DestinationError,
  type DestinationAdapter,
  type DestinationContext,
  type DestinationProblem,
  type OutsideColumn,
  type OutsideTable,
  type RowResult,
} from '../destination.js';
import { cellValue, Column, columnSpec, columnType, fit, outsideColumn, usesNumberText } from './columns.js';
import {
  canWrite,
  containerPath,
  containerSheets,
  Item,
  places,
  unreadable,
  writableContainer,
} from './places.js';

const LIMITS = DESTINATION_LIMITS.smartsheet;
const Row = z.object({
  id: SmartsheetId,
  parentId: SmartsheetId.nullish(),
  cells: z.array(z.object({ columnId: SmartsheetId, value: z.unknown().optional() })).default([]),
});
const Sheet = Item.extend({
  permalink: z.string().nullish(),
  totalRowCount: z.number().int().nonnegative().optional(),
  columns: z.array(Column),
});
type Sheet = z.infer<typeof Sheet>;

const ErrorCode = z.object({ errorCode: z.number() });
const Result = <T>(result: z.ZodType<T>) => z.object({ resultCode: z.literal(0), result });
const RowResults = z.object({
  resultCode: z.union([z.literal(0), z.literal(3)]),
  result: z.array(Row).nullish(),
  failedItems: z.array(z.object({ index: z.number().int().nonnegative(), error: ErrorCode })).nullish(),
});

const sheetPath = (id: string) => `/sheets/${id}`;
const keyOf = (row: z.infer<typeof Row>, columnId: string) => {
  const value = row.cells.find((cell) => cell.columnId === columnId)?.value;
  return typeof value === 'string' ? value : '';
};

function asTable(sheet: Sheet): OutsideTable {
  return {
    id: sheet.id,
    name: sheet.name,
    url: sheet.permalink ?? null,
    rows: sheet.totalRowCount ?? null,
    columns: sheet.columns.map(outsideColumn),
  };
}

const permission: DestinationProblem = { messageKey: 'syncOut.smartsheet.permission', scope: 'sync' };
const full: DestinationProblem = { messageKey: 'syncOut.smartsheet.full', scope: 'sync' };
const value: DestinationProblem = { messageKey: 'syncOut.smartsheet.valueUnknown', scope: 'row' };
const invalidRow = 1034;

function rowProblem(code: number): DestinationProblem {
  if (code === 1061) return full;
  if (code === 1004 || code === 1045) return permission;
  return value;
}

async function readSheet(ctx: DestinationContext, id: string): Promise<Sheet | null> {
  try {
    return await ctx.http.send({
      method: 'GET',
      path: sheetPath(id),
      query: new URLSearchParams({ level: '2', pageSize: '1' }),
      schema: Sheet,
      idempotent: true,
    });
  } catch (error) {
    if (error instanceof DestinationError && error.status === 404) return null;
    throw error;
  }
}

async function readRows(ctx: DestinationContext, tableId: string, columnIds: string[]) {
  const schema = z.object({
    version: z.number(),
    totalRowCount: z.number().int().nonnegative(),
    rows: z.array(Row),
  });
  // Paginated sheet reads are positional.  Publish a snapshot only after every page agrees.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const rows = new Map<string, z.infer<typeof Row>>();
    let version: number | undefined;
    let total: number | undefined;
    for (let page = 1; ; page += 1) {
      const answer = await ctx.http.send({
        method: 'GET',
        path: sheetPath(tableId),
        query: new URLSearchParams({
          ...(columnIds.length ? { columnIds: columnIds.join(',') } : {}),
          page: String(page),
          pageSize: '500',
        }),
        schema,
        idempotent: true,
      });
      version ??= answer.version;
      total ??= answer.totalRowCount;
      if (answer.version !== version || answer.totalRowCount !== total) break;
      const previousSize = rows.size;
      for (const row of answer.rows) rows.set(row.id, row);
      if (rows.size === total) return [...rows.values()];
      if (rows.size === previousSize || rows.size > total) break;
    }
  }
  throw new DestinationError({ messageKey: 'syncOut.smartsheet.changing', scope: 'run' });
}

export async function readSmartsheetRows(
  ctx: DestinationContext,
  table: OutsideTable,
  keyColumn: OutsideColumn | undefined,
  insertMarkerColumn: OutsideColumn | undefined,
) {
  const columnIds = [keyColumn?.id, insertMarkerColumn?.id].filter((id): id is string => !!id);
  // Fetch only one column when neither system column exists.  Row IDs and hierarchy are still needed.
  const rows = await readRows(
    ctx,
    table.id,
    columnIds.length ? columnIds : table.columns.slice(0, 1).map((column) => column.id),
  );
  return rows.map((row) => ({
    id: row.id,
    parentId: row.parentId,
    key: keyColumn ? keyOf(row, keyColumn.id) : '',
    insertMarker: insertMarkerColumn ? keyOf(row, insertMarkerColumn.id) : '',
  }));
}

export function createSmartsheetDestination(): DestinationAdapter<'smartsheet'> {
  return {
    kind: 'smartsheet',
    limits: { ...LIMITS, writeBatch: 500, writeBatchBytes: 4 * 1024 * 1024, removeBatch: 100 },
    pacing: {
      perSecond: 4,
      waitMs: 60_000,
      key: (where, { token }) =>
        `${where.kind === 'smartsheet' ? where.region : ''} ${createHash('sha256').update(token).digest('hex')}`,
    },
    address: ({ region }) => SMARTSHEET_REGIONS[region],
    headers: ({ token }) => ({ authorization: `Bearer ${token}` }),
    secrets: ({ token }) => [token],

    problem(status, body, request) {
      const code = ErrorCode.safeParse(body).data?.errorCode;
      if (status === 401) return { messageKey: 'syncOut.smartsheet.token', scope: 'sync' };
      if (status === 403) return permission;
      if (status === 404 || status === 410) return { messageKey: 'syncOut.smartsheet.gone', scope: 'sync' };
      if (status === 429) return { messageKey: 'syncOut.destination.rateLimited', scope: 'run' };
      if (code === 1061) return full;
      if ((status === 400 || status === 422) && request.path.endsWith('/rows')) return value;
      return { messageKey: 'syncOut.destination.unreadable', scope: 'run' };
    },

    columnType,
    fit,
    keyFits: (column) => column.writable && column.type === 'TEXT_NUMBER',
    places,

    async describe(ctx, { table }) {
      if (!table.id) return null;
      const sheet = await readSheet(ctx, table.id);
      if (!sheet) return null;
      if (sheet.readOnly || !canWrite(sheet.accessLevel)) throw new DestinationError(permission);
      return asTable(sheet);
    },

    async createTable(ctx, destination, columns, claim) {
      const container = destination.container;
      if (!container)
        throw new DestinationError({ messageKey: 'syncOut.smartsheet.containerRequired', scope: 'sync' });

      const marker = `[riosoma:${claim.syncId}]`;
      const uncertain = { messageKey: 'syncOut.smartsheet.sheetOwnership', scope: 'sync' } as const;
      const seen = new Set<string>();
      let found: Sheet | undefined;
      for await (const item of containerSheets(ctx, container)) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        const sheet = await readSheet(ctx, item.id);
        if (!sheet) throw new DestinationError(uncertain);
        const matches = sheet.columns.filter((column) => column.description === marker);
        if (!matches.length) continue;
        if (matches.length !== 1 || found || claim.taken.includes(item.id))
          throw new DestinationError(uncertain);
        found = sheet;
      }
      if (found) {
        if (found.readOnly || !canWrite(found.accessLevel)) throw new DestinationError(permission);
        return asTable(found);
      }
      if (claim.pending) throw new DestinationError(uncertain);
      if (!(await writableContainer(ctx, container)))
        throw new DestinationError({ messageKey: 'syncOut.smartsheet.containerPermission', scope: 'sync' });

      const ordered = [...columns.filter((plan) => plan.primary), ...columns.filter((plan) => !plan.primary)];
      await claim.beforeCreate?.();
      const answer = await ctx.http
        .send({
          method: 'POST',
          path: `${containerPath(container)}/sheets`,
          body: {
            name: destination.table.name,
            columns: ordered.map((plan) => ({
              ...columnSpec(plan),
              ...(plan.fieldId === null && !plan.description ? { description: marker } : {}),
            })),
          },
          schema: Result(Sheet),
          idempotent: false,
        })
        .catch(async (error: unknown) => {
          if (error instanceof DestinationError && !error.unconfirmed) await claim.refused?.();
          throw error;
        });
      if (!answer.result.columns.some((column) => column.description === marker)) throw unreadable(true);
      const table = asTable(answer.result);
      const types = new Map(columns.map((plan) => [plan.name, columnType(plan)]));
      return {
        ...table,
        columns: table.columns.map((column) => ({ ...column, type: types.get(column.name) ?? column.type })),
      };
    },

    async addColumns(ctx, _destination, table, columns) {
      const count = table.columns.length + columns.length;
      if (count > LIMITS.columns || (table.rows !== null && table.rows * count > LIMITS.cells!))
        throw new DestinationError(full);

      const answer = await ctx.http.send({
        method: 'POST',
        path: `${sheetPath(table.id)}/columns`,
        body: columns.map((plan) => ({
          ...columnSpec({ ...plan, primary: false }),
          index: table.columns.length,
        })),
        schema: Result(z.array(Column)),
        idempotent: false,
      });
      const byTitle = new Map(answer.result.map((column) => [column.title, column]));
      return columns.map((plan) => {
        const column = byTitle.get(plan.name);
        if (!column) throw unreadable(true);
        return { ...outsideColumn(column), type: columnType({ ...plan, primary: false }) };
      });
    },

    async *keys(ctx, _destination, table, keyColumn) {
      const rows = await readRows(ctx, table.id, [keyColumn.id]);
      yield rows.map((row) => ({ externalId: row.id, key: keyOf(row, keyColumn.id) }));
    },

    async apply(ctx, _destination, table, keyColumn, columns, batch) {
      if (batch.op === 'remove') {
        // A child can be attached at any time.  The API cannot condition deletion on the hierarchy.
        return batch.rows.map(({ recordId }) => ({
          recordId,
          outcome: 'failed',
          problem: { messageKey: 'syncOut.smartsheet.manualRemoval', scope: 'row', params: { count: 1 } },
        }));
      }
      const path = `${sheetPath(table.id)}/rows`;
      const creating = batch.op === 'create';
      const insertMarkerColumn = table.insertMarkerColumn;
      if (creating && (!insertMarkerColumn || batch.rows.some((row) => !row.insertMarker)))
        throw new DestinationError({ messageKey: 'syncOut.smartsheet.rowOwnership', scope: 'sync' });
      if (creating && table.rows !== null) {
        const rows = table.rows + batch.rows.length;
        if (rows > LIMITS.rows || rows * table.columns.length > LIMITS.cells!)
          throw new DestinationError(full);
      }
      const body = batch.rows.map((row) => ({
        ...('externalId' in row ? { id: Number(row.externalId) } : { toBottom: true }),
        cells: [
          { columnId: Number(keyColumn.id), value: row.recordId },
          ...(creating && insertMarkerColumn
            ? [{ columnId: Number(insertMarkerColumn.id), value: row.insertMarker }]
            : []),
          ...columns.flatMap((column, index) =>
            column.column.writable
              ? [cellValue(column.column, column.write, row.cells[index] ?? { text: '' })]
              : [],
          ),
        ],
      }));
      const answer = await ctx.http.send({
        method: creating ? 'POST' : 'PUT',
        path,
        query: new URLSearchParams({ allowPartialSuccess: 'true' }),
        body,
        schema: RowResults,
        idempotent: !creating,
      });
      const successes = answer.result ?? [];
      const failures = new Map(answer.failedItems?.map(({ index, error }) => [index, error.errorCode]));
      const byKey = new Map(
        successes.map((row) => [creating ? keyOf(row, insertMarkerColumn!.id) : row.id, row]),
      );
      if (
        failures.size + successes.length !== batch.rows.length ||
        byKey.size !== successes.length ||
        new Set(successes.map((row) => row.id)).size !== successes.length ||
        [...failures.keys()].some((index) => index >= batch.rows.length)
      )
        throw unreadable(creating);

      return batch.rows.map((row, index): RowResult => {
        const code = failures.get(index);
        if (code !== undefined) {
          if (!creating && code === invalidRow) return { recordId: row.recordId, outcome: 'gone' };
          return { recordId: row.recordId, outcome: 'failed', problem: rowProblem(code) };
        }
        const match = byKey.get('externalId' in row ? row.externalId : row.insertMarker!);
        if (!match || (creating && keyOf(match, keyColumn.id) !== row.recordId)) throw unreadable(creating);
        const numberTextValues = columns.filter(
          (column, index) =>
            column.column.writable &&
            usesNumberText(column.column, column.write, row.cells[index] ?? { text: '' }),
        ).length;
        return {
          recordId: row.recordId,
          outcome: creating ? 'created' : 'updated',
          externalId: match.id,
          ...(numberTextValues ? { numberTextValues } : {}),
        };
      });
    },
  };
}
