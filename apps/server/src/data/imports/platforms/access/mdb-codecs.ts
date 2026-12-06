import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { Column } from 'mdb-reader';

export interface JetFormat {
  pageSize: number;
  databaseDefinitionPage: { passwordSize: number; creationDateOffset: number | null };
  dataPage: { record: { countOffset: number; columnCountSize: number; variableColumnCountSize: number } };
  tableDefinitionPage: {
    rowCountOffset: number;
    columnCountOffset: number;
    variableColumnCountOffset: number;
    realIndexCountOffset: number;
    realIndexStartOffset: number;
    realIndexEntrySize: number;
    usageMapOffset: number;
    columnNames: { nameLengthSize: number };
    columnsDefinition: {
      entrySize: number;
      indexOffset: number;
      variableIndexOffset: number;
      fixedIndexOffset: number;
      sizeOffset: number;
      flagsOffset: number;
      typeOffset: number;
      complexTypeIdOffset?: number;
    };
  };
}

// Keep the version-specific mdb-reader access here.  Its public table reader expands usage maps
// during construction and decodes complex values eagerly.  Use only its format and scalar codecs.
const require = createRequire(import.meta.url);
const internal = (path: string) => require(fileURLToPath(new URL(path, import.meta.resolve('mdb-reader'))));
export const { getJetFormat } = internal('./JetFormat/index.js') as {
  getJetFormat(buffer: Buffer): JetFormat;
};
export const { decryptRC4 } = internal('./crypto/index.js') as {
  decryptRC4(key: Buffer, buffer: Buffer): Buffer;
};
export const { uncompressText } = internal('./unicodeCompression.js') as {
  uncompressText(buffer: Buffer, format: JetFormat): string;
};
export const { getColumnType, parseColumnFlags } = internal('./column.js') as {
  getColumnType(type: number): Column['type'];
  parseColumnFlags(flags: number): Pick<Column, 'fixedLength' | 'nullable' | 'autoLong' | 'autoUUID'>;
};
export const { readFieldValue } = internal('./data/index.js') as {
  readFieldValue(bytes: Buffer, column: Column, database: { format: JetFormat }): unknown;
};
