import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { AppError, LIMITS, PLATFORM_IMPORT_LIMITS } from '@riosoma/contracts';
import { SaxesParser, type EventName, type EventNameToHandler } from 'saxes';

export interface FmpFieldMeta {
  name: string;
  type: string;
  emptyOk: boolean;
  maxRepeat: number;
}

export interface FmpDatabaseMeta {
  name: string;
  layout: string;
  dateFormat: string;
  timeFormat: string;
  records: number;
}

export interface FmpParsedMeta {
  database: FmpDatabaseMeta;
  fields: FmpFieldMeta[];
}

export interface FmpRow {
  recordId: string;
  /** Positional values corresponding to `fields` in `<METADATA>`.  Repeating fields have multiple entries. */
  cells: string[][];
}

export interface DdrBaseField {
  name: string;
  dataType: string;
  fieldType: string;
}

export interface DdrRelationship {
  leftTable: string;
  leftField: string;
  rightTable: string;
  rightField: string;
}

export interface DdrValueList {
  name: string;
  values: string[];
}

export interface DdrFieldDisplay {
  valueList: string;
  multi: boolean;
}

export interface DdrMetadata {
  fileName: string | null;
  /** Table occurrence name -> base table name */
  tableOccurrences: Map<string, string>;
  /** Base table name -> field name (lowercase) -> field meta */
  baseFields: Map<string, Map<string, DdrBaseField>>;
  relationships: DdrRelationship[];
  valueLists: Map<string, DdrValueList>;
  /** `${baseTable}\0${fieldName}` (lowercase) -> display info */
  layoutBindings: Map<string, DdrFieldDisplay>;
}

const malformed = () => new AppError('validation_failed', 'import.platform.malformedFile');

async function detectEncoding(
  filePath: string,
): Promise<{ encoding: 'utf8' | 'utf16le' | 'utf16be'; skipBytes: number }> {
  const handle = await open(filePath, 'r');
  try {
    const buf = Buffer.alloc(4);
    const { bytesRead } = await handle.read(buf, 0, 4, 0);
    if (bytesRead >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { encoding: 'utf16le', skipBytes: 2 };
    if (bytesRead >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return { encoding: 'utf16be', skipBytes: 2 };
    if (bytesRead >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf)
      return { encoding: 'utf8', skipBytes: 3 };
    return { encoding: 'utf8', skipBytes: 0 };
  } finally {
    await handle.close();
  }
}

const MAX_TOKEN_BYTES = 1536 * 1024;
const MAX_DATA_BYTES = 512 * 1024;
const MAX_ROW_BYTES = 1024 * 1024;
const MAX_DDR_BYTES = 16 * 1024 ** 2;
const MAX_DDR_ELEMENTS = 250_000;
const MAX_HEADER_BYTES = 512 * 1024;
const MAX_ATTRIBUTE_BYTES = 8 * 1024;
const MAX_DEPTH = 64;

const tooComplex = () => new AppError('validation_failed', 'import.platform.fileComplexity');

class XmlText {
  value = '';
  private bytes = 0;

  constructor(private readonly limit: number) {}

  append(text: string): void {
    this.bytes += Buffer.byteLength(text);
    if (this.bytes > this.limit) throw tooComplex();
    this.value += text;
  }

  clear(): void {
    this.value = '';
    this.bytes = 0;
  }
}

type XmlHandlers = Partial<{
  [Event in EventName]: EventNameToHandler<{ xmlns: false }, Event>;
}>;

/** Bound saxes tokens even when no callback has fired yet for an incomplete token. */
async function* streamXmlFile(
  filePath: string,
  handlers: XmlHandlers,
  options: { ddr?: boolean; signal?: AbortSignal } = {},
): AsyncGenerator<void> {
  const { encoding, skipBytes } = await detectEncoding(filePath);
  const decoder = new TextDecoder(encoding === 'utf16be' ? 'utf-16be' : encoding, { fatal: true });
  const parser = new SaxesParser({ xmlns: false, position: true });
  const stream = createReadStream(filePath, {
    start: skipBytes,
    highWaterMark: 32 * 1024,
    signal: options.signal,
  });
  let rawBytes = skipBytes;
  let written = 0;
  let boundary = 0;
  let depth = 0;
  let attributes = 0;
  let elements = 0;
  const limit = options.ddr ? MAX_DDR_BYTES : PLATFORM_IMPORT_LIMITS.uploadBytes;

  // Saxes counts UTF-16 code units.  Each accounts for at most three UTF-8 bytes.
  const check = (end: number) => {
    if ((end - boundary) * 3 > MAX_TOKEN_BYTES) throw tooComplex();
  };
  const checkpoint = () => {
    check(parser.position);
    boundary = parser.position;
  };
  parser.on('error', () => {
    throw malformed();
  });
  parser.on('opentagstart', (tag) => {
    if (Buffer.byteLength(tag.name) > MAX_ATTRIBUTE_BYTES) throw tooComplex();
    attributes = 0;
  });
  parser.on('attribute', ({ name, value }) => {
    check(parser.position);
    if (++attributes > 128 || Buffer.byteLength(name) + Buffer.byteLength(value) > MAX_ATTRIBUTE_BYTES)
      throw tooComplex();
  });
  parser.on('opentag', (tag) => {
    checkpoint();
    if (++depth > MAX_DEPTH || (options.ddr && ++elements > MAX_DDR_ELEMENTS)) throw tooComplex();
    handlers.opentag?.(tag);
  });
  parser.on('closetag', (tag) => {
    checkpoint();
    depth--;
    handlers.closetag?.(tag);
  });
  parser.on('doctype', (doctype) => {
    checkpoint();
    if (Buffer.byteLength(doctype) > MAX_ATTRIBUTE_BYTES || /<!ENTITY\b/i.test(doctype)) throw malformed();
  });
  parser.on('text', (text) => {
    checkpoint();
    handlers.text?.(text);
  });
  parser.on('cdata', (text) => {
    checkpoint();
    handlers.cdata?.(text);
  });
  parser.on('comment', checkpoint);
  parser.on('processinginstruction', checkpoint);
  parser.on('xmldecl', checkpoint);

  try {
    for await (const chunk of stream) {
      rawBytes += chunk.length;
      if (rawBytes > limit) throw tooComplex();
      const text = decoder.decode(chunk, { stream: true });
      written += text.length;
      parser.write(text);
      check(written);
      yield;
    }
    parser.write(decoder.decode()).close();
    yield;
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof AppError) throw error;
    throw malformed();
  } finally {
    stream.destroy();
  }
}

function attr(attributes: Record<string, unknown>, key: string): string {
  const direct = attributes[key];
  if (typeof direct === 'string') return direct;
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(attributes)) {
    if (k.toUpperCase() === upper && typeof v === 'string') return v;
  }
  return '';
}

function recordCount(raw: string): number | undefined {
  if (!raw) return undefined;
  const count = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(count)) throw malformed();
  return count;
}

function resultParser(onRow: (row: FmpRow) => void) {
  const elements: string[] = [];
  const data = new XmlText(MAX_DATA_BYTES);
  const code = new XmlText(64);
  let recordId = '';
  let cells: string[][] = [];
  let column: string[] = [];
  let rowIndex = 0;
  let rowBytes = 0;
  let headerBytes = 0;
  let expectedRows: number | undefined;
  let sawMetadata = false;
  let sawDatabase = false;
  const meta: FmpParsedMeta = {
    database: { name: '', layout: '', dateFormat: '', timeFormat: '', records: 0 },
    fields: [],
  };
  const addRowBytes = (size: number) => {
    rowBytes += size;
    if (rowBytes > MAX_ROW_BYTES) throw tooComplex();
  };

  const append = (text: string) => {
    if (elements.at(-1) === 'DATA') {
      addRowBytes(Buffer.byteLength(text));
      data.append(text);
    } else if (elements.at(-1) === 'ERRORCODE') {
      code.append(text);
    }
  };
  const handlers: XmlHandlers = {
    opentag(tag) {
      const name = tag.name.toUpperCase();
      const parent = elements.at(-1);
      elements.push(name);
      if (!parent) {
        if (name !== 'FMPXMLRESULT') throw malformed();
      } else if (name === 'ERRORCODE' && parent === 'FMPXMLRESULT') {
        code.clear();
      } else if (
        name === 'DATABASE' &&
        parent === 'FMPXMLRESULT' &&
        !sawDatabase &&
        expectedRows === undefined
      ) {
        sawDatabase = true;
        meta.database = {
          name: attr(tag.attributes, 'NAME'),
          layout: attr(tag.attributes, 'LAYOUT'),
          dateFormat: attr(tag.attributes, 'DATEFORMAT'),
          timeFormat: attr(tag.attributes, 'TIMEFORMAT'),
          records: recordCount(attr(tag.attributes, 'RECORDS')) ?? 0,
        };
      } else if (
        name === 'METADATA' &&
        parent === 'FMPXMLRESULT' &&
        !sawMetadata &&
        expectedRows === undefined
      ) {
        sawMetadata = true;
      } else if (name === 'FIELD' && parent === 'METADATA') {
        if (meta.fields.length >= LIMITS.fieldsPerTable) throw tooComplex();
        const name = attr(tag.attributes, 'NAME');
        const type = (attr(tag.attributes, 'TYPE') || 'TEXT').toUpperCase();
        headerBytes += Buffer.byteLength(name) + Buffer.byteLength(type);
        if (headerBytes > MAX_HEADER_BYTES) throw tooComplex();
        meta.fields.push({
          name,
          type,
          emptyOk: attr(tag.attributes, 'EMPTYOK').toUpperCase() !== 'NO',
          maxRepeat: Math.max(1, Number.parseInt(attr(tag.attributes, 'MAXREPEAT') || '1', 10) || 1),
        });
      } else if (
        name === 'RESULTSET' &&
        parent === 'FMPXMLRESULT' &&
        sawMetadata &&
        expectedRows === undefined
      ) {
        // FOUND describes the exported subset.  RECORDS counts the entire source table.
        expectedRows = recordCount(attr(tag.attributes, 'FOUND')) ?? meta.database.records;
      } else if (name === 'ROW' && parent === 'RESULTSET') {
        rowIndex++;
        recordId = attr(tag.attributes, 'RECORDID') || String(rowIndex);
        cells = [];
        rowBytes = Buffer.byteLength(recordId) + 64;
      } else if (name === 'COL' && parent === 'ROW') {
        if (cells.length >= meta.fields.length) throw malformed();
        addRowBytes(32);
        column = [];
      } else if (name === 'DATA' && parent === 'COL') {
        addRowBytes(32);
        data.clear();
      } else if (!(name === 'PRODUCT' && parent === 'FMPXMLRESULT')) {
        throw malformed();
      }
    },
    text: append,
    cdata: append,
    closetag() {
      switch (elements.pop()) {
        case 'ERRORCODE':
          if (code.value.trim() && code.value.trim() !== '0') throw malformed();
          break;
        case 'DATA':
          column.push(data.value);
          data.clear();
          break;
        case 'COL':
          cells.push(column);
          break;
        case 'ROW':
          onRow({ recordId, cells });
          cells = [];
          break;
      }
    },
  };
  return {
    handlers,
    meta,
    validate: () => {
      if (expectedRows === undefined || rowIndex < expectedRows) throw malformed();
    },
  };
}

/** Scans metadata and rows without retaining the result set. */
export async function scanFmpxmlResult(
  filePath: string,
  onRow?: (row: FmpRow, meta: FmpParsedMeta) => void,
  signal?: AbortSignal,
): Promise<FmpParsedMeta> {
  const { handlers, meta, validate } = resultParser((row) => onRow?.(row, meta));
  for await (const ignored of streamXmlFile(filePath, handlers, { signal })) {
    void ignored;
  }
  validate();
  return meta;
}

/** Streams result rows.  Returning early closes the read stream at the current chunk. */
export async function* streamFmpxmlRows(
  filePath: string,
  batchSize = 200,
  signal?: AbortSignal,
): AsyncGenerator<FmpRow[]> {
  let rows: FmpRow[] = [];
  const { handlers, validate } = resultParser((row) => rows.push(row));
  for await (const ignored of streamXmlFile(filePath, handlers, { signal })) {
    void ignored;
    for (let offset = 0; offset < rows.length; offset += batchSize) {
      yield rows.slice(offset, offset + batchSize);
    }
    rows = [];
  }
  validate();
}

/**
 * Streams a FileMaker Database Design Report (`FMPREPORT`) XML file to extract base tables,
 * calculated/summary markers, relationships, value lists, and layout value-list bindings.
 */
export async function parseDdrXml(filePath: string, signal?: AbortSignal): Promise<DdrMetadata> {
  const result: DdrMetadata = {
    fileName: null,
    tableOccurrences: new Map(),
    baseFields: new Map(),
    relationships: [],
    valueLists: new Map(),
    layoutBindings: new Map(),
  };

  let rootName: string | null = null;
  const stack: string[] = [];

  // BaseTableCatalog state
  let currentBaseTable: string | null = null;

  // Relationship state
  let inRel = false;
  let leftTable = '';
  let rightTable = '';
  let joinPredicates: Array<{
    type: string;
    leftTable: string;
    leftField: string;
    rightTable: string;
    rightField: string;
  }> = [];
  let inJoinPredicate = false;
  let predicateType = 'Equal';
  let predicateSide: 'left' | 'right' | null = null;
  let predLeftTable = '';
  let predLeftField = '';
  let predRightTable = '';
  let predRightField = '';

  // ValueListCatalog state
  let currentValueList: DdrValueList | null = null;
  let inCustomValues = false;
  let inTextNode = false;
  const textBuffer = new XmlText(MAX_DATA_BYTES);

  // LayoutCatalog field binding state
  let inFieldObj = false;
  let fieldObjTable = '';
  let fieldObjName = '';
  let fieldObjDisplayType = '';
  let fieldObjValueList = '';

  const handlers: XmlHandlers = {
    opentag(tag) {
      const name = tag.name;
      const upper = name.toUpperCase();
      if (rootName === null) {
        rootName = upper;
        if (rootName !== 'FMPREPORT') throw malformed();
      }
      stack.push(upper);
      const parent = stack.at(-2) ?? '';

      if (upper === 'FILE' && result.fileName === null) {
        const fileName = attr(tag.attributes, 'name');
        if (fileName) result.fileName = fileName;
      } else if (upper === 'BASETABLE' && parent === 'BASETABLECATALOG') {
        currentBaseTable = attr(tag.attributes, 'name') || null;
        if (currentBaseTable && !result.baseFields.has(currentBaseTable)) {
          result.baseFields.set(currentBaseTable, new Map());
        }
      } else if (upper === 'FIELD' && currentBaseTable && parent === 'FIELDCATALOG') {
        const fieldName = attr(tag.attributes, 'name');
        if (fieldName) {
          result.baseFields.get(currentBaseTable)!.set(fieldName.toLowerCase(), {
            name: fieldName,
            dataType: attr(tag.attributes, 'dataType') || 'Text',
            fieldType: attr(tag.attributes, 'fieldType') || 'Normal',
          });
        }
      } else if (upper === 'TABLE' && parent === 'TABLELIST') {
        const toName = attr(tag.attributes, 'name');
        const baseName = attr(tag.attributes, 'baseTable');
        if (toName && baseName) result.tableOccurrences.set(toName, baseName);
      } else if (upper === 'RELATIONSHIP' && parent === 'RELATIONSHIPLIST') {
        inRel = true;
        leftTable = '';
        rightTable = '';
        joinPredicates = [];
      } else if (inRel && upper === 'LEFTTABLE') {
        leftTable = attr(tag.attributes, 'name');
      } else if (inRel && upper === 'RIGHTTABLE') {
        rightTable = attr(tag.attributes, 'name');
      } else if (inRel && upper === 'JOINPREDICATE') {
        inJoinPredicate = true;
        predicateType = attr(tag.attributes, 'type') || 'Equal';
        predLeftTable = '';
        predLeftField = '';
        predRightTable = '';
        predRightField = '';
      } else if (inJoinPredicate && upper === 'LEFTFIELD') {
        predicateSide = 'left';
      } else if (inJoinPredicate && upper === 'RIGHTFIELD') {
        predicateSide = 'right';
      } else if (inJoinPredicate && upper === 'FIELD' && predicateSide) {
        const t = attr(tag.attributes, 'table');
        const f = attr(tag.attributes, 'name');
        if (predicateSide === 'left') {
          predLeftTable = t || leftTable;
          predLeftField = f;
        } else {
          predRightTable = t || rightTable;
          predRightField = f;
        }
      } else if (upper === 'VALUELIST' && parent === 'VALUELISTCATALOG') {
        const vlName = attr(tag.attributes, 'name');
        if (vlName) {
          currentValueList = { name: vlName, values: [] };
          result.valueLists.set(vlName, currentValueList);
        }
      } else if (currentValueList && upper === 'CUSTOMVALUES') {
        inCustomValues = true;
        textBuffer.clear();
      } else if (inCustomValues && upper === 'TEXT') {
        inTextNode = true;
        textBuffer.clear();
      } else if (upper === 'FIELDOBJ') {
        inFieldObj = true;
        fieldObjTable = '';
        fieldObjName = '';
        fieldObjDisplayType = attr(tag.attributes, 'displayType');
        fieldObjValueList = attr(tag.attributes, 'valueList');
      } else if (inFieldObj && upper === 'FIELD') {
        fieldObjTable = attr(tag.attributes, 'table');
        fieldObjName = attr(tag.attributes, 'name');
      } else if (inFieldObj && upper === 'DISPLAYTYPE') {
        fieldObjDisplayType = attr(tag.attributes, 'value') || fieldObjDisplayType;
        fieldObjValueList = attr(tag.attributes, 'valueList') || fieldObjValueList;
      } else if (inFieldObj && upper === 'VALUELISTREF') {
        fieldObjValueList = attr(tag.attributes, 'name') || fieldObjValueList;
      }
    },
    text(text) {
      if (inTextNode || inCustomValues) textBuffer.append(text);
    },
    cdata(text) {
      if (inTextNode || inCustomValues) textBuffer.append(text);
    },
    closetag(tag) {
      const upper = tag.name.toUpperCase();
      if (upper === 'BASETABLE' && currentBaseTable) {
        currentBaseTable = null;
      } else if (upper === 'LEFTFIELD' || upper === 'RIGHTFIELD') {
        predicateSide = null;
      } else if (upper === 'JOINPREDICATE' && inJoinPredicate) {
        inJoinPredicate = false;
        if (predLeftTable && predLeftField && predRightTable && predRightField) {
          joinPredicates.push({
            type: predicateType,
            leftTable: predLeftTable,
            leftField: predLeftField,
            rightTable: predRightTable,
            rightField: predRightField,
          });
        }
      } else if (upper === 'RELATIONSHIP' && inRel) {
        inRel = false;
        if (joinPredicates.length === 1) {
          const p = joinPredicates[0]!;
          if (/^equal$/i.test(p.type)) {
            result.relationships.push({
              leftTable: p.leftTable,
              leftField: p.leftField,
              rightTable: p.rightTable,
              rightField: p.rightField,
            });
          }
        }
      } else if (upper === 'TEXT' && inTextNode) {
        inTextNode = false;
        if (currentValueList) {
          for (const line of textBuffer.value.split(/\r\n|\r|\n/)) {
            const trimmed = line.trim();
            if (trimmed) currentValueList.values.push(trimmed);
          }
        }
        textBuffer.clear();
      } else if (upper === 'CUSTOMVALUES' && inCustomValues) {
        inCustomValues = false;
        if (currentValueList && !currentValueList.values.length && textBuffer.value.trim()) {
          for (const line of textBuffer.value.split(/\r\n|\r|\n/)) {
            const trimmed = line.trim();
            if (trimmed) currentValueList.values.push(trimmed);
          }
        }
        textBuffer.clear();
      } else if (upper === 'VALUELIST' && currentValueList) {
        currentValueList = null;
      } else if (upper === 'FIELDOBJ' && inFieldObj) {
        inFieldObj = false;
        if (fieldObjTable && fieldObjName && fieldObjValueList) {
          const baseTable = result.tableOccurrences.get(fieldObjTable) ?? fieldObjTable;
          const key = `${baseTable}\u0000${fieldObjName}`.toLowerCase();
          result.layoutBindings.set(key, {
            valueList: fieldObjValueList,
            multi: /checkbox/i.test(fieldObjDisplayType),
          });
        }
      }
      stack.pop();
    },
  };
  for await (const ignored of streamXmlFile(filePath, handlers, { ddr: true, signal })) {
    void ignored;
  }

  if (rootName !== 'FMPREPORT') throw malformed();
  return result;
}
