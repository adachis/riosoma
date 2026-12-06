import { DestinationError, type ColumnPlan, type OutsideColumn } from '../destination.js';

export const SMARTSHEET_INSERT_MARKER_NAME = 'Riosoma insert marker';

export function insertMarkerPlan(syncId: string): ColumnPlan & { description: string } {
  return {
    fieldId: null,
    name: SMARTSHEET_INSERT_MARKER_NAME,
    kind: 'text',
    primary: false,
    description: `[riosoma-row-ownership:${syncId}]`,
  };
}

function rowOwnershipError(): DestinationError {
  return new DestinationError({ messageKey: 'syncOut.smartsheet.rowOwnership', scope: 'sync' });
}

export function findInsertMarkerColumn(
  columns: OutsideColumn[],
  description: string,
): OutsideColumn | undefined {
  const matches = columns.filter((column) => column.description === description);
  const [column] = matches;
  if (matches.length > 1 || (column && (!column.writable || column.type !== 'TEXT_NUMBER')))
    throw rowOwnershipError();
  return column;
}

interface TrackedRow {
  externalId: string | null;
  sentHash: string | null;
  insertMarker: string | null;
}

interface SheetRow {
  id: string;
  key: string;
  insertMarker: string;
  parentId?: string | null;
}

/** Reconcile one consistent read of the sheet against the source and the durable row map. */
export function planSmartsheetRows(
  sourceIds: ReadonlySet<string>,
  tracked: ReadonlyMap<string, TrackedRow>,
  rows: readonly SheetRow[],
) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const byKey = new Map<string, SheetRow[]>();
  const byMarker = new Map<string, SheetRow[]>();
  const parents = new Set<string>();
  const owners = new Set<string>();
  for (const row of rows) {
    if (row.parentId) parents.add(row.parentId);
    if (row.key) index(byKey, row.key, row);
    if (row.insertMarker) index(byMarker, row.insertMarker, row);
  }
  for (const entry of tracked.values()) {
    if (!entry.externalId) continue;
    if (owners.has(entry.externalId)) throw rowOwnershipError();
    owners.add(entry.externalId);
  }

  const active = new Map<string, { externalId: string; sentHash: string | null }>();
  const recovered: Array<{ recordId: string; externalId: string; sentHash: null; seenRun: null }> = [];
  const gone: string[] = [];
  let obsolete = 0;
  let children = 0;
  let unproven = 0;
  let confirmed = 0;
  for (const recordId of new Set([...tracked.keys(), ...sourceIds])) {
    const entry = tracked.get(recordId);
    const keyed = byKey.get(recordId) ?? [];
    const marked = entry?.insertMarker ? (byMarker.get(entry.insertMarker) ?? []) : [];
    if (keyed.length > 1 || marked.length > 1) throw rowOwnershipError();

    let row = entry?.externalId ? byId.get(entry.externalId) : undefined;
    if (entry && !entry.externalId) {
      // A create without a saved row ID can only recover through its own unique pending marker.
      row = marked[0];
      if (row) {
        if (row.key !== recordId || owners.has(row.id)) throw rowOwnershipError();
        owners.add(row.id);
        recovered.push({ recordId, externalId: row.id, sentHash: null, seenRun: null });
      }
      // With no row carrying the marker the insert POST never went out, so the pending entry is
      // retired below instead of blocking the run; the record is created again if it is still in
      // the view.  A keyed row without the marker is still ambiguous and stops for review below.
    }
    if (
      (keyed[0] && keyed[0].id !== row?.id) ||
      (marked[0] && marked[0].id !== row?.id) ||
      (row && entry?.insertMarker && row.insertMarker !== entry.insertMarker)
    )
      throw rowOwnershipError();

    if (!row) {
      if (entry) gone.push(recordId);
      continue;
    }
    confirmed++;
    if (sourceIds.has(recordId)) {
      const sentHash = row.key === recordId && entry?.externalId ? entry.sentHash : null;
      active.set(recordId, { externalId: row.id, sentHash });
    } else {
      obsolete++;
      if (parents.has(row.id)) children++;
      else if (!entry?.insertMarker) unproven++;
    }
  }

  return {
    active,
    recovered,
    gone,
    creates: sourceIds.size - active.size,
    tracked: confirmed,
    obsolete,
    children,
    unproven,
  };
}

function index(byValue: Map<string, SheetRow[]>, value: string, row: SheetRow): void {
  const matches = byValue.get(value);
  if (matches) matches.push(row);
  else byValue.set(value, [row]);
}
