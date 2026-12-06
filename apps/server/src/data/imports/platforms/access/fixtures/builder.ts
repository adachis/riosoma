import { deflateSync } from 'node:zlib';

const PAGE_SIZE = 4096;
const HEADER_KEY = [0xc7, 0xda, 0x39, 0x6b];

function rc4(key: readonly number[], data: Buffer): Buffer {
  const s = Array.from({ length: 256 }, (_, i) => i);
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + s[i]! + key[i % key.length]!) & 0xff;
    [s[i], s[j]] = [s[j]!, s[i]!];
  }
  const out = Buffer.allocUnsafe(data.length);
  let i = 0;
  j = 0;
  for (let k = 0; k < data.length; k++) {
    i = (i + 1) & 0xff;
    j = (j + s[i]!) & 0xff;
    [s[i], s[j]] = [s[j]!, s[i]!];
    out[k] = data[k]! ^ s[(s[i]! + s[j]!) & 0xff]!;
  }
  return out;
}

export type FixtureColType =
  | 'boolean'
  | 'byte'
  | 'integer'
  | 'long'
  | 'autoLong'
  | 'currency'
  | 'float'
  | 'double'
  | 'datetime'
  | 'bigint'
  | 'numeric'
  | 'text'
  | 'memo'
  | 'ole'
  | 'repid'
  | 'complex';

export interface FixtureColumn {
  name: string;
  type: FixtureColType;
  size?: number;
  precision?: number;
  scale?: number;
  complexTypeId?: number;
  compressedName?: boolean;
  hyperlink?: boolean;
}

export interface FixtureTable {
  name: string;
  columns: FixtureColumn[];
  rows: Array<Record<string, unknown>>;
  flags?: number;
  objectType?: number;
  declaredRowCount?: number;
  lvProp?: Buffer;
}

export interface FixtureOptions {
  format?: 'mdb' | 'accdb';
  password?: string;
  agileEncrypted?: boolean;
  tables: FixtureTable[];
}

const TYPE_CODES: Record<FixtureColType, number> = {
  boolean: 0x01,
  byte: 0x02,
  integer: 0x03,
  long: 0x04,
  autoLong: 0x04,
  currency: 0x05,
  float: 0x06,
  double: 0x07,
  datetime: 0x08,
  text: 0x0a,
  ole: 0x0b,
  memo: 0x0c,
  repid: 0x0f,
  numeric: 0x10,
  complex: 0x12,
  bigint: 0x13,
};

function fixedSizeOf(type: FixtureColType): number | null {
  switch (type) {
    case 'boolean':
      return 0;
    case 'byte':
      return 1;
    case 'integer':
      return 2;
    case 'long':
    case 'autoLong':
    case 'float':
    case 'complex':
      return 4;
    case 'currency':
    case 'double':
    case 'datetime':
    case 'bigint':
      return 8;
    case 'repid':
      return 16;
    case 'numeric':
      return 17;
    default:
      return null;
  }
}

export function encodeMr2LvProp(
  columns: Array<{ name: string; props: Record<string, string | number | boolean> }>,
): Buffer {
  const names: string[] = [];
  const nameIndex = (prop: string) => {
    let idx = names.indexOf(prop);
    if (idx < 0) {
      idx = names.length;
      names.push(prop);
    }
    return idx;
  };

  const propBlocks: Buffer[] = [];
  for (const col of columns) {
    const entries: Buffer[] = [];
    for (const [k, v] of Object.entries(col.props)) {
      const idx = nameIndex(k);
      let dataType: number;
      let payload: Buffer;
      if (typeof v === 'boolean') {
        dataType = 0x01;
        payload = Buffer.from([v ? 1 : 0]);
      } else if (typeof v === 'number') {
        dataType = 0x04;
        payload = Buffer.alloc(4);
        payload.writeInt32LE(v, 0);
      } else {
        dataType = 0x0a;
        payload = Buffer.from(v, 'utf16le');
      }
      const entry = Buffer.alloc(6 + payload.length);
      entry.writeUInt16LE(entry.length, 0);
      entry.writeUInt8(0, 2);
      entry.writeUInt8(dataType, 3);
      entry.writeUInt16LE(idx, 4);
      payload.copy(entry, 6);
      entries.push(entry);
    }
    const colNameBuf = Buffer.from(col.name, 'utf16le');
    const bodyLen = 2 + colNameBuf.length + entries.reduce((s, b) => s + b.length, 0);
    const block = Buffer.alloc(6 + bodyLen);
    block.writeUInt32LE(block.length, 0);
    block.writeUInt16LE(0x0001, 4);
    block.writeUInt16LE(colNameBuf.length, 6);
    colNameBuf.copy(block, 8);
    let at = 8 + colNameBuf.length;
    for (const entry of entries) {
      entry.copy(block, at);
      at += entry.length;
    }
    propBlocks.push(block);
  }

  const nameEntries = names.map((n) => {
    const raw = Buffer.from(n, 'utf16le');
    const b = Buffer.alloc(2 + raw.length);
    b.writeUInt16LE(raw.length, 0);
    raw.copy(b, 2);
    return b;
  });
  const namesBodyLen = nameEntries.reduce((s, b) => s + b.length, 0);
  const namesBlock = Buffer.alloc(6 + namesBodyLen);
  namesBlock.writeUInt32LE(namesBlock.length, 0);
  namesBlock.writeUInt16LE(0x0080, 4);
  let at = 6;
  for (const e of nameEntries) {
    e.copy(namesBlock, at);
    at += e.length;
  }

  return Buffer.concat([Buffer.from('MR2\0', 'ascii'), namesBlock, ...propBlocks]);
}

export function encodeAttachmentFileData(bytes: Buffer): Buffer {
  const innerHeader = Buffer.alloc(4);
  innerHeader.writeInt32LE(4, 0);
  const uncompressed = Buffer.concat([innerHeader, bytes]);
  const compressed = deflateSync(uncompressed);
  const out = Buffer.alloc(8 + compressed.length);
  out.writeInt32LE(1, 0); // COMPRESSED
  out.writeInt32LE(uncompressed.length, 4);
  compressed.copy(out, 8);
  return out;
}

function encodeCurrency(value: string): Buffer {
  const trimmed = value.trim();
  const negative = trimmed.startsWith('-');
  const abs = negative ? trimmed.slice(1) : trimmed;
  const [whole = '0', frac = ''] = abs.split('.');
  const scaled = BigInt(whole) * 10_000n + BigInt(frac.padEnd(4, '0').slice(0, 4));
  const signed = negative ? -scaled : scaled;
  const buf = Buffer.alloc(8);
  buf.writeBigInt64LE(signed, 0);
  return buf;
}

function encodeNumeric(value: string, scale: number): Buffer {
  const trimmed = value.trim();
  const negative = trimmed.startsWith('-');
  const abs = negative ? trimmed.slice(1) : trimmed;
  const [whole = '0', frac = ''] = abs.split('.');
  const scaled = BigInt(whole) * 10n ** BigInt(scale) + BigInt(frac.padEnd(scale, '0').slice(0, scale));
  // 16-byte magnitude stored as 4 big-endian 32-bit words? Look at readNumeric:
  // `bytes[12 - 4 * Math.floor(i / 4) + (i % 4)]` -> word 3 (offset 12..15) is least significant!
  const buf = Buffer.alloc(17);
  buf[0] = negative ? 0x80 : 0x00;
  let rem = scaled;
  for (let word = 0; word < 4; word++) {
    const chunk = Number(rem & 0xffffffffn);
    rem >>= 32n;
    const base = 1 + (12 - word * 4);
    buf.writeUInt32LE(chunk, base);
  }
  return buf;
}

function encodeDateTime(value: Date): Buffer {
  const buf = Buffer.alloc(8);
  const days = value.getTime() / 86_400_000 + 25569;
  buf.writeDoubleLE(days < 0 ? Math.floor(days) - (days - Math.floor(days)) : days, 0);
  return buf;
}

function encodeRepId(uuid: string): Buffer {
  const hex = uuid.replace(/[^0-9a-f]/gi, '').padEnd(32, '0');
  const out = Buffer.alloc(16);
  out.writeUInt32LE(Number.parseInt(hex.slice(0, 8), 16), 0);
  out.writeUInt16LE(Number.parseInt(hex.slice(8, 12), 16), 4);
  out.writeUInt16LE(Number.parseInt(hex.slice(12, 16), 16), 6);
  Buffer.from(hex.slice(16, 32), 'hex').copy(out, 8);
  return out;
}

/**
 * Builds a valid Jet4 (`.mdb`) or ACE14 (`.accdb`) binary database buffer for unit/integration
 * tests without needing Microsoft Access installed.
 */
export function buildAccessFixture(options: FixtureOptions): Buffer {
  const pages: Buffer[] = [];
  const allocPage = (type: number): { index: number; buf: Buffer } => {
    const index = pages.length;
    const buf = Buffer.alloc(PAGE_SIZE);
    buf[0] = type;
    pages.push(buf);
    return { index, buf };
  };

  // Page 0: DatabaseDefinitionPage, Page 1: shared usage map data page, Page 2: MSysObjects.
  const page0 = allocPage(0x00);
  page0.buf[0x14] = options.format === 'mdb' ? 0x01 : 0x03;
  const headerPlain = Buffer.alloc(128);
  if (options.agileEncrypted) {
    headerPlain.writeUInt32LE(0x12345678, 0x3e - 0x18);
  }
  if (options.password) {
    const pwBuf = Buffer.from(options.password.slice(0, 20), 'utf16le');
    pwBuf.copy(headerPlain, 0x42 - 0x18);
  }
  rc4(HEADER_KEY, headerPlain).copy(page0.buf, 0x18);
  if (options.agileEncrypted) {
    // Write Office Agile Encryption marker (4.4) at 0x299 so mdb-reader enters Agile path and fails cleanly.
    page0.buf.writeUInt16LE(8, 0x299);
    page0.buf.writeUInt16LE(4, 0x29b);
    page0.buf.writeUInt16LE(4, 0x29d);
  }

  // Reserve Page 1 for UsageMap rows and Page 2 for MSysObjects TableDef.
  const usageMapPage = allocPage(0x01);
  usageMapPage.buf.writeUInt32LE(2, 4);
  const usageMapRows: Buffer[] = [];

  allocPage(0x02); // Page 2: MSysObjects TableDef.

  const longValuePage = allocPage(0x01);
  longValuePage.buf.writeUInt32LE(2, 4);
  const longValueRows: Buffer[] = [];
  const pushLongValue = (payload: Buffer): number => {
    const rowIdx = longValueRows.length;
    longValueRows.push(payload);
    return (longValuePage.index << 8) | rowIdx;
  };

  const writeDataPageRows = (pageBuf: Buffer, rows: Buffer[]) => {
    pageBuf.writeUInt16LE(rows.length, 12);
    let tail = PAGE_SIZE;
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r]!;
      tail -= row.length;
      row.copy(pageBuf, tail);
      pageBuf.writeUInt16LE(tail, 14 + r * 2);
    }
  };

  const writeTable = (defPageIndex: number, table: FixtureTable) => {
    const columns = table.columns.map((col, idx) => ({ ...col, index: idx }));
    const varCols = columns.filter((c) => fixedSizeOf(c.type) === null);

    let fixedOffset = 0;
    const colMeta = columns.map((col) => {
      const fSize = fixedSizeOf(col.type);
      const isFixed = fSize !== null;
      const fixedIndex = isFixed ? fixedOffset : 0;
      if (isFixed) fixedOffset += fSize;
      const variableIndex = isFixed ? 0 : varCols.findIndex((v) => v.index === col.index);
      const size = fSize ?? col.size ?? 255;
      return { ...col, isFixed, fixedIndex, variableIndex, size };
    });

    const dataPageIndices: number[] = [];
    const serializeRow = (row: Record<string, unknown>): Buffer => {
      const nullMaskLen = Math.ceil(columns.length / 8);
      const nullMask = Buffer.alloc(nullMaskLen);
      const fixedBuf = Buffer.alloc(fixedOffset);
      const varParts: Buffer[] = [];

      for (const col of colMeta) {
        const val = row[col.name];
        if (col.type === 'boolean') {
          if (val === true) nullMask[col.index >> 3]! |= 1 << (col.index & 7);
          continue;
        }
        if (val === null || val === undefined) continue;
        nullMask[col.index >> 3]! |= 1 << (col.index & 7);

        if (col.isFixed) {
          switch (col.type) {
            case 'byte':
              fixedBuf.writeUInt8(Number(val), col.fixedIndex);
              break;
            case 'integer':
              fixedBuf.writeInt16LE(Number(val), col.fixedIndex);
              break;
            case 'long':
            case 'autoLong':
            case 'complex':
              fixedBuf.writeInt32LE(Number(val), col.fixedIndex);
              break;
            case 'float':
              fixedBuf.writeFloatLE(Number(val), col.fixedIndex);
              break;
            case 'double':
              fixedBuf.writeDoubleLE(Number(val), col.fixedIndex);
              break;
            case 'bigint':
              fixedBuf.writeBigInt64LE(BigInt(val as string | number | bigint), col.fixedIndex);
              break;
            case 'currency':
              encodeCurrency(String(val)).copy(fixedBuf, col.fixedIndex);
              break;
            case 'numeric':
              encodeNumeric(String(val), col.scale ?? 0).copy(fixedBuf, col.fixedIndex);
              break;
            case 'datetime':
              encodeDateTime(val instanceof Date ? val : new Date(String(val))).copy(
                fixedBuf,
                col.fixedIndex,
              );
              break;
            case 'repid':
              encodeRepId(String(val)).copy(fixedBuf, col.fixedIndex);
              break;
          }
        } else {
          let varBuf: Buffer;
          if (col.type === 'text') {
            varBuf = Buffer.from(String(val), 'utf16le');
          } else if (col.type === 'memo') {
            const textBytes = Buffer.from(String(val), 'utf16le');
            if (textBytes.length <= 250) {
              varBuf = Buffer.alloc(12 + textBytes.length);
              varBuf.writeUIntLE(textBytes.length, 0, 3);
              varBuf.writeUInt8(0x80, 3); // TYPE_THIS_PAGE
              textBytes.copy(varBuf, 12);
            } else {
              // Multi-page memo chain using longValue pages.
              const chunks: Buffer[] = [];
              const maxChunk = PAGE_SIZE - 64;
              for (let at = 0; at < textBytes.length; at += maxChunk) {
                chunks.push(textBytes.subarray(at, at + maxChunk));
              }
              let nextPtr = 0;
              for (let c = chunks.length - 1; c >= 0; c--) {
                const payload = chunks[c]!;
                const chunkPage = allocPage(0x01);
                chunkPage.buf.writeUInt32LE(2, 4);
                const rowPayload = Buffer.alloc(4 + payload.length);
                rowPayload.writeUInt32LE(nextPtr, 0);
                payload.copy(rowPayload, 4);
                writeDataPageRows(chunkPage.buf, [rowPayload]);
                nextPtr = chunkPage.index << 8;
              }
              varBuf = Buffer.alloc(12);
              varBuf.writeUIntLE(textBytes.length, 0, 3);
              varBuf.writeUInt8(0x00, 3); // TYPE_OTHER_PAGES
              varBuf.writeUInt32LE(nextPtr, 4);
            }
          } else {
            // OLE / Binary
            const raw = Buffer.isBuffer(val) ? val : Buffer.from(String(val));
            if (raw.length <= 250) {
              varBuf = Buffer.alloc(12 + raw.length);
              varBuf.writeUIntLE(raw.length, 0, 3);
              varBuf.writeUInt8(0x80, 3);
              raw.copy(varBuf, 12);
            } else {
              const ptr = pushLongValue(raw);
              varBuf = Buffer.alloc(12);
              varBuf.writeUIntLE(raw.length, 0, 3);
              varBuf.writeUInt8(0x40, 3);
              varBuf.writeUInt32LE(ptr, 4);
            }
          }
          varParts[col.variableIndex] = varBuf;
        }
      }

      const varCount = varCols.length;
      const varData = Buffer.concat(
        Array.from({ length: varCount }, (_, i) => varParts[i] ?? Buffer.alloc(0)),
      );
      const varOffsetsTableSize = varCount > 0 ? 2 + (varCount + 1) * 2 : 0;
      const totalLen = 2 + fixedBuf.length + varData.length + varOffsetsTableSize + nullMaskLen;
      const rec = Buffer.alloc(totalLen);

      rec.writeUInt16LE(columns.length, 0);
      fixedBuf.copy(rec, 2);
      varData.copy(rec, 2 + fixedBuf.length);

      const nullMaskStart = totalLen - nullMaskLen;
      nullMask.copy(rec, nullMaskStart);

      if (varCount > 0) {
        rec.writeUInt16LE(varCount, nullMaskStart - 2);
        let offset = 2 + fixedBuf.length;
        for (let i = 0; i < varCount; i++) {
          rec.writeUInt16LE(offset, nullMaskStart - 4 - i * 2);
          offset += (varParts[i] ?? Buffer.alloc(0)).length;
        }
        rec.writeUInt16LE(offset, nullMaskStart - 4 - varCount * 2);
      }
      return rec;
    };

    let currentPage = allocPage(0x01);
    currentPage.buf.writeUInt32LE(defPageIndex, 4);
    dataPageIndices.push(currentPage.index);
    let currentRows: Buffer[] = [];
    let usedSpace = 14;

    for (const row of table.rows) {
      const serialized = serializeRow(row);
      if (usedSpace + serialized.length + 2 > PAGE_SIZE - 16 && currentRows.length > 0) {
        writeDataPageRows(currentPage.buf, currentRows);
        currentPage = allocPage(0x01);
        currentPage.buf.writeUInt32LE(defPageIndex, 4);
        dataPageIndices.push(currentPage.index);
        currentRows = [];
        usedSpace = 14;
      }
      currentRows.push(serialized);
      usedSpace += serialized.length + 2;
    }
    writeDataPageRows(currentPage.buf, currentRows);

    // Build usage map row on Page 1.
    const maxPage = Math.max(...dataPageIndices);
    const bitmapBytes = Math.ceil((maxPage + 1) / 8);
    const mapRow = Buffer.alloc(5 + bitmapBytes);
    mapRow[0] = 0x00;
    mapRow.writeUInt32LE(0, 1);
    for (const p of dataPageIndices) {
      mapRow[5 + (p >> 3)]! |= 1 << (p & 7);
    }
    const usageMapRowIdx = usageMapRows.length;
    usageMapRows.push(mapRow);
    const usageMapPtr = (usageMapPage.index << 8) | usageMapRowIdx;

    // Build TableDefinition bytes.
    const nameBuffers = colMeta.map((c) =>
      c.compressedName
        ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(c.name, 'latin1')])
        : Buffer.from(c.name, 'utf16le'),
    );
    const namesTotal = nameBuffers.reduce((s, b) => s + 2 + b.length, 0);
    const defBuf = Buffer.alloc(63 + colMeta.length * 25 + namesTotal);
    defBuf[0] = 0x02;
    defBuf.writeUInt32LE(0, 4);
    defBuf.writeUInt32LE(table.declaredRowCount ?? table.rows.length, 16);
    defBuf.writeUInt16LE(varCols.length, 43);
    defBuf.writeUInt16LE(colMeta.length, 45);
    defBuf.writeUInt32LE(0, 47);
    defBuf.writeInt32LE(0, 51);
    defBuf.writeUInt32LE(usageMapPtr, 55);

    let entryAt = 63;
    for (const col of colMeta) {
      defBuf.writeUInt8(TYPE_CODES[col.type], entryAt);
      defBuf.writeUInt8(col.index, entryAt + 5);
      defBuf.writeUInt8(col.variableIndex, entryAt + 7);
      if (col.type === 'complex') {
        defBuf.writeInt32LE(col.complexTypeId ?? 1, entryAt + 9);
      } else if (col.type === 'numeric') {
        defBuf.writeUInt8(col.precision ?? 18, entryAt + 11);
        defBuf.writeUInt8(col.scale ?? 0, entryAt + 12);
      }
      const flags =
        (col.isFixed ? 0x01 : 0) |
        0x02 |
        (col.type === 'autoLong' ? 0x04 : 0) |
        (col.type === 'repid' ? 0x40 : 0) |
        (col.hyperlink ? 0x80 : 0);
      defBuf.writeUInt8(flags, entryAt + 15);
      defBuf.writeUInt16LE(col.fixedIndex, entryAt + 21);
      defBuf.writeUInt16LE(col.size, entryAt + 23);
      entryAt += 25;
    }
    for (const nameBuf of nameBuffers) {
      defBuf.writeUInt16LE(nameBuf.length, entryAt);
      entryAt += 2;
      nameBuf.copy(defBuf, entryAt);
      entryAt += nameBuf.length;
    }

    // Write definition across chained TableDef pages if > PAGE_SIZE.
    if (defBuf.length <= PAGE_SIZE) {
      defBuf.copy(pages[defPageIndex]!, 0);
    } else {
      const firstChunk = defBuf.subarray(0, PAGE_SIZE);
      firstChunk.copy(pages[defPageIndex]!, 0);
      let prevPageIdx = defPageIndex;
      let cursor = PAGE_SIZE;
      while (cursor < defBuf.length) {
        const nextPage = allocPage(0x02);
        pages[prevPageIdx]!.writeUInt32LE(nextPage.index, 4);
        const slice = defBuf.subarray(cursor, cursor + PAGE_SIZE - 8);
        slice.copy(nextPage.buf, 8);
        cursor += slice.length;
        prevPageIdx = nextPage.index;
      }
    }
  };

  // Allocate a TableDefinition page for each table first so MSysObjects knows every table ID.
  const tablePages = options.tables.map((t) => ({ table: t, defPage: allocPage(0x02).index }));
  for (const { table, defPage } of tablePages) {
    writeTable(defPage, table);
  }

  // Write MSysObjects on Page 2.
  const msysRows: Array<Record<string, unknown>> = [
    { Id: 2, Name: 'MSysObjects', Type: 1, Flags: -2147483648, LvProp: null },
    ...tablePages.map(({ table, defPage }) => ({
      Id: defPage,
      Name: table.name,
      Type: table.objectType ?? 1,
      Flags: table.flags ?? (/^MSys|^f_/i.test(table.name) ? -2147483648 : 0),
      LvProp: table.lvProp ?? null,
    })),
  ];
  writeTable(2, {
    name: 'MSysObjects',
    columns: [
      { name: 'Id', type: 'long' },
      { name: 'Name', type: 'text' },
      { name: 'Type', type: 'integer' },
      { name: 'Flags', type: 'long' },
      { name: 'LvProp', type: 'ole' },
    ],
    rows: msysRows,
  });

  // Finalize shared UsageMap page and LongValue page.
  writeDataPageRows(usageMapPage.buf, usageMapRows);
  if (longValueRows.length) writeDataPageRows(longValuePage.buf, longValueRows);

  return Buffer.concat(pages);
}
