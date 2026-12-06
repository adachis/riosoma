import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { AppError, isDateOnly, LIMITS, type ChoiceColor, type FieldOptionsOf } from '@riosoma/contracts';
import type { Note } from '../../core/report.js';
import { asText, choicesOf, linkPlan, note, valuePlan } from '../fields.js';
import type { ReaderFactory } from '../importer.js';
import type { FieldPlan, PlatformSource, SourceRecord, SourceSchema, SourceTable } from '../model.js';
import type { StagedFile } from '../uploads.js';
import {
  parseDdrXml,
  scanFmpxmlResult,
  streamFmpxmlRows,
  type DdrMetadata,
  type FmpDatabaseMeta,
  type FmpFieldMeta,
} from './xml.js';

const CHOICE_COLORS: readonly ChoiceColor[] = [
  'blue',
  'green',
  'orange',
  'purple',
  'teal',
  'pink',
  'yellow',
  'red',
  'brown',
  'gray',
];

const MAX_ROWS = 250_000;
const MAX_JOIN_VALUES = 500_000;
const MAX_METADATA_BYTES = 16 * 1024 ** 2;
const tooComplex = () => new AppError('validation_failed', 'import.platform.fileComplexity');

type DateOrder = 'mdy' | 'dmy' | 'ymd';

interface TableScan {
  file: StagedFile;
  tableId: string;
  tableName: string;
  database: FmpDatabaseMeta;
  fields: FmpFieldMeta[];
  rowCount: number;
  dateOrder: DateOrder;
  dateFormat: FieldOptionsOf<'date'>['dateFormat'];
  timeFormat: FieldOptionsOf<'date'>['timeFormat'];
  fieldStats: FieldScanStats[];
}

interface FieldScanStats {
  hasMultilineOrLong: boolean;
  hasNonNumeric: boolean;
  hasUnsafeNumber: boolean;
  hasInvalidTime: boolean;
  hasMultiRepeat: boolean;
  observedValues: Set<string>;
  observedOverflow: boolean;
  duplicateJoinValue: boolean;
  joinCounts?: Map<string, number>;
}

function fieldNameOf(name: string): string {
  return name.split('::').at(-1)!.toLowerCase();
}

function joinText(values: readonly string[]): string {
  return values
    .map((value) => value.trim())
    .filter(Boolean)
    .join(', ');
}

function hashJoinValue(text: string): string {
  return createHash('sha256').update(text).digest('base64url');
}

function joinKey(column: number, text: string): string {
  return `key:${column}:${hashJoinValue(text)}`;
}

function fieldStats(join: boolean): FieldScanStats {
  return {
    hasMultilineOrLong: false,
    hasNonNumeric: false,
    hasUnsafeNumber: false,
    hasInvalidTime: false,
    hasMultiRepeat: false,
    observedValues: new Set(),
    observedOverflow: false,
    duplicateJoinValue: false,
    ...(join ? { joinCounts: new Map<string, number>() } : {}),
  };
}

interface OrientedRelationship {
  childTableId: string;
  childColIndex: number;
  parentTableId: string;
  parentColIndex: number;
}

function stripXmlExt(name: string): string {
  const ext = extname(name);
  return (ext ? name.slice(0, -ext.length) : name).trim() || 'Table';
}

function detectDateOrder(pattern: string): {
  order: DateOrder;
  format: FieldOptionsOf<'date'>['dateFormat'];
} {
  const p = pattern.trim().toUpperCase();
  if (/^Y/.test(p)) return { order: 'ymd', format: 'iso' };
  if (/^D/.test(p)) return { order: 'dmy', format: 'european' };
  if (/^M/.test(p)) return { order: 'mdy', format: 'us' };
  return { order: 'mdy', format: 'local' };
}

function detectTimeFormat(pattern: string): FieldOptionsOf<'date'>['timeFormat'] {
  if (/a/i.test(pattern)) return '12h';
  if (/H/.test(pattern)) return '24h';
  return 'local';
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

/** Parses FileMaker dates (including dates before 1900) into `YYYY-MM-DD`. */
export function parseFileMakerDate(raw: string, order: DateOrder): string | null {
  const text = raw.trim();
  if (!text) return null;
  const iso = /^(\d{1,4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (iso && (iso[1]!.length === 4 || order === 'ymd')) {
    const candidate = `${pad(Number(iso[1]), 4)}-${pad(Number(iso[2]), 2)}-${pad(Number(iso[3]), 2)}`;
    return isDateOnly(candidate) ? candidate : null;
  }
  const parts = /^(\d{1,4})[/. -](\d{1,2})[/. -](\d{1,4})$/.exec(text);
  if (!parts) return null;
  const a = Number(parts[1]);
  const b = Number(parts[2]);
  const c = Number(parts[3]);
  let year: number;
  let month: number;
  let day: number;
  if (parts[1]!.length === 4 || order === 'ymd') {
    year = a;
    month = b;
    day = c;
  } else if (order === 'dmy') {
    day = a;
    month = b;
    year = c;
  } else {
    month = a;
    day = b;
    year = c;
  }
  if (year < 1 || year > 9999) return null;
  const candidate = `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;
  return isDateOnly(candidate) ? candidate : null;
}

function parseTimeParts(raw: string): { time: string; millis: string } | null {
  const text = raw.trim();
  if (!text) return null;
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?\s*(AM|PM)?$/i.exec(text);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = Number(m[2]);
  const second = Number(m[3] ?? '0');
  const millis = (m[4] ?? '').slice(0, 3).padEnd(3, '0');
  const ampm = m[5]?.toUpperCase();
  if (minute > 59 || second > 59) return null;
  if (ampm) {
    if (hour < 1 || hour > 12) return null;
    if (ampm === 'AM' && hour === 12) hour = 0;
    else if (ampm === 'PM' && hour < 12) hour += 12;
  } else if (hour > 23) {
    return null;
  }
  return { time: `${pad(hour, 2)}:${pad(minute, 2)}:${pad(second, 2)}`, millis };
}

/** Parses FileMaker 12h or 24h times into `HH:MM:SS`. */
export function parseFileMakerTime(raw: string): string | null {
  return parseTimeParts(raw)?.time ?? null;
}

/** Parses FileMaker timestamps (including pre-1900 years) into UTC ISO instants. */
export function parseFileMakerTimestamp(raw: string, order: DateOrder): string | null {
  const text = raw.trim();
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(text)) {
    if (!isDateOnly(text.slice(0, 10)) || Number(text.slice(11, 13)) > 23) return null;
    const parsed = Date.parse(text);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  }
  const space = text.search(/[ T]/);
  if (space < 0) {
    const day = parseFileMakerDate(text, order);
    if (!day) return null;
    return `${day}T00:00:00.000Z`;
  }
  const datePart = parseFileMakerDate(text.slice(0, space), order);
  const timePart = parseTimeParts(text.slice(space + 1));
  if (!datePart || !timePart) return null;
  return `${datePart}T${timePart.time}.${timePart.millis}Z`;
}

function isSafeNumericText(raw: string): { numeric: boolean; safe: boolean } {
  const text = raw.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    return { numeric: false, safe: false };
  }
  const num = Number(text);
  if (!Number.isFinite(num)) return { numeric: true, safe: false };
  // Check exact integer/significant-digit precision (15 significant digits in IEEE-754 double).
  if (/^[+-]?\d+$/.test(text)) {
    return { numeric: true, safe: Math.abs(num) <= Number.MAX_SAFE_INTEGER };
  }
  const mantissa = text.replace(/^[+-]/, '').split(/[eE]/)[0]!;
  const significant = mantissa.replace('.', '').replace(/^0+/, '').replace(/0+$/, '');
  // Preserve nonzero values below the normal double range, where precision falls off to zero.
  const underflows = significant.length > 0 && Math.abs(num) < 2 ** -1022;
  return { numeric: true, safe: !underflows && significant.length <= 15 };
}

class FileMakerSource implements PlatformSource {
  readonly platform = 'filemaker' as const;
  private cachedSchema: SourceSchema | null = null;
  private scansById = new Map<string, TableScan>();
  private parentRefCols = new Map<string, Set<number>>();

  constructor(
    private readonly tableFiles: readonly StagedFile[],
    private readonly ddrFile: StagedFile | null,
    private readonly signal?: AbortSignal,
  ) {}

  async schema(): Promise<SourceSchema> {
    if (this.cachedSchema) return this.cachedSchema;
    if (!this.tableFiles.length) throw new AppError('validation_failed', 'import.platform.noTables');

    const baseNotes: Note[] = [];
    let ddr: DdrMetadata | null = null;
    if (this.ddrFile) {
      ddr = await parseDdrXml(this.ddrFile.path, this.signal);
    }

    // First scan metadata and rows (streaming) for each table XML file.
    const rawScans: Array<{
      file: StagedFile;
      meta: Awaited<ReturnType<typeof scanFmpxmlResult>>;
      stats: FieldScanStats[];
      rowCount: number;
    }> = [];

    const joinFieldNames = new Set(
      ddr?.relationships.flatMap((rel) => [fieldNameOf(rel.leftField), fieldNameOf(rel.rightField)]),
    );
    const choiceFieldNames = new Set(
      [...(ddr?.layoutBindings.keys() ?? [])].map((key) => fieldNameOf(key.split('\0').at(-1)!)),
    );
    let joinValues = 0;
    let choiceBytes = 0;
    let metadataBytes = 0;
    let totalRows = 0;
    for (const file of this.tableFiles) {
      let rowCount = 0;
      let stats: FieldScanStats[] = [];
      let choiceColumns: boolean[] = [];
      const meta = await scanFmpxmlResult(
        file.path,
        (row, header) => {
          if (rowCount++ === 0) {
            stats = header.fields.map((field) => fieldStats(joinFieldNames.has(fieldNameOf(field.name))));
            choiceColumns = header.fields.map((field) => choiceFieldNames.has(fieldNameOf(field.name)));
          }
          if (++totalRows > MAX_ROWS) throw tooComplex();
          for (let i = 0; i < header.fields.length; i++) {
            const field = header.fields[i]!;
            const st = stats[i]!;
            const colValues = row.cells[i] ?? [];
            if (colValues.length > 1) st.hasMultiRepeat = true;
            const joined = joinText(colValues);
            if (!joined) continue;
            if (st.joinCounts) {
              const key = hashJoinValue(joined);
              const count = st.joinCounts.get(key) ?? 0;
              if (count) st.duplicateJoinValue = true;
              else if (++joinValues > MAX_JOIN_VALUES) throw tooComplex();
              st.joinCounts.set(key, count + 1);
            }
            if (field.type === 'TEXT') {
              if (joined.length > 255 || /[\r\n]/.test(joined)) st.hasMultilineOrLong = true;
            } else if (field.type === 'NUMBER') {
              const check = isSafeNumericText(joined);
              if (!check.numeric) st.hasNonNumeric = true;
              else if (!check.safe) st.hasUnsafeNumber = true;
            } else if (field.type === 'TIME') {
              if (parseFileMakerTime(joined) === null) st.hasInvalidTime = true;
            }
            if (choiceColumns[i] && !st.observedOverflow) {
              for (const part of colValues.flatMap((value) => value.split(/\r\n|\r|\n/))) {
                const name = part.trim();
                if (!name || st.observedValues.has(name)) continue;
                if (name.length > LIMITS.nameLength || st.observedValues.size >= LIMITS.choicesPerField) {
                  st.observedOverflow = true;
                  st.observedValues.clear();
                  break;
                }
                choiceBytes += Buffer.byteLength(name) + 64;
                if (choiceBytes > MAX_METADATA_BYTES) throw tooComplex();
                st.observedValues.add(name);
              }
            }
          }
        },
        this.signal,
      );

      if (!stats.length) stats = meta.fields.map(() => fieldStats(false));
      metadataBytes += meta.fields.reduce(
        (size, field) => size + Buffer.byteLength(field.name) + Buffer.byteLength(field.type) + 128,
        0,
      );
      if (metadataBytes > MAX_METADATA_BYTES) throw tooComplex();

      rawScans.push({ file, meta, stats, rowCount });
    }

    // Choose unambiguous table names across the uploaded exports.
    const layoutCounts = new Map<string, number>();
    for (const item of rawScans) {
      const layout = item.meta.database.layout.trim();
      if (layout) layoutCounts.set(layout.toLowerCase(), (layoutCounts.get(layout.toLowerCase()) ?? 0) + 1);
    }

    const scans: TableScan[] = rawScans.map((item, idx) => {
      const layout = item.meta.database.layout.trim();
      const stem = stripXmlExt(item.file.name);
      const uniqueLayout = layout && (layoutCounts.get(layout.toLowerCase()) ?? 0) === 1;
      const tableName = uniqueLayout ? layout : stem;
      const { order, format } = detectDateOrder(item.meta.database.dateFormat);
      const timeFormat = detectTimeFormat(item.meta.database.timeFormat);
      const scan: TableScan = {
        file: item.file,
        tableId: `fm_${idx}`,
        tableName,
        database: item.meta.database,
        fields: item.meta.fields,
        rowCount: item.rowCount,
        dateOrder: order,
        dateFormat: format,
        timeFormat,
        fieldStats: item.stats,
      };
      this.scansById.set(scan.tableId, scan);
      return scan;
    });

    // Map DDR table names / table occurrences -> imported TableScan.
    const resolveTable = (name: string): TableScan | undefined => {
      const direct = scans.find((s) => s.tableName.toLowerCase() === name.toLowerCase());
      if (direct) return direct;
      const layoutMatch = scans.find((s) => s.database.layout.trim().toLowerCase() === name.toLowerCase());
      if (layoutMatch) return layoutMatch;
      const baseName = ddr?.tableOccurrences.get(name);
      if (baseName) {
        return scans.find(
          (s) =>
            s.tableName.toLowerCase() === baseName.toLowerCase() ||
            s.database.layout.trim().toLowerCase() === baseName.toLowerCase(),
        );
      }
      return undefined;
    };

    const resolveFieldIndex = (scan: TableScan, fieldName: string): number => {
      const idx = scan.fields.findIndex((f) => f.name.toLowerCase() === fieldName.toLowerCase());
      if (idx >= 0) return idx;
      return scan.fields.findIndex(
        (f) => f.name.split('::').at(-1)!.toLowerCase() === fieldName.toLowerCase(),
      );
    };

    // Orient DDR relationships into child -> parent link plans.
    const linkByChildCol = new Map<string, OrientedRelationship>();
    let relationshipValues = 0;
    let relationshipLinks = 0;
    let outsideRelationships = 0;

    if (ddr) {
      for (const rel of ddr.relationships) {
        const leftScan = resolveTable(rel.leftTable);
        const rightScan = resolveTable(rel.rightTable);
        if (!leftScan || !rightScan || leftScan === rightScan) {
          if (leftScan || rightScan) outsideRelationships++;
          continue;
        }
        const leftIdx = resolveFieldIndex(leftScan, rel.leftField);
        const rightIdx = resolveFieldIndex(rightScan, rel.rightField);
        if (leftIdx < 0 || rightIdx < 0) continue;
        const leftStats = leftScan.fieldStats[leftIdx]!;
        const rightStats = rightScan.fieldStats[rightIdx]!;

        // Prefer the table whose join column has unique non-empty values as the parent target.
        let parent = leftScan;
        let parentCol = leftIdx;
        let child = rightScan;
        let childCol = rightIdx;
        if (leftStats.duplicateJoinValue && !rightStats.duplicateJoinValue) {
          parent = rightScan;
          parentCol = rightIdx;
          child = leftScan;
          childCol = leftIdx;
        } else if (!leftStats.duplicateJoinValue && !rightStats.duplicateJoinValue) {
          // If both are unique, prefer the table with fewer rows or matching `id` field name as parent.
          const leftIsId =
            /^(?:id|pk|.*_id)$/i.test(leftScan.fields[leftIdx]!.name) &&
            !/fk/i.test(leftScan.fields[leftIdx]!.name);
          const rightIsId =
            /^(?:id|pk|.*_id)$/i.test(rightScan.fields[rightIdx]!.name) &&
            !/fk/i.test(rightScan.fields[rightIdx]!.name);
          if (rightIsId && !leftIsId) {
            parent = rightScan;
            parentCol = rightIdx;
            child = leftScan;
            childCol = leftIdx;
          }
        }

        const key = `${child.tableId}\u0000${childCol}`;
        if (!linkByChildCol.has(key)) {
          const parentCols = this.parentRefCols.get(parent.tableId) ?? new Set<number>();
          relationshipValues += child.rowCount + (parentCols.has(parentCol) ? 0 : parent.rowCount);
          if (relationshipValues > MAX_JOIN_VALUES) throw tooComplex();
          // Bound the expanded join, including the inverse field, before queuing any link writes.
          const parentCounts = parent.fieldStats[parentCol]!.joinCounts;
          for (const [value, children] of child.fieldStats[childCol]!.joinCounts ?? []) {
            const parents = parentCounts?.get(value) ?? 0;
            if (!parents) continue;
            relationshipLinks += parents * children;
            if (relationshipLinks > MAX_JOIN_VALUES || Math.max(parents, children) > LIMITS.linksPerCell)
              throw tooComplex();
          }
          parentCols.add(parentCol);
          this.parentRefCols.set(parent.tableId, parentCols);
          linkByChildCol.set(key, {
            childTableId: child.tableId,
            childColIndex: childCol,
            parentTableId: parent.tableId,
            parentColIndex: parentCol,
          });
        }
      }
    }

    for (const scan of scans) {
      for (const stats of scan.fieldStats) delete stats.joinCounts;
    }

    if (outsideRelationships > 0) {
      baseNotes.push(
        note('changed', 'import.platform.report.filemakerRelationshipsOutside', {
          count: outsideRelationships,
        }),
      );
    }

    const tables: SourceTable[] = scans.map((scan) => {
      const ddrBaseName = ddr?.tableOccurrences.get(scan.tableName) ?? scan.tableName;
      const ddrTableFields = ddr?.baseFields.get(ddrBaseName) ?? ddr?.baseFields.get(scan.tableName);
      const fields: FieldPlan[] = [];
      let primaryId: string | null = null;

      for (let i = 0; i < scan.fields.length; i++) {
        const meta = scan.fields[i]!;
        const stats = scan.fieldStats[i]!;
        const fieldId = `col:${i}`;
        const fieldName = meta.name.trim() || `Field ${i + 1}`;
        const sourceField = { id: fieldId, name: fieldName };
        const notes: Note[] = [];

        const ddrField = ddrTableFields?.get(fieldName.toLowerCase());
        if (ddrField && /^calculated$/i.test(ddrField.fieldType)) {
          notes.push(note('changed', 'import.platform.report.triggerFormula'));
        } else if (ddrField && /^summary$/i.test(ddrField.fieldType)) {
          notes.push(note('changed', 'import.platform.report.valueSnapshot'));
        }

        const rel = linkByChildCol.get(`${scan.tableId}\u0000${i}`);
        if (rel) {
          const parent = this.scansById.get(rel.parentTableId)!;
          const single = !parent.fieldStats[rel.parentColIndex]!.duplicateJoinValue;
          const link = linkPlan(sourceField, rel.parentTableId, null, single, (value) => {
            const text = joinText(Array.isArray(value) ? value : [String(value ?? '')]);
            return text ? [joinKey(rel.parentColIndex, text)] : [];
          });
          link.notes.push(...notes);
          fields.push(link);
          continue;
        }

        const binding =
          ddr?.layoutBindings.get(`${ddrBaseName}\u0000${fieldName}`.toLowerCase()) ??
          ddr?.layoutBindings.get(`${scan.tableName}\u0000${fieldName}`.toLowerCase());
        const vl = binding ? ddr?.valueLists.get(binding.valueList) : undefined;

        if (vl && (vl.values.length > 0 || stats.observedValues.size > 0 || stats.observedOverflow)) {
          const combined =
            stats.observedOverflow || vl.values.length > LIMITS.choicesPerField
              ? []
              : [...new Set([...vl.values, ...stats.observedValues])];
          if (combined.length > 0 && combined.length <= LIMITS.choicesPerField && !stats.observedOverflow) {
            const { choices, byName } = choicesOf(
              combined.map((name, idx) => ({ name, color: CHOICE_COLORS[idx % CHOICE_COLORS.length]! })),
            );
            const multi = binding!.multi || meta.maxRepeat > 1 || stats.hasMultiRepeat;
            if (multi) {
              if (stats.observedValues.size > vl.values.length) {
                notes.push(note('changed', 'import.platform.report.selectExpanded'));
              }
              fields.push(
                valuePlan(
                  sourceField,
                  { type: 'multipleSelect', options: { choices } },
                  (value) => {
                    const rawParts = Array.isArray(value)
                      ? value.map(String)
                      : typeof value === 'string'
                        ? value.split(/\r\n|\r|\n/)
                        : [];
                    const parts = rawParts.map((v) => v.trim()).filter(Boolean);
                    if (!parts.length) return null;
                    const ids = parts.map((p) => byName.get(p)).filter((id): id is string => Boolean(id));
                    return ids.length ? ids : null;
                  },
                  notes,
                ),
              );
              continue;
            }
            fields.push(
              valuePlan(
                sourceField,
                { type: 'singleSelect', options: { choices } },
                (value) => {
                  if (typeof value !== 'string' || !value.trim()) return null;
                  return byName.get(value.trim()) ?? value.trim();
                },
                notes,
              ),
            );
            continue;
          }
          notes.push(
            note('changed', 'import.platform.report.tooManyChoices', { max: LIMITS.choicesPerField }),
          );
        }

        if (meta.maxRepeat > 1 || stats.hasMultiRepeat) {
          notes.push(note('changed', 'import.platform.report.filemakerRepeatingText'));
          fields.push(
            valuePlan(
              sourceField,
              stats.hasMultilineOrLong
                ? { type: 'longText', options: { richText: false } }
                : { type: 'text', options: {} },
              asText,
              notes,
            ),
          );
          if (primaryId === null && !stats.hasMultilineOrLong) primaryId = fieldId;
          continue;
        }

        const plan = this.planScalarField(sourceField, meta, stats, scan, notes);
        fields.push(plan);
        if (primaryId === null && plan.kind === 'value' && plan.spec.type !== 'longText') {
          primaryId = fieldId;
        }
      }

      if (primaryId === null) {
        primaryId = fields[0]?.source.id ?? null;
      }

      return {
        id: scan.tableId,
        name: scan.tableName,
        recordCount: scan.rowCount,
        primary: primaryId,
        fields,
        views: [],
        notes: [],
      };
    });

    for (const scan of scans) scan.fieldStats = [];
    this.cachedSchema = { tables, notes: baseNotes };
    return this.cachedSchema;
  }

  private planScalarField(
    sourceField: { id: string; name: string },
    meta: FmpFieldMeta,
    stats: FieldScanStats,
    scan: TableScan,
    notes: Note[],
  ): FieldPlan {
    switch (meta.type) {
      case 'NUMBER':
        if (stats.hasNonNumeric || stats.hasUnsafeNumber) {
          if (stats.hasNonNumeric) notes.push(note('changed', 'import.platform.report.textNumber'));
          if (stats.hasUnsafeNumber)
            notes.push(note('changed', 'import.platform.report.numberPrecisionText'));
          return valuePlan(sourceField, { type: 'text', options: {} }, asText, notes);
        }
        return valuePlan(
          sourceField,
          { type: 'number', options: { precision: null, thousands: true, allowNegative: true } },
          (value) => {
            if (typeof value !== 'string' || !value.trim()) return null;
            const n = Number(value.trim());
            return Number.isFinite(n) ? n : value;
          },
          notes,
        );

      case 'DATE':
        return valuePlan(
          sourceField,
          {
            type: 'date',
            options: {
              includeTime: false,
              dateFormat: scan.dateFormat,
              timeFormat: 'local',
              timeZone: 'client',
            },
          },
          (value) => (typeof value === 'string' ? parseFileMakerDate(value, scan.dateOrder) : null),
          notes,
        );

      case 'TIME':
        if (stats.hasInvalidTime) {
          notes.push(note('changed', 'import.platform.report.timeText'));
          return valuePlan(sourceField, { type: 'text', options: {} }, asText, notes);
        }
        return valuePlan(
          sourceField,
          { type: 'time', options: { timeFormat: scan.timeFormat } },
          (value) => (typeof value === 'string' ? parseFileMakerTime(value) : null),
          notes,
        );

      case 'TIMESTAMP':
        notes.push(note('changed', 'import.platform.report.taskDate'));
        return valuePlan(
          sourceField,
          {
            type: 'date',
            options: {
              includeTime: true,
              dateFormat: scan.dateFormat,
              timeFormat: scan.timeFormat,
              timeZone: 'UTC',
            },
          },
          (value) => (typeof value === 'string' ? parseFileMakerTimestamp(value, scan.dateOrder) : null),
          notes,
        );

      case 'CONTAINER':
        notes.push(note('changed', 'import.platform.report.filemakerContainerText'));
        return valuePlan(sourceField, { type: 'text', options: {} }, asText, notes);

      case 'TEXT':
      default:
        if (stats.hasMultilineOrLong) {
          return valuePlan(sourceField, { type: 'longText', options: { richText: false } }, asText, notes);
        }
        return valuePlan(sourceField, { type: 'text', options: {} }, asText, notes);
    }
  }

  async *records(table: SourceTable): AsyncGenerator<SourceRecord[]> {
    const scan = this.scansById.get(table.id);
    if (!scan) return;
    const parentCols = this.parentRefCols.get(scan.tableId) ?? [];
    let rowIndex = 0;

    for await (const batch of streamFmpxmlRows(scan.file.path, 200, this.signal)) {
      const records: SourceRecord[] = [];
      for (const row of batch) {
        const values: Record<string, unknown> = {};
        for (let i = 0; i < scan.fields.length; i++) {
          const parts = row.cells[i] ?? [];
          if (!parts.length) continue;
          const nonEmpty = parts.filter((part) => part !== '');
          if (!nonEmpty.length) continue;
          values[`col:${i}`] = nonEmpty.length > 1 ? nonEmpty : nonEmpty[0]!;
        }
        const aliases: string[] = [];
        for (const column of parentCols) {
          const text = joinText(row.cells[column] ?? []);
          if (text) aliases.push(joinKey(column, text));
        }
        records.push({ id: `row:${rowIndex++}`, values, aliases });
      }
      yield records;
    }
  }
}

export const filemakerReader: ReaderFactory = (context) => {
  const upload = context.credential.kind === 'upload' ? context.credential.upload : null;
  const tableFiles = upload?.files.filter((file) => file.role === 'table') ?? [];
  const ddrFile = upload?.files.find((file) => file.role === 'ddr') ?? null;
  return {
    bases: async () => [],
    kept: async () => context.credential,
    source() {
      if (!upload) throw new AppError('not_found', 'import.platform.uploadUnavailable');
      return new FileMakerSource(tableFiles, ddrFile, context.signal);
    },
  };
};
