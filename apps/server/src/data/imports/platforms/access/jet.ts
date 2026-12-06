import { AppError } from '@riosoma/contracts';
import { ColumnTypes, type Column } from 'mdb-reader';

import {
  decryptRC4,
  getColumnType,
  getJetFormat,
  parseColumnFlags,
  readFieldValue,
  uncompressText,
  type JetFormat,
} from './mdb-codecs.js';

const malformed = () => new AppError('validation_failed', 'import.platform.malformedFile');
export const tooComplex = () => new AppError('validation_failed', 'import.platform.fileComplexity');
const MSYS_OBJECTS_PAGE = 2;
const MAX_DEFINITION_PAGES = 64;
const MAX_MEMO_BYTES = 512 * 1024;
const MAX_LONG_VALUE_ROWS = 8192;
const MAX_CATALOG_ROWS = 16_384;
const MAX_COLUMNS = 256;

export type JetColumn = Column & {
  index: number;
  variableIndex: number;
  fixedIndex: number;
  complexTypeId?: number;
  hyperlink: boolean;
};

export function validateAccessHeader(buffer: Buffer): JetFormat {
  try {
    if (buffer.length < 2048 || buffer[0] !== 0) throw malformed();
    const format = getJetFormat(buffer);
    if (buffer.length % format.pageSize !== 0 || buffer.length / format.pageSize <= MSYS_OBJECTS_PAGE)
      throw malformed();
    // The header is obfuscated even in an unencrypted database.  Decode the key before opening pages.
    const header = decryptRC4(Buffer.from([0xc7, 0xda, 0x39, 0x6b]), buffer.subarray(0x18, 0x98));
    if (header.readUInt32LE(0x3e - 0x18) !== 0)
      throw new AppError('validation_failed', 'import.platform.passwordProtected');
    const { passwordSize, creationDateOffset } = format.databaseDefinitionPage;
    const password = header.subarray(0x42 - 0x18, 0x42 - 0x18 + passwordSize);
    const mask = Buffer.alloc(4);
    if (creationDateOffset !== null)
      mask.writeInt32LE(Math.floor(header.readDoubleLE(creationDateOffset - 0x18)));
    if (password.some((byte, index) => byte !== (creationDateOffset === null ? 0 : mask[index % 4])))
      throw new AppError('validation_failed', 'import.platform.passwordProtected');
    return format;
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw malformed();
  }
}

export class JetFile {
  readonly format: JetFormat;
  private readonly pageCount: number;

  constructor(private readonly buffer: Buffer) {
    this.format = validateAccessHeader(buffer);
    this.pageCount = buffer.length / this.format.pageSize;
  }

  page(index: number, type: number): Buffer {
    if (index <= 0 || index >= this.pageCount) throw malformed();
    const { pageSize } = this.format;
    const page = this.buffer.subarray(index * pageSize, (index + 1) * pageSize);
    if (page[0] !== type || page.length !== pageSize) throw malformed();
    return page;
  }

  row(page: Buffer, index: number): Buffer {
    const { countOffset } = this.format.dataPage.record;
    const count = page.readUInt16LE(countOffset);
    const directoryEnd = countOffset + 2 + count * 2;
    if (index >= count || directoryEnd > page.length) throw malformed();
    const offset = countOffset + 2 + index * 2;
    const start = page.readUInt16LE(offset) & 0x1fff;
    const end = index === 0 ? page.length : page.readUInt16LE(offset - 2) & 0x1fff;
    if (start < directoryEnd || start > end || end > page.length) throw malformed();
    return page.subarray(start, end);
  }

  private pageRow(pointer: number): Buffer {
    return this.row(this.page(pointer >>> 8, 1), pointer & 0xff);
  }

  *dataPages(pointer: number): Iterable<number> {
    const map = this.pageRow(pointer);
    const bitmapPages = new Set<number>();
    const pages = new Set<number>();
    const collect = function* (bitmap: Buffer, start: number, end: number) {
      for (let i = 0; i < bitmap.length; i++) {
        const byte = bitmap[i]!;
        if (!byte) continue;
        for (let bit = 0; bit < 8; bit++) {
          if (!(byte & (1 << bit))) continue;
          const page = start + i * 8 + bit;
          if (page <= 0 || page >= end || pages.has(page)) throw malformed();
          pages.add(page);
          yield page;
        }
      }
    };
    if (map[0] === 0 && map.length >= 5) {
      yield* collect(map.subarray(5), map.readUInt32LE(1), this.pageCount);
    } else if (map[0] === 1) {
      const span = (this.format.pageSize - 4) * 8;
      for (let offset = 1, start = 0; offset + 4 <= map.length; offset += 4, start += span) {
        const index = map.readUInt32LE(offset);
        if (!index) continue;
        if (start >= this.pageCount || bitmapPages.has(index)) throw malformed();
        bitmapPages.add(index);
        yield* collect(this.page(index, 5).subarray(4), start, this.pageCount);
      }
    } else {
      throw malformed();
    }
  }

  definition(firstPage: number): Buffer {
    const pages: Buffer[] = [];
    const visited = new Set<number>();
    let next = firstPage;
    while (next) {
      if (visited.has(next)) throw malformed();
      if (pages.length >= MAX_DEFINITION_PAGES) throw tooComplex();
      visited.add(next);
      const page = this.page(next, 2);
      pages.push(pages.length ? page.subarray(8) : page);
      next = page.readUInt32LE(4);
    }
    return Buffer.concat(pages);
  }

  private longValue(bytes: Buffer, limit: number): Buffer {
    if (bytes.length < 12) throw malformed();
    const length = bytes.readUIntLE(0, 3);
    if (length > limit) throw tooComplex();
    if (bytes[3] === 0x80 && length <= bytes.length - 12) return bytes.subarray(12, 12 + length);
    let pointer = bytes.readUInt32LE(4);
    if (bytes[3] === 0x40) {
      const row = this.pageRow(pointer);
      if (row.length < length) throw malformed();
      return row.subarray(0, length);
    }
    if (bytes[3] !== 0) throw malformed();
    const result = Buffer.alloc(length);
    const visited = new Set<number>();
    let offset = 0;
    while (offset < length) {
      if (visited.has(pointer)) throw malformed();
      if (visited.size >= MAX_LONG_VALUE_ROWS) throw tooComplex();
      visited.add(pointer);
      const row = this.pageRow(pointer);
      if (row.length <= 4) throw malformed();
      offset += row.copy(result, offset, 4);
      pointer = row.readUInt32LE(0);
    }
    return result;
  }

  value(bytes: Buffer, column: JetColumn, oleLimit: number): unknown {
    switch (column.type) {
      case ColumnTypes.Complex:
        return bytes.readInt32LE();
      case ColumnTypes.DateTime: {
        const days = bytes.readDoubleLE();
        const whole = Math.trunc(days);
        // Negative OLE dates use the absolute fractional part for the time of day.
        const result = new Date(Math.round((whole - 25569 + Math.abs(days % 1)) * 86_400_000));
        return Number.isFinite(result.getTime()) ? result : 'Invalid Date';
      }
      case ColumnTypes.DateTimeExtended:
        try {
          return readFieldValue(bytes, column, this);
        } catch {
          return bytes.toString('ascii');
        }
      case ColumnTypes.Memo:
        return uncompressText(this.longValue(bytes, MAX_MEMO_BYTES), this.format);
      case ColumnTypes.OLE:
        return this.longValue(bytes, oleLimit);
      default:
        return readFieldValue(bytes, column, this);
    }
  }

  catalog(): JetTable {
    const table = this.table(MSYS_OBJECTS_PAGE);
    if (table.rowCount > MAX_CATALOG_ROWS) throw tooComplex();
    return table;
  }

  table(page: number): JetTable {
    try {
      return new JetTable(this, page, this.pageCount);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw malformed();
    }
  }
}

export interface JetRow {
  page: number;
  index: number;
  read(columns: readonly JetColumn[], oleLimit?: number): Record<string, unknown>;
}

export class JetTable {
  readonly rowCount: number;
  readonly columns: JetColumn[] = [];
  private readonly usageMap: number;
  private readonly hasVariableColumns: boolean;

  constructor(
    private readonly file: JetFile,
    private readonly firstPage: number,
    pageCount: number,
  ) {
    const def = file.definition(firstPage);
    const layout = file.format.tableDefinitionPage;
    const count = def.readUInt16LE(layout.columnCountOffset);
    const indexCount = def.readInt32LE(layout.realIndexCountOffset);
    this.rowCount = def.readUInt32LE(layout.rowCountOffset);
    this.hasVariableColumns = def.readUInt16LE(layout.variableColumnCountOffset) > 0;
    this.usageMap = def.readUInt32LE(layout.usageMapOffset);
    const entry = layout.columnsDefinition;
    const start = layout.realIndexStartOffset + indexCount * layout.realIndexEntrySize;
    let nameAt = start + count * entry.entrySize;
    if (this.rowCount > pageCount * (file.format.pageSize / 2) || indexCount < 0 || nameAt > def.length)
      throw malformed();
    if (count > MAX_COLUMNS) throw tooComplex();

    for (let i = 0; i < count; i++) {
      const col = def.subarray(start + i * entry.entrySize, start + (i + 1) * entry.entrySize);
      const nameBytes = def.readUIntLE(nameAt, layout.columnNames.nameLengthSize);
      nameAt += layout.columnNames.nameLengthSize;
      if (nameAt + nameBytes > def.length || nameBytes > 1024) throw malformed();
      const name = uncompressText(def.subarray(nameAt, nameAt + nameBytes), file.format);
      nameAt += nameBytes;
      const type = getColumnType(col[entry.typeOffset]!);
      const complexOffset = entry.complexTypeIdOffset;
      if (type === ColumnTypes.Complex && complexOffset === undefined) throw malformed();
      const flags = col[entry.flagsOffset]!;
      this.columns.push({
        name,
        type,
        index: col[entry.indexOffset]!,
        variableIndex: col[entry.variableIndexOffset]!,
        fixedIndex: col.readUInt16LE(entry.fixedIndexOffset),
        size: type === ColumnTypes.Boolean ? 0 : col.readUInt16LE(entry.sizeOffset),
        ...parseColumnFlags(flags),
        hyperlink: (flags & 0x80) !== 0,
        ...(type === ColumnTypes.Numeric ? { precision: col[11]!, scale: col[12]! } : {}),
        ...(type === ColumnTypes.Complex ? { complexTypeId: col.readInt32LE(complexOffset!) } : {}),
      });
    }
    this.columns.sort((a, b) => a.index - b.index);
  }

  select(names: readonly string[]): JetColumn[] {
    return this.columns.filter((column) => names.includes(column.name));
  }

  *rows(): Iterable<JetRow> {
    const { countOffset } = this.file.format.dataPage.record;
    let liveRows = 0;
    for (const pageIndex of this.file.dataPages(this.usageMap)) {
      const page = this.file.page(pageIndex, 1);
      const count = page.readUInt16LE(countOffset);
      if (page.readUInt32LE(4) !== this.firstPage || countOffset + 2 + count * 2 > page.length)
        throw malformed();
      for (let index = 0; index < count; index++) {
        if (page.readUInt16LE(countOffset + 2 + index * 2) & 0x4000) continue;
        if (++liveRows > this.rowCount) throw malformed();
        yield this.makeRow(page, pageIndex, index);
      }
    }
    if (liveRows !== this.rowCount) throw malformed();
  }

  at(pageIndex: number, index: number): JetRow {
    return this.makeRow(this.file.page(pageIndex, 1), pageIndex, index);
  }

  private makeRow(page: Buffer, pageIndex: number, index: number): JetRow {
    try {
      return { page: pageIndex, index, read: this.rowReader(this.file.row(page, index)) };
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw malformed();
    }
  }

  private rowReader(bytes: Buffer): JetRow['read'] {
    const layout = this.file.format.dataPage.record;
    const columnCount = bytes.readUIntLE(0, layout.columnCountSize);
    if (columnCount > MAX_COLUMNS) throw malformed();
    const maskAt = bytes.length - Math.ceil(columnCount / 8);
    const variable = this.hasVariableColumns
      ? variableOffsets(bytes, maskAt, layout.variableColumnCountSize)
      : { start: maskAt, offsets: [] };
    if (variable.start < layout.columnCountSize) throw malformed();
    return (columns, oleLimit = MAX_MEMO_BYTES) => {
      try {
        return this.values(bytes, columns, oleLimit, columnCount, maskAt, variable);
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw malformed();
      }
    };
  }

  private values(
    bytes: Buffer,
    columns: readonly JetColumn[],
    oleLimit: number,
    columnCount: number,
    maskAt: number,
    { start: dataEnd, offsets }: { start: number; offsets: number[] },
  ): Record<string, unknown> {
    const { columnCountSize } = this.file.format.dataPage.record;
    const values: Record<string, unknown> = Object.create(null);
    for (const col of columns) {
      const present =
        col.index < columnCount && Boolean(bytes[maskAt + (col.index >> 3)]! & (1 << (col.index & 7)));
      if (col.type === ColumnTypes.Boolean) {
        values[col.name] = present;
      } else if (!present) {
        values[col.name] = null;
      } else {
        const start = col.fixedLength ? columnCountSize + col.fixedIndex : offsets[col.variableIndex];
        if (start === undefined) throw malformed();
        const end = col.fixedLength ? start + col.size : offsets[col.variableIndex + 1];
        if (end === undefined || start < columnCountSize || end < start || end > dataEnd) throw malformed();
        values[col.name] = this.file.value(bytes.subarray(start, end), col, oleLimit);
      }
    }
    return values;
  }
}

function variableOffsets(bytes: Buffer, end: number, size: number): { start: number; offsets: number[] } {
  const countAt = end - size;
  const count = bytes.readUIntLE(countAt, size);
  if (count > MAX_COLUMNS) throw malformed();
  const offsets: number[] = [];
  if (size === 2) {
    const start = countAt - size * (count + 1);
    if (start < size) throw malformed();
    for (let i = 0; i <= count; i++) offsets.push(bytes.readUInt16LE(countAt - size * (i + 1)));
    return { start, offsets };
  }

  // Jet 3 stores byte offsets and a reverse list of column indexes where they pass a 256-byte boundary.
  let jumps = Math.floor((bytes.length - 1) / 256);
  const pointer = countAt - jumps - 1;
  if ((pointer - count) / 256 < jumps) jumps--;
  if (pointer - count < 1) throw malformed();
  for (let i = 0, used = 0; i <= count; i++) {
    while (used < jumps && i === bytes[countAt - used - 1]) used++;
    offsets.push(bytes[pointer - i]! + used * 256);
  }
  return { start: pointer - count, offsets };
}
