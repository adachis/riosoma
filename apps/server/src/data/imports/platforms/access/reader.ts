import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { AppError, isDateOnly, LIMITS, PLATFORM_IMPORT_LIMITS, type ChoiceColor } from '@riosoma/contracts';
import { ColumnTypes } from 'mdb-reader';
import type { Attachment } from '../../core/files.js';
import type { Note } from '../../core/report.js';
import {
  asNumber,
  asText,
  choicesOf,
  filesPlan,
  linkPlan,
  note,
  omitted,
  precisionOf,
  valuePlan,
} from '../fields.js';
import type { ReaderFactory } from '../importer.js';
import type { FieldPlan, PlatformSource, SourceRecord, SourceSchema, SourceTable } from '../model.js';
import { decodeAccessAttachment, MAX_STORED_ATTACHMENT_BYTES } from './attachment.js';
import {
  JetFile,
  tooComplex,
  validateAccessHeader,
  type JetColumn,
  type JetRow,
  type JetTable,
} from './jet.js';
import { parseAccessValueList, parseLvProp, type AccessColumnProps } from './lvprop.js';
import { openPagedFileBuffer, type PagedFileBuffer } from './paged-buffer.js';

const PAGE_LIMIT = 200;
const MAX_ROWS = 250_000;
const MAX_METADATA_ROWS = 16_384;
const MAX_METADATA_BYTES = 16 * 1024 ** 2;
const MAX_FLAT_ROWS = 200_000;
const MAX_FLAT_TABLES = 1_000;
const MAX_RELATIONSHIP_VALUES = 500_000;
const MAX_BATCH_BYTES = 2 * 1024 ** 2;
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

interface RelationshipEdge {
  parentTable: string;
  parentColumn: string;
}

interface ComplexColumnInfo {
  table: JetTable;
  kind: 'attachment' | 'multiValue';
  fkColumn: string;
  valueColumn: string;
}

interface TablePlanContext {
  page: number;
  complex: Map<string, ComplexColumnInfo>;
  parentKeys: string[];
}

function joinKey(column: string, value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const text = value instanceof Date ? formatDateValue(value) : String(value);
  if (text === null) return null;
  return 'key:' + createHash('sha256').update(column).update('\0').update(text).digest('base64url');
}

function accessPrecision(value: number | undefined, fallback: number): number {
  return precisionOf(value === 255 ? undefined : value) ?? fallback;
}

function boundedRows(table: JetTable, limit = MAX_METADATA_ROWS): Iterable<JetRow> {
  if (table.rowCount > limit) throw tooComplex();
  return table.rows();
}

function isSafeNumberString(text: string): boolean {
  const trimmed = text.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return false;
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return false;
  const [intPart = '', fracPart = ''] = trimmed.replace(/^-/, '').split('.');
  const digits = `${intPart.replace(/^0+/, '')}${fracPart.replace(/0+$/, '')}`;
  if (digits.length > 15) return false;
  if (!fracPart && Math.abs(num) > Number.MAX_SAFE_INTEGER) return false;
  return true;
}

function isSafeBigInt(value: bigint): boolean {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER);
}

/** Converts Access HTML rich text (`TextFormat = 1`) to Riosoma's Markdown subset. */
export function accessRichTextToMarkdown(html: string): string {
  const decodeCodePoint = (entity: string, code: number) =>
    code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : entity;
  const decodeEntities = (text: string) =>
    text
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&#(\d+);/g, (entity, code: string) => decodeCodePoint(entity, Number(code)))
      .replace(/&#x([\da-f]+);/gi, (entity, hex: string) =>
        decodeCodePoint(entity, Number.parseInt(hex, 16)),
      );

  const markers: Record<string, string> = {
    b: '**',
    strong: '**',
    i: '*',
    em: '*',
    s: '~~',
    del: '~~',
    strike: '~~',
  };
  let href: string | null = null;
  const text = html.replace(/\r\n?|<[^<>]*>/g, (token) => {
    if (token[0] === '\r') return '\n';
    const tag = /^<(\/?)([a-z][\w-]*)\b/i.exec(token);
    if (!tag) return '';
    const closing = tag[1] === '/';
    const name = tag[2]!.toLowerCase();
    if (name === 'br' || (closing && /^(?:div|p|h[1-6]|blockquote|tr|li)$/.test(name))) return '\n';
    if (name === 'li') return '- ';
    if (name === 'a') {
      if (!closing) {
        href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(token)?.slice(1).find(Boolean) ?? null;
        return href ? '[' : '';
      }
      const found = href;
      href = null;
      return found ? `](${found})` : '';
    }
    return Object.hasOwn(markers, name) ? markers[name]! : '';
  });
  return decodeEntities(text)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Parses Access hyperlink strings (`display#address#subAddress#screenTip`) into a URL. */
export function parseAccessHyperlink(raw: string): { url: string | null; hasLabel: boolean } {
  const parts = raw.split('#', 3);
  if (parts.length < 2) {
    const trimmed = raw.trim();
    return { url: /^https?:\/\/|^mailto:/i.test(trimmed) ? trimmed : null, hasLabel: false };
  }
  const display = (parts[0] ?? '').trim();
  const address = (parts[1] ?? '').trim();
  const sub = (parts[2] ?? '').trim();
  let url = address ? (sub ? `${address}#${sub}` : address) : display;
  if (!url) return { url: null, hasLabel: false };
  if (/^www\./i.test(url)) url = `https://${url}`;
  const hasLabel = Boolean(display && display !== url && display !== address);
  return { url, hasLabel };
}

function formatDateValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    // `mdb-reader` formats DateTimeExtended as `YYYY.MM.DD HH:mm:ss.nnnnnnnnn`.
    const ext = /^(\d{4})\.(\d{2})\.(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/.exec(trimmed);
    if (ext) {
      const ms = (ext[7] ?? '').slice(0, 3).padEnd(3, '0');
      const day = `${ext[1]}-${ext[2]}-${ext[3]}`;
      const iso = `${day}T${ext[4]}:${ext[5]}:${ext[6]}.${ms}Z`;
      return isDateOnly(day) && Number(ext[4]) < 24 && Number.isFinite(Date.parse(iso)) ? iso : null;
    }
    return null;
  }
  return null;
}

export function checkAccessFile(filePath: string): void {
  const paged = openPagedFileBuffer(filePath);
  try {
    if (paged.size > PLATFORM_IMPORT_LIMITS.uploadBytes) throw tooComplex();
    validateAccessHeader(paged.buffer);
  } finally {
    paged.close();
  }
}

class AccessSource implements PlatformSource {
  readonly platform = 'access' as const;
  private paged: PagedFileBuffer | null = null;
  private file: JetFile | null = null;
  private cachedSchema: SourceSchema | null = null;
  private tableMeta = new Map<string, TablePlanContext>();

  constructor(
    private readonly filePath: string,
    private readonly signal?: AbortSignal,
  ) {}

  private open(): JetFile {
    if (this.file) return this.file;
    const paged = openPagedFileBuffer(this.filePath);
    try {
      if (paged.size > PLATFORM_IMPORT_LIMITS.uploadBytes) throw tooComplex();
      this.file = new JetFile(paged.buffer);
      this.paged = paged;
      return this.file;
    } catch (error) {
      paged.close();
      throw error;
    }
  }

  close(): void {
    this.file = null;
    this.paged?.close();
    this.paged = null;
    this.cachedSchema = null;
    this.tableMeta.clear();
  }

  async schema(): Promise<SourceSchema> {
    if (this.cachedSchema) return this.cachedSchema;
    const file = this.open();
    const baseNotes: Note[] = [];
    const flatBackingTables = new Set<string>();
    const complexInfoByTable = new Map<string, Map<string, ComplexColumnInfo>>();
    const tablePropsByName = new Map<string, Map<string, AccessColumnProps>>();
    const tablePageByName = new Map<string, number>();
    const tableNameByPage = new Map<number, string>();
    const normalTables: string[] = [];
    const systemTables: string[] = [];
    const linkedTables: string[] = [];

    const catalog = file.catalog();
    const catalogColumns = catalog.select(['Id', 'Name', 'Type', 'Flags']);
    const propsColumn = catalog.select(['LvProp']);
    let metadataBytes = 0;
    for (const entry of catalog.rows()) {
      const row = entry.read(catalogColumns);
      if (typeof row.Name !== 'string' || typeof row.Id !== 'number' || typeof row.Type !== 'number')
        continue;
      const type = row.Type & 0x7f;
      if (type === 6 || type === 1) {
        metadataBytes += Buffer.byteLength(row.Name) + 128;
        if (metadataBytes > MAX_METADATA_BYTES) throw tooComplex();
      }
      if (type === 6) linkedTables.push(row.Name);
      if (type !== 1) continue;
      const system = (Number(row.Flags) & 0x80000002) !== 0;
      const page = row.Id & 0xffffff;
      if (tablePageByName.has(row.Name) || tableNameByPage.has(page))
        throw new AppError('validation_failed', 'import.platform.malformedFile');
      (system ? systemTables : normalTables).push(row.Name);
      tablePageByName.set(row.Name, page);
      tableNameByPage.set(page, row.Name);
      if (system || /^MSys/i.test(row.Name) || !propsColumn.length) continue;
      const value = entry.read(propsColumn).LvProp;
      if (!Buffer.isBuffer(value)) continue;
      metadataBytes += value.length;
      if (metadataBytes > MAX_METADATA_BYTES) throw tooComplex();
      const parsed = parseLvProp(value);
      if (parsed.columns.size) tablePropsByName.set(row.Name, parsed.columns);
    }

    const complexPage = tablePageByName.get('MSysComplexColumns');
    if (complexPage !== undefined) {
      const table = file.table(complexPage);
      const columns = table.select([
        'ConceptualTableID',
        'FlatTableID',
        'ColumnName',
        'ComplexID',
        'ComplexTypeObjectID',
      ]);
      const flatTables = new Map<number, ComplexColumnInfo>();
      let flatRows = 0;
      for (const entry of boundedRows(table)) {
        const row = entry.read(columns);
        if (typeof row.ConceptualTableID !== 'number' || typeof row.FlatTableID !== 'number') continue;
        const conceptual = tableNameByPage.get(row.ConceptualTableID & 0xffffff);
        const flatPage = row.FlatTableID & 0xffffff;
        const flatName = tableNameByPage.get(flatPage);
        if (!flatName) continue;
        flatBackingTables.add(flatName);
        if (!conceptual) continue;
        let info = flatTables.get(flatPage);
        if (!info) {
          if (flatTables.size >= MAX_FLAT_TABLES) throw tooComplex();
          const flat = file.table(flatPage);
          metadataBytes += flat.columns.reduce(
            (size, column) => size + Buffer.byteLength(column.name) + 128,
            0,
          );
          if (metadataBytes > MAX_METADATA_BYTES) throw tooComplex();
          flatRows += flat.rowCount;
          if (flatRows > MAX_FLAT_ROWS) throw tooComplex();
          const attachment =
            flat.columns.some((column) => column.name === 'FileData' && column.type === ColumnTypes.OLE) &&
            flat.columns.some((column) => column.name === 'FileName');
          const fk = flat.columns.find(
            (column) => column.type === ColumnTypes.Long && !column.autoLong && column.name !== 'FileFlags',
          );
          const value = attachment
            ? 'FileData'
            : flat.columns.find((column) => column !== fk && !column.autoLong)?.name;
          if (!fk || !value) continue;
          info = {
            table: flat,
            kind: attachment ? 'attachment' : 'multiValue',
            fkColumn: fk.name,
            valueColumn: value,
          };
          flatTables.set(flatPage, info);
        }
        const map = complexInfoByTable.get(conceptual) ?? new Map<string, ComplexColumnInfo>();
        if (typeof row.ColumnName === 'string') map.set('name:' + row.ColumnName.toLowerCase(), info);
        for (const id of [row.ComplexID, row.ComplexTypeObjectID])
          if (typeof id === 'number') map.set('id:' + id, info);
        complexInfoByTable.set(conceptual, map);
      }
    }

    const userTables = normalTables.filter((name) => !/^MSys/i.test(name) && !flatBackingTables.has(name));
    if (userTables.length > PLATFORM_IMPORT_LIMITS.uploadFiles) throw tooComplex();
    const userTableSet = new Set(userTables);

    const skippedSystemCount = systemTables.length + normalTables.filter((n) => /^MSys/i.test(n)).length;
    if (skippedSystemCount > 0) {
      baseNotes.push(
        note('omitted', 'import.platform.report.accessSystemTablesSkipped', { count: skippedSystemCount }),
      );
    }
    if (linkedTables.length > 0) {
      baseNotes.push(
        note('omitted', 'import.platform.report.accessLinkedTablesSkipped', {
          count: linkedTables.length,
          tables: linkedTables.slice(0, 5).join(', '),
        }),
      );
    }

    if (!userTables.length) {
      throw new AppError('validation_failed', 'import.platform.noTables');
    }

    // Read relationships from MSysRelationships.
    const relationshipsByTable = new Map<string, Map<string, RelationshipEdge>>();
    const referencedByColumn = new Map<string, string[]>();
    let skippedCompositeRelationships = 0;

    const relationshipsPage = tablePageByName.get('MSysRelationships');
    if (relationshipsPage !== undefined) {
      const table = file.table(relationshipsPage);
      const columns = table.select([
        'szRelationship',
        'szObject',
        'szColumn',
        'szReferencedObject',
        'szReferencedColumn',
        'ccolumn',
      ]);
      const grouped = new Map<string, Array<Record<string, unknown>>>();
      for (const entry of boundedRows(table)) {
        const row = entry.read(columns);
        metadataBytes += Object.values(row).reduce<number>(
          (size, value) => size + (typeof value === 'string' ? Buffer.byteLength(value) : 0),
          128,
        );
        if (metadataBytes > MAX_METADATA_BYTES) throw tooComplex();
        const relName = typeof row.szRelationship === 'string' ? row.szRelationship : '';
        if (!relName) continue;
        const list = grouped.get(relName) ?? [];
        if (list.length < 2) list.push(row);
        grouped.set(relName, list);
      }
      for (const group of grouped.values()) {
        if (group.length !== 1 || Number(group[0]!.ccolumn ?? 1) > 1) {
          skippedCompositeRelationships++;
          continue;
        }
        const row = group[0]!;
        const childTable = typeof row.szObject === 'string' ? row.szObject : '';
        const childColumn = typeof row.szColumn === 'string' ? row.szColumn : '';
        const parentTable = typeof row.szReferencedObject === 'string' ? row.szReferencedObject : '';
        const parentColumn = typeof row.szReferencedColumn === 'string' ? row.szReferencedColumn : '';
        if (
          !childTable ||
          !childColumn ||
          !parentTable ||
          !parentColumn ||
          !userTableSet.has(childTable) ||
          !userTableSet.has(parentTable)
        )
          continue;
        const byCol = relationshipsByTable.get(childTable) ?? new Map<string, RelationshipEdge>();
        if (!byCol.has(childColumn)) {
          byCol.set(childColumn, { parentTable, parentColumn });
          relationshipsByTable.set(childTable, byCol);
          const refs = referencedByColumn.get(parentTable) ?? [];
          if (!refs.includes(parentColumn)) refs.push(parentColumn);
          referencedByColumn.set(parentTable, refs);
        }
      }
    }

    if (skippedCompositeRelationships > 0) {
      baseNotes.push(
        note('changed', 'import.platform.report.accessCompositeRelationships', {
          count: skippedCompositeRelationships,
        }),
      );
    }

    const tables: SourceTable[] = [];
    let rows = 0;
    let relationshipValues = 0;
    let choiceBytes = 0;
    for (const tableName of userTables) {
      const page = tablePageByName.get(tableName)!;
      const table = file.table(page);
      const columns = table.columns;
      metadataBytes += columns.reduce((size, column) => size + Buffer.byteLength(column.name) + 128, 0);
      if (metadataBytes > MAX_METADATA_BYTES) throw tooComplex();
      const props = tablePropsByName.get(tableName) ?? new Map<string, AccessColumnProps>();
      const complex = new Map<string, ComplexColumnInfo>();
      const catalogComplex = complexInfoByTable.get(tableName);
      for (const col of columns) {
        if (col.complexTypeId === undefined) continue;
        const info =
          catalogComplex?.get('name:' + col.name.toLowerCase()) ??
          catalogComplex?.get('id:' + col.complexTypeId);
        if (info) complex.set(col.name, info);
      }
      const relationships = relationshipsByTable.get(tableName) ?? new Map<string, RelationshipEdge>();
      const tableNotes: Note[] = [];
      const pkCols = referencedByColumn.get(tableName) ?? [];
      rows += table.rowCount;
      relationshipValues += table.rowCount * (relationships.size + pkCols.length);
      if (rows > MAX_ROWS || relationshipValues > MAX_RELATIONSHIP_VALUES) throw tooComplex();

      // Scan scalar precision across all rows and validate the live row count.
      const unsafePrecisionCols = new Set<string>();
      const precisionCols = columns.filter(
        (c) =>
          c.type === ColumnTypes.BigInt || c.type === ColumnTypes.Numeric || c.type === ColumnTypes.Currency,
      );
      let scanned = 0;
      for (const entry of table.rows()) {
        if (scanned++ % PAGE_LIMIT === 0) {
          this.signal?.throwIfAborted();
          await setImmediate();
        }
        for (const column of precisionCols) {
          if (unsafePrecisionCols.has(column.name)) continue;
          const value = entry.read([column])[column.name];
          if (
            (typeof value === 'bigint' && !isSafeBigInt(value)) ||
            (typeof value === 'string' && !isSafeNumberString(value))
          )
            unsafePrecisionCols.add(column.name);
        }
      }

      const fields: FieldPlan[] = [];
      let primaryId: string | null = null;
      for (const col of columns) {
        const colProps = props.get(col.name.toLowerCase());
        const fieldId = col.name;
        const sourceField = { id: fieldId, name: col.name };
        const rel = relationships.get(col.name);

        if (rel) {
          fields.push(
            linkPlan(sourceField, rel.parentTable, null, true, (value) => {
              const target = joinKey(rel.parentColumn, value);
              return target ? [target] : [];
            }),
          );
          continue;
        }

        const info = complex.get(col.name);
        const listed =
          colProps?.rowSourceType === 'Value List' && colProps.rowSource
            ? parseAccessValueList(colProps.rowSource)
            : [];

        // Multivalued lookups build choices from both the Value List and the flat table.
        if (info?.kind !== 'multiValue' && listed.length > 0 && listed.length <= LIMITS.choicesPerField) {
          const isMulti = Boolean(colProps?.allowMultipleValues || col.type === ColumnTypes.Complex);
          choiceBytes += listed.reduce((bytes, name) => bytes + Buffer.byteLength(name) + 64, 0);
          if (choiceBytes > MAX_METADATA_BYTES) throw tooComplex();
          const { choices, byName } = choicesOf(
            listed.map((name, idx) => ({ name, color: CHOICE_COLORS[idx % CHOICE_COLORS.length]! })),
          );
          if (isMulti) {
            fields.push(
              valuePlan(sourceField, { type: 'multipleSelect', options: { choices } }, (value) => {
                const items = Array.isArray(value)
                  ? value.map(String)
                  : typeof value === 'string' && value.trim()
                    ? value.split(',').map((s) => s.trim())
                    : [];
                const ids = items.map((item) => byName.get(item)).filter((id): id is string => Boolean(id));
                return ids.length ? ids : items.length ? items.join(', ') : null;
              }),
            );
            continue;
          }
          fields.push(
            valuePlan(sourceField, { type: 'singleSelect', options: { choices } }, (value) => {
              if (value === null || value === undefined || value === '') return null;
              const s = String(value);
              return byName.get(s) ?? s;
            }),
          );
          continue;
        }

        let choices: string[] = [];
        const choiceNotes: Note[] = [];
        if (info?.kind === 'multiValue') {
          const observed = new Set(listed);
          const listedCount = observed.size;
          const value = info.table.select([info.valueColumn]);
          let scanned = 0;
          let overflow =
            listedCount > LIMITS.choicesPerField || listed.some((name) => name.length > LIMITS.nameLength);
          for (const row of boundedRows(info.table, MAX_FLAT_ROWS)) {
            if (overflow) break;
            if (scanned++ % PAGE_LIMIT === 0) {
              this.signal?.throwIfAborted();
              await setImmediate();
            }
            const item = row.read(value)[info.valueColumn];
            if (item !== null && item !== undefined) {
              const name = String(item);
              if (name.length > LIMITS.nameLength) {
                overflow = true;
                break;
              }
              observed.add(name);
            }
            if (observed.size > LIMITS.choicesPerField) {
              overflow = true;
              break;
            }
          }
          if (overflow) {
            choiceNotes.push(note('changed', 'import.platform.report.selectText'));
          } else {
            choices = [...observed];
            if (colProps?.rowSourceType === 'Value List' && observed.size > listedCount)
              choiceNotes.push(note('changed', 'import.platform.report.selectExpanded'));
          }
          choiceBytes += choices.reduce((bytes, name) => bytes + Buffer.byteLength(name) + 64, 0);
          if (choiceBytes > MAX_METADATA_BYTES) throw tooComplex();
        }
        const plan = this.planColumn(
          col,
          colProps,
          info,
          unsafePrecisionCols.has(col.name),
          choices,
          choiceNotes,
        );
        fields.push(plan);

        if (primaryId === null && (col.autoLong || pkCols.includes(col.name))) {
          primaryId = fieldId;
        }
      }

      if (primaryId === null) {
        const firstValue = fields.find((f) => f.kind === 'value');
        primaryId = firstValue?.source.id ?? fields[0]?.source.id ?? null;
      }

      this.tableMeta.set(tableName, { page, complex, parentKeys: pkCols });

      tables.push({
        id: tableName,
        name: tableName,
        recordCount: table.rowCount,
        primary: primaryId,
        fields,
        views: [],
        notes: tableNotes,
      });
    }

    this.cachedSchema = { tables, notes: baseNotes };
    return this.cachedSchema;
  }

  private planColumn(
    col: JetColumn,
    colProps: AccessColumnProps | undefined,
    complex: ComplexColumnInfo | undefined,
    unsafePrecision: boolean,
    combined: string[],
    choiceNotes: Note[],
  ): FieldPlan {
    const field = { id: col.name, name: col.name };

    switch (col.type) {
      case ColumnTypes.Text:
        return valuePlan(field, { type: 'text', options: {} }, asText);

      case ColumnTypes.Memo: {
        const isHyperlink = col.hyperlink || ((colProps?.attributes ?? 0) & 0x8000) !== 0;
        if (isHyperlink) {
          let labelNoted = false;
          const created = valuePlan(field, { type: 'url', options: {} }, (value) => {
            if (typeof value !== 'string' || !value.trim()) return null;
            const parsed = parseAccessHyperlink(value);
            if (parsed.hasLabel && !labelNoted) {
              labelNoted = true;
              created.notes.push(note('changed', 'import.platform.report.linkLabels'));
            }
            return parsed.url;
          });
          return created;
        }
        const isRich = colProps?.textFormat === 1;
        if (isRich) {
          return valuePlan(
            field,
            { type: 'longText', options: { richText: true } },
            (value) => (typeof value === 'string' ? accessRichTextToMarkdown(value) : asText(value)),
            [note('changed', 'import.platform.report.richTextPlain')],
          );
        }
        return valuePlan(field, { type: 'longText', options: { richText: false } }, asText);
      }

      case ColumnTypes.Boolean:
        return valuePlan(field, { type: 'checkbox', options: { color: 'green' } }, (v) => v === true);

      case ColumnTypes.Byte:
        return valuePlan(
          field,
          { type: 'number', options: { precision: 0, thousands: false, allowNegative: false } },
          asNumber,
        );

      case ColumnTypes.Integer:
        return valuePlan(
          field,
          { type: 'number', options: { precision: 0, thousands: true, allowNegative: true } },
          asNumber,
        );

      case ColumnTypes.Long:
        if (col.autoLong) {
          return valuePlan(
            field,
            { type: 'number', options: { precision: 0, thousands: false, allowNegative: true } },
            asNumber,
            [],
            { kind: 'autoNumber' },
          );
        }
        if (colProps?.format?.toLowerCase() === 'percent') {
          return valuePlan(
            field,
            {
              type: 'percent',
              options: { precision: accessPrecision(colProps.decimalPlaces, 0), allowNegative: true },
            },
            asNumber,
          );
        }
        return valuePlan(
          field,
          { type: 'number', options: { precision: 0, thousands: true, allowNegative: true } },
          asNumber,
        );

      case ColumnTypes.Float:
      case ColumnTypes.Double:
        if (colProps?.format?.toLowerCase() === 'percent') {
          return valuePlan(
            field,
            {
              type: 'percent',
              options: { precision: accessPrecision(colProps.decimalPlaces, 2), allowNegative: true },
            },
            asNumber,
          );
        }
        return valuePlan(
          field,
          { type: 'number', options: { precision: null, thousands: true, allowNegative: true } },
          asNumber,
        );

      case ColumnTypes.BigInt:
      case ColumnTypes.Numeric:
        if (unsafePrecision) {
          return valuePlan(
            field,
            { type: 'text', options: {} },
            (value) => (value === null || value === undefined ? null : String(value)),
            [note('changed', 'import.platform.report.numberPrecisionText')],
          );
        }
        return valuePlan(
          field,
          {
            type: 'number',
            options: {
              precision: col.type === ColumnTypes.BigInt ? 0 : precisionOf(col.scale),
              thousands: true,
              allowNegative: true,
            },
          },
          (value) => {
            if (value === null || value === undefined) return null;
            if (typeof value === 'bigint') return Number(value);
            return asNumber(value);
          },
        );

      case ColumnTypes.Currency:
        if (unsafePrecision) {
          return valuePlan(
            field,
            { type: 'text', options: {} },
            (value) => (value === null || value === undefined ? null : String(value)),
            [note('changed', 'import.platform.report.numberPrecisionText')],
          );
        }
        return valuePlan(
          field,
          {
            type: 'currency',
            options: {
              code: 'USD',
              precision: accessPrecision(colProps?.decimalPlaces, 2),
              allowNegative: true,
            },
          },
          asNumber,
        );

      case ColumnTypes.DateTime:
      case ColumnTypes.DateTimeExtended:
        return valuePlan(
          field,
          {
            type: 'date',
            options: { includeTime: true, dateFormat: 'local', timeFormat: 'local', timeZone: 'UTC' },
          },
          formatDateValue,
        );

      case ColumnTypes.RepID:
        return valuePlan(field, { type: 'text', options: {} }, asText, [
          note('changed', 'import.platform.report.uuidText'),
        ]);

      case ColumnTypes.Complex: {
        if (!complex || complex.kind === 'attachment')
          return filesPlan(field, (value) => (Array.isArray(value) ? (value as Attachment[]) : []));
        if (combined.length > 0 && combined.length <= LIMITS.choicesPerField) {
          const { choices, byName } = choicesOf(
            combined.map((name, idx) => ({ name, color: CHOICE_COLORS[idx % CHOICE_COLORS.length]! })),
          );
          return valuePlan(
            field,
            { type: 'multipleSelect', options: { choices } },
            (value) => {
              const list = Array.isArray(value) ? value.map(String) : [];
              const ids = list.map((item) => byName.get(item)).filter((id): id is string => Boolean(id));
              return ids.length ? ids : null;
            },
            choiceNotes,
          );
        }
        return valuePlan(
          field,
          { type: 'longText', options: { richText: false } },
          (value) => (Array.isArray(value) && value.length ? value.map(String).join(', ') : null),
          choiceNotes.length ? choiceNotes : [note('changed', 'import.platform.report.anyText')],
        );
      }

      case ColumnTypes.OLE:
        return omitted(field, 'import.platform.report.accessOleSkipped');

      case ColumnTypes.Binary:
        return omitted(field, 'import.platform.report.typeUnsupported', { type: 'Binary' });

      default:
        return valuePlan(field, { type: 'text', options: {} }, asText, [
          note('changed', 'import.platform.report.anyText'),
        ]);
    }
  }

  async *records(sourceTable: SourceTable): AsyncGenerator<SourceRecord[]> {
    const meta = this.tableMeta.get(sourceTable.id);
    if (!meta) return;
    const table = this.open().table(meta.page);
    const selected = table.columns.filter(
      (col) => col.type !== ColumnTypes.Binary && col.type !== ColumnTypes.OLE,
    );

    // Index only FK and physical row location.  The scan never loads attachment contents.
    const flatIndexes = new Map<ComplexColumnInfo, Map<number, Array<[number, number]>>>();
    for (const info of meta.complex.values()) {
      if (flatIndexes.has(info)) continue;
      const groups = new Map<number, Array<[number, number]>>();
      const fk = info.table.select([info.fkColumn]);
      let scanned = 0;
      for (const row of boundedRows(info.table, MAX_FLAT_ROWS)) {
        if (scanned++ % PAGE_LIMIT === 0) {
          this.signal?.throwIfAborted();
          await setImmediate();
        }
        const key = row.read(fk)[info.fkColumn];
        if (typeof key !== 'number') continue;
        const group = groups.get(key) ?? [];
        group.push([row.page, row.index]);
        groups.set(key, group);
      }
      flatIndexes.set(info, groups);
    }

    const omittedFiles = new Map<string, number>();
    let batch: SourceRecord[] = [];
    let batchBytes = 0;
    let index = 0;
    for (const entry of table.rows()) {
      this.signal?.throwIfAborted();
      // Decode independently so a large row cannot accumulate unbounded memo or multi-value data.
      const values: Record<string, unknown> = Object.create(null);
      let rowBytes = 0;
      for (const col of selected) {
        let value = entry.read([col])[col.name];
        if (col.type === ColumnTypes.Complex && typeof value === 'number') {
          const info = meta.complex.get(col.name);
          const positions = info && flatIndexes.get(info)?.get(value);
          if (!info) {
            value = [
              { url: '', filename: 'attachment', size: null, problem: 'failed' },
            ] satisfies Attachment[];
          } else if (info.kind === 'attachment') {
            const columns = info.table.select(['FileName', 'FileData']);
            const attachments: Attachment[] = [];
            const omitted = (positions?.length ?? 0) - LIMITS.attachmentsPerCell;
            if (omitted > 0) omittedFiles.set(col.name, (omittedFiles.get(col.name) ?? 0) + omitted);
            for (const [page, row] of (positions ?? []).slice(0, LIMITS.attachmentsPerCell)) {
              attachments.push({
                url: '',
                filename: 'attachment',
                size: null,
                prepare: async () => {
                  try {
                    const data = info.table.at(page, row).read(columns, MAX_STORED_ATTACHMENT_BYTES);
                    return decodeAccessAttachment(data.FileData, data.FileName ?? 'attachment');
                  } catch {
                    return { url: '', filename: 'attachment', size: null, problem: 'failed' };
                  }
                },
              });
            }
            value = attachments;
          } else {
            const columns = info.table.select([info.valueColumn]);
            const items: string[] = [];
            for (const [page, row] of positions ?? []) {
              const item = info.table.at(page, row).read(columns)[info.valueColumn];
              if (item === null || item === undefined) continue;
              const text = String(item);
              rowBytes += Buffer.byteLength(text) + 32;
              if (rowBytes > MAX_BATCH_BYTES) throw tooComplex();
              items.push(text);
            }
            value = items;
          }
        }
        rowBytes += typeof value === 'string' ? Buffer.byteLength(value) + 32 : 64;
        if (Array.isArray(value)) rowBytes += value.length * 128;
        if (rowBytes > MAX_BATCH_BYTES) throw tooComplex();
        values[col.name] = value;
      }
      if (batch.length && batchBytes + rowBytes > MAX_BATCH_BYTES) {
        yield batch;
        batch = [];
        batchBytes = 0;
      }
      const aliases = meta.parentKeys.flatMap((column) => joinKey(column, values[column]) ?? []);
      batch.push({ id: `row:${index++}`, values, aliases });
      batchBytes += rowBytes;
      if (batch.length === PAGE_LIMIT) {
        yield batch;
        batch = [];
        batchBytes = 0;
      }
    }
    if (batch.length) yield batch;
    for (const field of sourceTable.fields) {
      const count = omittedFiles.get(field.source.id);
      if (count)
        field.notes.push(
          note('omitted', 'import.platform.report.filesLimited', {
            count,
            limit: LIMITS.attachmentsPerCell,
          }),
        );
    }
  }
}

export const accessReader: ReaderFactory = (context) => {
  const upload = context.credential.kind === 'upload' ? context.credential.upload : null;
  const dbFile = upload?.files.find((file) => file.role === 'database');
  return {
    bases: async () => [],
    kept: async () => context.credential,
    source() {
      if (!dbFile) throw new AppError('not_found', 'import.platform.uploadUnavailable');
      return new AccessSource(dbFile.path, context.signal);
    },
  };
};
