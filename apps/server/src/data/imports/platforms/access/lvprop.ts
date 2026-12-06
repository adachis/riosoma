const windows1252 = new TextDecoder('windows-1252');

export interface AccessColumnProps {
  textFormat?: number;
  attributes?: number;
  format?: string;
  decimalPlaces?: number;
  displayControl?: number;
  rowSourceType?: string;
  rowSource?: string;
  allowMultipleValues?: boolean;
}

export interface AccessTableProps {
  table: Record<string, unknown>;
  columns: Map<string, AccessColumnProps>;
}

/**
 * Decodes Access `LvProp` (`MR2\0` or `KKD\0`) property blobs defensively, returning column
 * properties such as `TextFormat`, `Attributes`, `RowSourceType`, `RowSource`, and
 * `AllowMultipleValues`.  Any unrecognized or truncated blob is safely ignored.
 */
export function parseLvProp(buffer: unknown): AccessTableProps {
  const result: AccessTableProps = { table: {}, columns: new Map() };
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return result;
  const header = buffer.toString('ascii', 0, 4);
  if (header !== 'MR2\0' && header !== 'KKD\0') return result;
  const unicode = header === 'MR2\0';
  const decodeString = (slice: Buffer): string => {
    if (unicode) return slice.toString('utf16le').replace(/\0+$/, '');
    return windows1252.decode(slice).replace(/\0+$/, '');
  };

  let names: string[] = [];
  let pos = 4;
  while (pos + 6 <= buffer.length) {
    const chunkLen = buffer.readUInt32LE(pos);
    if (chunkLen < 6 || pos + chunkLen > buffer.length) break;
    const chunkType = buffer.readUInt16LE(pos + 4);
    const chunkEnd = pos + chunkLen;
    let cursor = pos + 6;

    if (chunkType === 0x0080) {
      names = [];
      while (cursor + 2 <= chunkEnd) {
        const nameLen = buffer.readUInt16LE(cursor);
        cursor += 2;
        if (cursor + nameLen > chunkEnd) break;
        names.push(decodeString(buffer.subarray(cursor, cursor + nameLen)));
        cursor += nameLen;
      }
    } else if (chunkType === 0x0000 || chunkType === 0x0001) {
      let colName: string | null = null;
      if (chunkType === 0x0001) {
        if (cursor + 2 > chunkEnd) break;
        const nameLen = buffer.readUInt16LE(cursor);
        cursor += 2;
        if (cursor + nameLen > chunkEnd) break;
        colName = decodeString(buffer.subarray(cursor, cursor + nameLen));
        cursor += nameLen;
      }
      const props = parsePropEntries(buffer, cursor, chunkEnd, names, decodeString);
      if (chunkType === 0x0000) Object.assign(result.table, props);
      else if (colName) result.columns.set(colName.toLowerCase(), toColumnProps(props));
    }

    pos = chunkEnd;
  }
  return result;
}

function parsePropEntries(
  buffer: Buffer,
  start: number,
  end: number,
  names: readonly string[],
  decodeString: (slice: Buffer) => string,
): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  let cursor = start;
  while (cursor + 6 <= end) {
    const propLen = buffer.readUInt16LE(cursor);
    if (propLen < 6 || cursor + propLen > end) break;
    const _flags = buffer.readUInt8(cursor + 2);
    const dataType = buffer.readUInt8(cursor + 3);
    const nameIndex = buffer.readUInt16LE(cursor + 4);
    const valLen = propLen - 6;
    const valSlice = buffer.subarray(cursor + 6, cursor + 6 + valLen);
    const propName = names[nameIndex];
    if (propName) props[propName] = decodePropValue(dataType, valSlice, decodeString);
    cursor += propLen;
  }
  return props;
}

function decodePropValue(dataType: number, slice: Buffer, decodeString: (slice: Buffer) => string): unknown {
  switch (dataType) {
    case 0x01: // Boolean
      return slice.length >= 1 ? slice[0] !== 0 : false;
    case 0x02: // Byte
      return slice.length >= 1 ? slice.readUInt8(0) : 0;
    case 0x03: // Int16
      return slice.length >= 2 ? slice.readInt16LE(0) : 0;
    case 0x04: // Int32
      return slice.length >= 4 ? slice.readInt32LE(0) : 0;
    case 0x06: // Float
      return slice.length >= 4 ? slice.readFloatLE(0) : 0;
    case 0x07: // Double
      return slice.length >= 8 ? slice.readDoubleLE(0) : 0;
    case 0x0a: // Text
    case 0x0c: // Memo
      return decodeString(slice);
    default:
      return slice;
  }
}

function toColumnProps(raw: Record<string, unknown>): AccessColumnProps {
  const num = (key: string) => (typeof raw[key] === 'number' ? raw[key] : undefined);
  const str = (key: string) => (typeof raw[key] === 'string' ? raw[key] : undefined);
  const bool = (key: string) => (typeof raw[key] === 'boolean' ? raw[key] : undefined);
  return {
    ...(num('TextFormat') !== undefined ? { textFormat: num('TextFormat') } : {}),
    ...(num('Attributes') !== undefined ? { attributes: num('Attributes') } : {}),
    ...(str('Format') !== undefined ? { format: str('Format') } : {}),
    ...(num('DecimalPlaces') !== undefined ? { decimalPlaces: num('DecimalPlaces') } : {}),
    ...(num('DisplayControl') !== undefined ? { displayControl: num('DisplayControl') } : {}),
    ...(str('RowSourceType') !== undefined ? { rowSourceType: str('RowSourceType') } : {}),
    ...(str('RowSource') !== undefined ? { rowSource: str('RowSource') } : {}),
    ...(bool('AllowMultipleValues') !== undefined
      ? { allowMultipleValues: bool('AllowMultipleValues') }
      : {}),
  };
}

/** Parses Access `Value List` RowSource strings like `"Red";"Green";"Blue"` or `1;"One";2;"Two"`. */
export function parseAccessValueList(rowSource: string): string[] {
  const items: string[] = [];
  let i = 0;
  while (i < rowSource.length) {
    while (i < rowSource.length && (rowSource[i] === ';' || rowSource[i] === ',' || /\s/.test(rowSource[i]!)))
      i++;
    if (i >= rowSource.length) break;
    if (rowSource[i] === '"' || rowSource[i] === "'") {
      const quote = rowSource[i]!;
      i++;
      let value = '';
      while (i < rowSource.length) {
        if (rowSource[i] === quote) {
          if (rowSource[i + 1] === quote) {
            value += quote;
            i += 2;
          } else {
            i++;
            break;
          }
        } else {
          value += rowSource[i]!;
          i++;
        }
      }
      if (value.trim()) items.push(value.trim());
    } else {
      const start = i;
      while (i < rowSource.length && rowSource[i] !== ';' && rowSource[i] !== ',') i++;
      const value = rowSource.slice(start, i).trim();
      if (value) items.push(value);
    }
  }
  return items;
}
