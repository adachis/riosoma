/**
 * Databricks against a local Thrift-over-HTTPS server using `@databricks/sql`'s real driver,
 * `TCLIService` processor, and Apache Arrow payloads.  Covers connection headers, initial
 * namespace, UTC session setup, named parameters, schema mapping, Arrow values, paging, errors,
 * timeouts, and resource cleanup.
 */
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { createRequire } from 'node:module';
import type { AddressInfo, Socket } from 'node:net';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { DBSQLClient, thrift } from '@databricks/sql';
import type { SourceConnection, SourceSelect } from '@riosoma/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ConnectorContext, SourceRow } from '@riosoma/connectors/internal/types.js';
import { databricksConnector } from './databricks.js';

const { TCLIService, TCLIService_types } = thrift;
const {
  PRECISION,
  SCALE,
  TArrayTypeEntry,
  TColumnDesc,
  TFetchOrientation,
  TMapTypeEntry,
  TOperationState,
  TOperationType,
  TPrimitiveTypeEntry,
  TProtocolVersion,
  TSparkRowSetType,
  TStatusCode,
  TStructTypeEntry,
  TTypeDesc,
  TTypeEntry,
  TTypeId,
  TTypeQualifierValue,
  TTypeQualifiers,
} = TCLIService_types;

type TStatus = InstanceType<typeof TCLIService_types.TStatus>;
type TTableSchema = InstanceType<typeof TCLIService_types.TTableSchema>;
type TColumnDesc = InstanceType<typeof TCLIService_types.TColumnDesc>;
type TTypeIdValue = InstanceType<typeof TCLIService_types.TPrimitiveTypeEntry>['type'];
type TOpenSessionReq = InstanceType<typeof TCLIService_types.TOpenSessionReq>;
type TCloseSessionReq = InstanceType<typeof TCLIService_types.TCloseSessionReq>;
type TExecuteStatementReq = InstanceType<typeof TCLIService_types.TExecuteStatementReq>;
type TGetOperationStatusReq = InstanceType<typeof TCLIService_types.TGetOperationStatusReq>;
type TGetResultSetMetadataReq = InstanceType<typeof TCLIService_types.TGetResultSetMetadataReq>;
type TFetchResultsReq = InstanceType<typeof TCLIService_types.TFetchResultsReq>;
type TCloseOperationReq = InstanceType<typeof TCLIService_types.TCloseOperationReq>;
type ThriftInt64 = TFetchResultsReq['maxRows'];

interface ThriftCodec {
  TBufferedTransport: {
    new (buffer?: Buffer, callback?: (msg: Buffer) => void): unknown;
    receiver: (
      callback: (transport: unknown, seqId: number) => void,
      seqId: number,
      maxLength?: number,
    ) => (data: Buffer) => void;
  };
  TBinaryProtocol: new (transport: unknown) => unknown;
}

interface Int64Constructor {
  new (value: number): ThriftInt64;
}

interface ArrowFieldInstance {
  readonly name: string;
  readonly type: unknown;
}

interface ArrowBuilder {
  append: (value: unknown) => void;
  finish: () => { toVector: () => unknown };
}

interface ArrowTable {
  readonly schema: unknown;
}

interface ArrowNamespace {
  Field: new (name: string, type: unknown, nullable?: boolean) => ArrowFieldInstance;
  Schema: new (fields: ArrowFieldInstance[]) => unknown;
  Int16: new () => unknown;
  Int32: new () => unknown;
  Int64: new () => unknown;
  Float64: new () => unknown;
  Bool: new () => unknown;
  Date_: new (unit: number) => unknown;
  DateUnit: { DAY: number };
  Timestamp: new (unit: number, timezone?: string) => unknown;
  TimeUnit: { MICROSECOND: number };
  Utf8: new () => unknown;
  Binary: new () => unknown;
  Decimal: new (scale: number, precision: number, bitWidth?: number) => unknown;
  List: new (child: ArrowFieldInstance) => unknown;
  Struct: new (children: ArrowFieldInstance[]) => unknown;
  Map_: new (entries: ArrowFieldInstance, keysSorted?: boolean) => unknown;
  Table: new (columns: Record<string, unknown>) => ArrowTable;
  RecordBatchWriter: new () => {
    reset: (sink?: unknown, schema?: unknown) => void;
    finish: () => void;
    toUint8Array: (sync: boolean) => Uint8Array;
  };
  makeBuilder: (options: { type: unknown; nullValues: unknown[] }) => ArrowBuilder;
  tableToIPC: (table: ArrowTable, type: 'stream' | 'file') => Uint8Array;
}

const driverRequire = createRequire(
  realpathSync(createRequire(import.meta.url).resolve('@databricks/sql/package.json')),
);
const thriftCodec = driverRequire('thrift') as ThriftCodec;
const Int64 = driverRequire('node-int64') as Int64Constructor;
const arrow = driverRequire('apache-arrow') as ArrowNamespace;

const HTTP_PATH = '/sql/1.0/warehouses/wire-warehouse-1';
/** Far above the 250 ms limit these tests set, and far below the driver's own 15 minutes. */
const STOPPED_WITHIN_MS = 10_000;
const TOKEN = ['wire', 'bearer', 'token', randomUUID()].join('-');

function der(tag: number, ...parts: Buffer[]): Buffer {
  const content = Buffer.concat(parts);
  const length: number[] = [];
  for (let rest = content.length; rest > 0; rest >>= 8) length.unshift(rest & 0xff);
  const header = content.length < 0x80 ? [content.length] : [0x80 | length.length, ...length];
  return Buffer.concat([Buffer.from([tag, ...header]), content]);
}

function oid(text: string): Buffer {
  const [first = 0, second = 0, ...rest] = text.split('.').map(Number);
  const bytes = [first * 40 + second];
  for (const arc of rest) {
    const encoded = [arc & 0x7f];
    for (let value = arc >> 7; value > 0; value >>= 7) encoded.unshift(0x80 | (value & 0x7f));
    bytes.push(...encoded);
  }
  return der(0x06, Buffer.from(bytes));
}

function generalizedTime(date: Date): Buffer {
  return der(0x18, Buffer.from(`${date.toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z`));
}

/** A self-signed EC certificate with an IP Subject Alternative Name for local loopback TLS. */
function selfSignedLoopback(ip: string): { cert: string; key: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const algorithm = der(0x30, oid('1.2.840.10045.4.3.2'));
  const name = der(0x30, der(0x31, der(0x30, oid('2.5.4.3'), der(0x0c, Buffer.from(ip)))));
  const serial = randomBytes(8);
  serial[0] = (serial[0]! & 0x7f) | 0x40;
  const now = Date.now();
  const ipBytes = Buffer.from(ip.split('.').map(Number));
  const san = der(0x30, oid('2.5.29.17'), der(0x04, der(0x30, der(0x87, ipBytes))));
  const extensions = der(0xa3, der(0x30, san));
  const tbs = der(
    0x30,
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    algorithm,
    name,
    der(0x30, generalizedTime(new Date(now - 60_000)), generalizedTime(new Date(now + 86_400_000))),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    extensions,
  );
  const body = der(0x30, tbs, algorithm, der(0x03, Buffer.from([0]), sign('sha256', tbs, privateKey)));
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${body
      .toString('base64')
      .match(/.{1,64}/g)!
      .join('\n')}\n-----END CERTIFICATE-----\n`,
    key: String(privateKey.export({ type: 'pkcs8', format: 'pem' })),
  };
}

function uuidBytes(): { uuid: string; bytes: Buffer } {
  const uuid = randomUUID();
  return { uuid, bytes: Buffer.from(uuid.replace(/-/g, ''), 'hex') };
}

function uuidFromHandle(handle: { guid: Buffer } | undefined): string {
  const hex = handle?.guid.toString('hex') ?? '';
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function okStatus(): TStatus {
  return new TCLIService_types.TStatus({ statusCode: TStatusCode.SUCCESS_STATUS });
}

function decimalWords(unscaledDigits: string): Uint32Array {
  let value = BigInt(unscaledDigits);
  const negative = value < 0n;
  if (negative) value = -value;
  const bytes = Buffer.alloc(16);
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  if (negative) {
    let carry = 1;
    for (let i = 0; i < 16; i += 1) {
      const sum = (~bytes[i]! & 0xff) + carry;
      bytes[i] = sum & 0xff;
      carry = sum >> 8;
    }
  }
  return new Uint32Array(bytes.buffer, bytes.byteOffset, 4);
}

function primitiveColumn(
  name: string,
  position: number,
  type: TTypeIdValue,
  qualifiers?: Record<string, number>,
): TColumnDesc {
  const typeQualifiers = qualifiers
    ? new TTypeQualifiers({
        qualifiers: Object.fromEntries(
          Object.entries(qualifiers).map(([key, value]) => [
            key,
            new TTypeQualifierValue({ i32Value: value }),
          ]),
        ),
      })
    : undefined;
  return new TColumnDesc({
    columnName: name,
    position,
    typeDesc: new TTypeDesc({
      types: [new TTypeEntry({ primitiveEntry: new TPrimitiveTypeEntry({ type, typeQualifiers }) })],
    }),
  });
}

function serializeArrowSchemaFromTable(table: ArrowTable): Buffer {
  const writer = new arrow.RecordBatchWriter();
  writer.reset(undefined, table.schema);
  writer.finish();
  // Strip the 8-byte IPC end-of-stream marker so RecordBatchReader reads subsequent arrowBatches.
  return Buffer.from(writer.toUint8Array(true)).subarray(0, -8);
}

function serializeArrowSchema(fields: ArrowFieldInstance[]): Buffer {
  const emptyColumns = Object.fromEntries(
    fields.map((field) => {
      const builder = arrow.makeBuilder({ type: field.type, nullValues: [null] });
      return [field.name, builder.finish().toVector()];
    }),
  );
  return serializeArrowSchemaFromTable(new arrow.Table(emptyColumns));
}

function serializeArrowBatch(fields: ArrowFieldInstance[], valuesByColumn: unknown[][]): Buffer {
  const vectors = fields.map((field, columnIndex) => {
    const builder = arrow.makeBuilder({ type: field.type, nullValues: [null] });
    for (const value of valuesByColumn[columnIndex]!) builder.append(value);
    return builder.finish().toVector();
  });
  const columns = Object.fromEntries(fields.map((field, index) => [field.name, vectors[index]!]));
  const table = new arrow.Table(columns);
  const schemaPrefixLength = serializeArrowSchemaFromTable(table).length;
  const ipc = Buffer.from(arrow.tableToIPC(table, 'stream'));
  return ipc.subarray(schemaPrefixLength);
}

interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
}

interface RecordedStatement {
  statement: string;
  parameters: Array<{ name?: string; type?: string; value?: string }>;
  canReadArrowResult?: boolean;
  useArrowNativeTypes?: {
    timestampAsArrow?: boolean;
    decimalAsArrow?: boolean;
    complexTypesAsArrow?: boolean;
  };
}

interface OperationPlan {
  hasResultSet?: boolean;
  schema?: TTableSchema;
  arrowSchema?: Buffer;
  /** Row slices for Arrow batches, concatenated per row across columns */
  arrowPages?: Array<{ batch: Buffer; rowCount: number }>;
  /** All rows for dynamic slicing by `TFetchResultsReq.maxRows` */
  allArrowRows?: {
    fields: ArrowFieldInstance[];
    schemaBytes: Buffer;
    columns: unknown[][];
  };
  errorMessage?: string;
  sqlState?: string;
  hangFetch?: boolean;
}

interface WireServerOptions {
  httpStatusOnRequest?: (req: IncomingMessage) => number | undefined;
  hangOpenSession?: boolean;
  hangAllAfterFirstStatement?: boolean;
  planStatement?: (statement: string, req: TExecuteStatementReq) => OperationPlan;
}

interface WireServer {
  port: number;
  requests: RecordedRequest[];
  openSessions: Set<string>;
  openOperations: Set<string>;
  counts: {
    openedSessions: number;
    closedSessions: number;
    openedOperations: number;
    closedOperations: number;
  };
  initialNamespaces: Array<{ catalogName?: string; schemaName?: string }>;
  statements: RecordedStatement[];
  fetches: Array<{
    statement: string;
    orientation?: number;
    maxRows: number;
    delivered: number;
    hasMoreRows: boolean;
  }>;
  waitForSocketsClosed: (timeoutMs?: number) => Promise<boolean>;
  close: () => Promise<void>;
}

const ALL_TYPES_SCHEMA = new TCLIService_types.TTableSchema({
  columns: [
    // Intentionally out of position order to verify the connector sorts by `position`.
    primitiveColumn('lookup', 10, TTypeId.MAP_TYPE),
    primitiveColumn('id', 0, TTypeId.BIGINT_TYPE),
    primitiveColumn('amount', 1, TTypeId.DECIMAL_TYPE, { [PRECISION]: 30, [SCALE]: 4 }),
    primitiveColumn('ratio', 2, TTypeId.DOUBLE_TYPE),
    primitiveColumn('flag', 3, TTypeId.BOOLEAN_TYPE),
    primitiveColumn('day', 4, TTypeId.DATE_TYPE),
    primitiveColumn('stamp', 5, TTypeId.TIMESTAMP_TYPE),
    primitiveColumn('label', 6, TTypeId.STRING_TYPE),
    primitiveColumn('raw', 7, TTypeId.BINARY_TYPE),
    new TColumnDesc({
      columnName: 'tags',
      position: 8,
      typeDesc: new TTypeDesc({
        types: [
          new TTypeEntry({ arrayEntry: new TArrayTypeEntry({ objectTypePtr: 1 }) }),
          new TTypeEntry({ primitiveEntry: new TPrimitiveTypeEntry({ type: TTypeId.STRING_TYPE }) }),
        ],
      }),
    }),
    new TColumnDesc({
      columnName: 'address',
      position: 9,
      typeDesc: new TTypeDesc({
        types: [
          new TTypeEntry({ structEntry: new TStructTypeEntry({ nameToTypePtr: { city: 1, zip: 2 } }) }),
          new TTypeEntry({ primitiveEntry: new TPrimitiveTypeEntry({ type: TTypeId.STRING_TYPE }) }),
          new TTypeEntry({ primitiveEntry: new TPrimitiveTypeEntry({ type: TTypeId.INT_TYPE }) }),
        ],
      }),
    }),
  ].map((column) =>
    column.columnName === 'lookup'
      ? new TColumnDesc({
          columnName: 'lookup',
          position: 10,
          typeDesc: new TTypeDesc({
            types: [
              new TTypeEntry({ mapEntry: new TMapTypeEntry({ keyTypePtr: 1, valueTypePtr: 2 }) }),
              new TTypeEntry({ primitiveEntry: new TPrimitiveTypeEntry({ type: TTypeId.STRING_TYPE }) }),
              new TTypeEntry({ primitiveEntry: new TPrimitiveTypeEntry({ type: TTypeId.INT_TYPE }) }),
            ],
          }),
        })
      : column,
  ),
});

const SAMPLE_FIELDS: ArrowFieldInstance[] = [
  new arrow.Field('id', new arrow.Int64(), false),
  new arrow.Field('part', new arrow.Int16(), false),
  new arrow.Field('label', new arrow.Utf8(), true),
  new arrow.Field('amount', new arrow.Decimal(4, 30, 128), true),
  new arrow.Field('ratio', new arrow.Float64(), true),
  new arrow.Field('flag', new arrow.Bool(), true),
  new arrow.Field('day', new arrow.Date_(arrow.DateUnit.DAY), true),
  new arrow.Field('stamp', new arrow.Timestamp(arrow.TimeUnit.MICROSECOND, 'UTC'), true),
  new arrow.Field('local_time', new arrow.Timestamp(arrow.TimeUnit.MICROSECOND), true),
  new arrow.Field('tags', new arrow.List(new arrow.Field('element', new arrow.Utf8(), true)), true),
  new arrow.Field(
    'address',
    new arrow.Struct([
      new arrow.Field('city', new arrow.Utf8(), true),
      new arrow.Field('zip', new arrow.Int32(), true),
    ]),
    true,
  ),
  new arrow.Field(
    'lookup',
    new arrow.Map_(
      new arrow.Field(
        'entries',
        new arrow.Struct([
          new arrow.Field('key', new arrow.Utf8(), false),
          new arrow.Field('value', new arrow.Int32(), true),
        ]),
        false,
      ),
      false,
    ),
    true,
  ),
  new arrow.Field('raw', new arrow.Binary(), true),
];

const SAMPLE_SCHEMA = new TCLIService_types.TTableSchema({
  columns: [
    primitiveColumn('id', 0, TTypeId.BIGINT_TYPE),
    primitiveColumn('part', 1, TTypeId.SMALLINT_TYPE),
    primitiveColumn('label', 2, TTypeId.STRING_TYPE),
    primitiveColumn('amount', 3, TTypeId.DECIMAL_TYPE, { [PRECISION]: 30, [SCALE]: 4 }),
    primitiveColumn('ratio', 4, TTypeId.DOUBLE_TYPE),
    primitiveColumn('flag', 5, TTypeId.BOOLEAN_TYPE),
    primitiveColumn('day', 6, TTypeId.DATE_TYPE),
    primitiveColumn('stamp', 7, TTypeId.TIMESTAMP_TYPE),
    primitiveColumn('local_time', 8, TTypeId.TIMESTAMP_TYPE),
    new TColumnDesc({
      columnName: 'tags',
      position: 9,
      typeDesc: new TTypeDesc({
        types: [new TTypeEntry({ arrayEntry: new TArrayTypeEntry({ objectTypePtr: 1 }) })],
      }),
    }),
    new TColumnDesc({
      columnName: 'address',
      position: 10,
      typeDesc: new TTypeDesc({
        types: [new TTypeEntry({ structEntry: new TStructTypeEntry({ nameToTypePtr: { city: 1 } }) })],
      }),
    }),
    new TColumnDesc({
      columnName: 'lookup',
      position: 11,
      typeDesc: new TTypeDesc({
        types: [new TTypeEntry({ mapEntry: new TMapTypeEntry({ keyTypePtr: 1, valueTypePtr: 2 }) })],
      }),
    }),
    primitiveColumn('raw', 12, TTypeId.BINARY_TYPE),
  ],
});

function buildSampleRows(count: number): {
  fields: ArrowFieldInstance[];
  schemaBytes: Buffer;
  columns: unknown[][];
} {
  const schemaBytes = serializeArrowSchema(SAMPLE_FIELDS);
  const columns: unknown[][] = Array.from({ length: SAMPLE_FIELDS.length }, () => []);
  const dayMs = Date.UTC(2026, 1, 3);
  const stampMs = Date.UTC(2026, 1, 3, 2, 5, 6);
  const localMs = Date.UTC(2026, 1, 3, 4, 5, 6);
  const amountWords = decimalWords('123456789012345678901200');
  for (let i = 0; i < count; i += 1) {
    columns[0]!.push(9007199254740993n + BigInt(i));
    columns[1]!.push(i);
    columns[2]!.push(`row ${i}`);
    columns[3]!.push(amountWords);
    columns[4]!.push(1.25);
    columns[5]!.push(true);
    columns[6]!.push(dayMs);
    columns[7]!.push(stampMs);
    columns[8]!.push(localMs);
    columns[9]!.push(['a', 'b']);
    columns[10]!.push({ city: 'Lisbon', zip: 1000 });
    columns[11]!.push(new Map([['k', 7]]));
    columns[12]!.push(Buffer.from('abc'));
  }
  return { fields: SAMPLE_FIELDS, schemaBytes, columns };
}

function arrowFromRows(
  columnNames: Array<[string, TTypeIdValue, arrowType?: unknown]>,
  rows: Array<Record<string, unknown>>,
): {
  schema: TTableSchema;
  arrowSchema: Buffer;
  batch: Buffer;
  rowCount: number;
} {
  const schema = new TCLIService_types.TTableSchema({
    columns: columnNames.map(([name, type], index) => primitiveColumn(name, index, type)),
  });
  const fields = columnNames.map(
    ([name, type, explicitType]) =>
      new arrow.Field(
        name,
        explicitType ??
          (type === TTypeId.BIGINT_TYPE
            ? new arrow.Int64()
            : type === TTypeId.INT_TYPE
              ? new arrow.Int32()
              : new arrow.Utf8()),
        true,
      ),
  );
  const arrowSchema = serializeArrowSchema(fields);
  const columns = columnNames.map(([name]) => rows.map((row) => row[name] ?? null));
  const batch = rows.length > 0 ? serializeArrowBatch(fields, columns) : Buffer.alloc(0);
  return { schema, arrowSchema, batch, rowCount: rows.length };
}

const SAMPLE_COLUMN_ROWS = [
  {
    column_name: 'id',
    data_type: 'BIGINT',
    full_data_type: 'bigint',
    is_nullable: 'NO',
    numeric_scale: null,
    character_maximum_length: null,
  },
  {
    column_name: 'part',
    data_type: 'SMALLINT',
    full_data_type: 'smallint',
    is_nullable: 'NO',
    numeric_scale: null,
    character_maximum_length: null,
  },
  {
    column_name: 'label',
    data_type: 'STRING',
    full_data_type: 'string',
    is_nullable: 'YES',
    numeric_scale: null,
    character_maximum_length: null,
  },
  {
    column_name: 'amount',
    data_type: 'DECIMAL',
    full_data_type: 'decimal(30,4)',
    is_nullable: 'YES',
    numeric_scale: 4,
    character_maximum_length: null,
  },
  {
    column_name: 'ratio',
    data_type: 'DOUBLE',
    full_data_type: 'double',
    is_nullable: 'YES',
    numeric_scale: null,
    character_maximum_length: null,
  },
  {
    column_name: 'flag',
    data_type: 'BOOLEAN',
    full_data_type: 'boolean',
    is_nullable: 'YES',
    numeric_scale: null,
    character_maximum_length: null,
  },
  {
    column_name: 'day',
    data_type: 'DATE',
    full_data_type: 'date',
    is_nullable: 'YES',
    numeric_scale: null,
    character_maximum_length: null,
  },
  {
    column_name: 'stamp',
    data_type: 'TIMESTAMP',
    full_data_type: 'timestamp',
    is_nullable: 'YES',
    numeric_scale: null,
    character_maximum_length: null,
  },
  {
    column_name: 'local_time',
    data_type: 'TIMESTAMP_NTZ',
    full_data_type: 'timestamp_ntz',
    is_nullable: 'YES',
    numeric_scale: null,
    character_maximum_length: null,
  },
  {
    column_name: 'tags',
    data_type: 'ARRAY',
    full_data_type: 'array<string>',
    is_nullable: 'YES',
    numeric_scale: null,
    character_maximum_length: null,
  },
  {
    column_name: 'address',
    data_type: 'STRUCT',
    full_data_type: 'struct<city:string,zip:int>',
    is_nullable: 'YES',
    numeric_scale: null,
    character_maximum_length: null,
  },
  {
    column_name: 'lookup',
    data_type: 'MAP',
    full_data_type: 'map<string,int>',
    is_nullable: 'YES',
    numeric_scale: null,
    character_maximum_length: null,
  },
  {
    column_name: 'raw',
    data_type: 'BINARY',
    full_data_type: 'binary',
    is_nullable: 'YES',
    numeric_scale: null,
    character_maximum_length: null,
  },
];

function defaultPlan(statement: string): OperationPlan {
  if (statement === "SET TIME ZONE 'UTC'") {
    const built = arrowFromRows(
      [
        ['key', TTypeId.STRING_TYPE],
        ['value', TTypeId.STRING_TYPE],
      ],
      [{ key: 'spark.sql.session.timeZone', value: 'UTC' }],
    );
    return {
      hasResultSet: true,
      schema: built.schema,
      arrowSchema: built.arrowSchema,
      arrowPages: [{ batch: built.batch, rowCount: built.rowCount }],
    };
  }
  if (statement.includes('SELECT version()')) {
    const built = arrowFromRows([['version', TTypeId.STRING_TYPE]], [{ version: '3.5.0 wire-hash' }]);
    return {
      hasResultSet: true,
      schema: built.schema,
      arrowSchema: built.arrowSchema,
      arrowPages: [{ batch: built.batch, rowCount: built.rowCount }],
    };
  }
  if (statement.includes('SELECT current_catalog()')) {
    const built = arrowFromRows([['catalog', TTypeId.STRING_TYPE]], [{ catalog: 'analytics' }]);
    return {
      hasResultSet: true,
      schema: built.schema,
      arrowSchema: built.arrowSchema,
      arrowPages: [{ batch: built.batch, rowCount: built.rowCount }],
    };
  }
  if (statement.includes('`information_schema`.`tables`')) {
    const built = arrowFromRows(
      [
        ['table_schema', TTypeId.STRING_TYPE],
        ['table_name', TTypeId.STRING_TYPE],
        ['table_type', TTypeId.STRING_TYPE],
      ],
      [{ table_schema: 'sales', table_name: 'sample_rows', table_type: 'MANAGED' }],
    );
    return {
      hasResultSet: true,
      schema: built.schema,
      arrowSchema: built.arrowSchema,
      arrowPages: [{ batch: built.batch, rowCount: built.rowCount }],
    };
  }
  if (statement.includes('`information_schema`.`columns`')) {
    const built = arrowFromRows(
      [
        ['column_name', TTypeId.STRING_TYPE],
        ['data_type', TTypeId.STRING_TYPE],
        ['full_data_type', TTypeId.STRING_TYPE],
        ['is_nullable', TTypeId.STRING_TYPE],
        ['numeric_scale', TTypeId.INT_TYPE],
        ['character_maximum_length', TTypeId.INT_TYPE],
      ],
      SAMPLE_COLUMN_ROWS,
    );
    return {
      hasResultSet: true,
      schema: built.schema,
      arrowSchema: built.arrowSchema,
      arrowPages: [{ batch: built.batch, rowCount: built.rowCount }],
    };
  }
  if (statement.includes('FROM `analytics`.`sales`.`sample_rows`')) {
    return {
      hasResultSet: true,
      schema: SAMPLE_SCHEMA,
      allArrowRows: buildSampleRows(13),
    };
  }
  return { hasResultSet: false };
}

let tlsIdentity: { cert: string; key: string };
let originalCas: string[];
const serversToClose: WireServer[] = [];

beforeAll(() => {
  tlsIdentity = selfSignedLoopback('127.0.0.1');
  originalCas = getCACertificates('default');
  setDefaultCACertificates([...originalCas, tlsIdentity.cert]);
});

afterEach(async () => {
  await Promise.all(serversToClose.splice(0).map((server) => server.close()));
});

afterAll(() => {
  setDefaultCACertificates(originalCas);
});

async function startWireServer(options: WireServerOptions = {}): Promise<WireServer> {
  const requests: RecordedRequest[] = [];
  const openSessions = new Set<string>();
  const openOperations = new Set<string>();
  const initialNamespaces: Array<{ catalogName?: string; schemaName?: string }> = [];
  const statements: RecordedStatement[] = [];
  const fetches: WireServer['fetches'] = [];
  const counts = {
    openedSessions: 0,
    closedSessions: 0,
    openedOperations: 0,
    closedOperations: 0,
  };
  const activeSockets = new Set<Socket>();
  const socketClosedWaiters: Array<() => void> = [];
  const operations = new Map<
    string,
    {
      statement: string;
      plan: OperationPlan;
      offset: number;
      pageIndex: number;
    }
  >();
  let hangSubsequentRequests = false;

  const handler = {
    OpenSession(req: TOpenSessionReq) {
      if (options.hangOpenSession || hangSubsequentRequests) {
        return new Promise<never>(() => undefined);
      }
      const { uuid, bytes } = uuidBytes();
      openSessions.add(uuid);
      counts.openedSessions += 1;
      initialNamespaces.push({
        ...(req.initialNamespace?.catalogName === undefined
          ? {}
          : { catalogName: req.initialNamespace.catalogName }),
        ...(req.initialNamespace?.schemaName === undefined
          ? {}
          : { schemaName: req.initialNamespace.schemaName }),
      });
      return new TCLIService_types.TOpenSessionResp({
        status: okStatus(),
        serverProtocolVersion: TProtocolVersion.SPARK_CLI_SERVICE_PROTOCOL_V8,
        sessionHandle: new TCLIService_types.TSessionHandle({
          sessionId: new TCLIService_types.THandleIdentifier({ guid: bytes, secret: uuidBytes().bytes }),
        }),
      });
    },
    CloseSession(req: TCloseSessionReq) {
      if (hangSubsequentRequests) {
        return new Promise<never>(() => undefined);
      }
      const id = uuidFromHandle(req.sessionHandle.sessionId);
      openSessions.delete(id);
      counts.closedSessions += 1;
      return new TCLIService_types.TCloseSessionResp({ status: okStatus() });
    },
    ExecuteStatement(req: TExecuteStatementReq) {
      if (hangSubsequentRequests) {
        return new Promise<never>(() => undefined);
      }
      statements.push({
        statement: req.statement,
        parameters: (req.parameters ?? []).map((parameter) => ({
          name: parameter.name,
          type: parameter.type,
          value: parameter.value?.stringValue,
        })),
        canReadArrowResult: req.canReadArrowResult,
        useArrowNativeTypes: req.useArrowNativeTypes
          ? {
              timestampAsArrow: req.useArrowNativeTypes.timestampAsArrow,
              decimalAsArrow: req.useArrowNativeTypes.decimalAsArrow,
              complexTypesAsArrow: req.useArrowNativeTypes.complexTypesAsArrow,
            }
          : undefined,
      });
      const plan = options.planStatement?.(req.statement, req) ?? defaultPlan(req.statement);
      if (options.hangAllAfterFirstStatement && req.statement !== "SET TIME ZONE 'UTC'") {
        hangSubsequentRequests = true;
      }
      const { uuid, bytes } = uuidBytes();
      openOperations.add(uuid);
      counts.openedOperations += 1;
      operations.set(uuid, { statement: req.statement, plan, offset: 0, pageIndex: 0 });
      return new TCLIService_types.TExecuteStatementResp({
        status: okStatus(),
        operationHandle: new TCLIService_types.TOperationHandle({
          operationId: new TCLIService_types.THandleIdentifier({ guid: bytes, secret: uuidBytes().bytes }),
          operationType: TOperationType.EXECUTE_STATEMENT,
          hasResultSet: plan.hasResultSet ?? true,
        }),
      });
    },
    GetOperationStatus(req: TGetOperationStatusReq) {
      if (hangSubsequentRequests) {
        return new Promise<never>(() => undefined);
      }
      const id = uuidFromHandle(req.operationHandle.operationId);
      const entry = operations.get(id);
      if (entry?.plan.errorMessage) {
        return new TCLIService_types.TGetOperationStatusResp({
          status: okStatus(),
          operationState: TOperationState.ERROR_STATE,
          sqlState: entry.plan.sqlState ?? '42P01',
          errorMessage: entry.plan.errorMessage,
          displayMessage: entry.plan.errorMessage,
        });
      }
      return new TCLIService_types.TGetOperationStatusResp({
        status: okStatus(),
        operationState: TOperationState.FINISHED_STATE,
        hasResultSet: entry?.plan.hasResultSet ?? true,
      });
    },
    GetResultSetMetadata(req: TGetResultSetMetadataReq) {
      if (hangSubsequentRequests) {
        return new Promise<never>(() => undefined);
      }
      const id = uuidFromHandle(req.operationHandle.operationId);
      const entry = operations.get(id);
      const arrowSchema = entry?.plan.arrowSchema ?? entry?.plan.allArrowRows?.schemaBytes;
      return new TCLIService_types.TGetResultSetMetadataResp({
        status: okStatus(),
        schema: entry?.plan.schema,
        resultFormat: TSparkRowSetType.ARROW_BASED_SET,
        lz4Compressed: false,
        arrowSchema,
      });
    },
    FetchResults(req: TFetchResultsReq) {
      const id = uuidFromHandle(req.operationHandle.operationId);
      const entry = operations.get(id);
      if (hangSubsequentRequests || entry?.plan.hangFetch) {
        if (options.hangAllAfterFirstStatement) hangSubsequentRequests = true;
        return new Promise<never>(() => undefined);
      }
      const requested = req.maxRows.toNumber();
      if (!entry) {
        return new TCLIService_types.TFetchResultsResp({
          status: okStatus(),
          hasMoreRows: false,
          results: new TCLIService_types.TRowSet({
            startRowOffset: new Int64(0),
            rows: [],
            arrowBatches: [],
          }),
        });
      }
      let batchBuffer: Buffer = Buffer.alloc(0);
      let delivered = 0;
      let hasMoreRows = false;
      const startOffset = entry.offset;

      if (entry.plan.allArrowRows) {
        const { fields, columns } = entry.plan.allArrowRows;
        const total = columns[0]?.length ?? 0;
        const end = Math.min(total, startOffset + requested);
        delivered = end - startOffset;
        if (delivered > 0) {
          const slice = columns.map((column) => column.slice(startOffset, end));
          batchBuffer = serializeArrowBatch(fields, slice);
        }
        entry.offset = end;
        hasMoreRows = end < total;
      } else if (entry.plan.arrowPages) {
        const page = entry.plan.arrowPages[entry.pageIndex];
        entry.pageIndex += 1;
        if (page) {
          batchBuffer = page.batch;
          delivered = page.rowCount;
          entry.offset += delivered;
        }
        hasMoreRows = entry.pageIndex < entry.plan.arrowPages.length;
      }

      fetches.push({
        statement: entry.statement,
        orientation: req.orientation,
        maxRows: requested,
        delivered,
        hasMoreRows,
      });

      return new TCLIService_types.TFetchResultsResp({
        status: okStatus(),
        hasMoreRows,
        results: new TCLIService_types.TRowSet({
          startRowOffset: new Int64(startOffset),
          rows: [],
          arrowBatches:
            delivered > 0
              ? [
                  new TCLIService_types.TSparkArrowBatch({
                    batch: batchBuffer,
                    rowCount: new Int64(delivered),
                  }),
                ]
              : [],
        }),
      });
    },
    CancelOperation() {
      if (hangSubsequentRequests) {
        return new Promise<never>(() => undefined);
      }
      return new TCLIService_types.TCancelOperationResp({ status: okStatus() });
    },
    CloseOperation(req: TCloseOperationReq) {
      if (hangSubsequentRequests) {
        return new Promise<never>(() => undefined);
      }
      const id = uuidFromHandle(req.operationHandle.operationId);
      openOperations.delete(id);
      operations.delete(id);
      counts.closedOperations += 1;
      return new TCLIService_types.TCloseOperationResp({ status: okStatus() });
    },
  };

  const processor = new TCLIService.Processor(handler);

  const server: HttpsServer = createHttpsServer(
    { cert: tlsIdentity.cert, key: tlsIdentity.key },
    (request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        requests.push({
          method: request.method ?? '',
          url: request.url ?? '',
          headers: request.headers,
        });
        const forcedStatus = options.httpStatusOnRequest?.(request);
        if (forcedStatus !== undefined) {
          response.writeHead(forcedStatus, { 'Content-Type': 'text/plain', Connection: 'close' });
          response.end(`HTTP ${forcedStatus}`);
          return;
        }
        const body = Buffer.concat(chunks);
        let responded = false;
        const outTransport = new thriftCodec.TBufferedTransport(undefined, (outputBuffer) => {
          if (responded || response.writableEnded) return;
          responded = true;
          response.writeHead(200, {
            'Content-Type': 'application/x-thrift',
            Connection: 'close',
          });
          response.end(outputBuffer);
        });
        const receive = thriftCodec.TBufferedTransport.receiver(
          (inTransport) => {
            const input = new thriftCodec.TBinaryProtocol(inTransport);
            const output = new thriftCodec.TBinaryProtocol(outTransport);
            processor.process(input, output);
          },
          0,
          body.length,
        );
        receive(body);
      });
    },
  );

  server.on('connection', (socket: Socket) => {
    activeSockets.add(socket);
    socket.on('close', () => {
      activeSockets.delete(socket);
      if (activeSockets.size === 0) {
        for (const notify of socketClosedWaiters.splice(0)) notify();
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  const wire: WireServer = {
    port,
    requests,
    openSessions,
    openOperations,
    counts,
    initialNamespaces,
    statements,
    fetches,
    waitForSocketsClosed: (timeoutMs = STOPPED_WITHIN_MS) => {
      if (activeSockets.size === 0) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), timeoutMs);
        socketClosedWaiters.push(() => {
          clearTimeout(timer);
          resolve(true);
        });
      });
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  serversToClose.push(wire);
  return wire;
}

function contextFor(
  port: number,
  overrides: { catalog?: string; schema?: string; timeoutMs?: number; token?: string } = {},
): ConnectorContext {
  const connection: SourceConnection = {
    kind: 'databricks',
    host: `127.0.0.1:${port}`,
    httpPath: HTTP_PATH,
    ...(overrides.catalog === undefined ? {} : { catalog: overrides.catalog }),
    ...(overrides.schema === undefined ? {} : { schema: overrides.schema }),
  };
  return {
    connection,
    secrets: { token: overrides.token ?? TOKEN },
    timeoutMs: overrides.timeoutMs ?? 5_000,
  };
}

function expectEverythingClosed(server: WireServer): void {
  expect(server.openOperations.size).toBe(0);
  expect(server.openSessions.size).toBe(0);
  expect(server.counts.closedOperations).toBe(server.counts.openedOperations);
  expect(server.counts.closedSessions).toBe(server.counts.openedSessions);
  for (const request of server.requests) {
    expect(request.method).toBe('POST');
    expect(request.url).toBe(HTTP_PATH);
  }
}

describe('databricks connector over the wire', () => {
  it('sends path, bearer token, riosoma user agent, initial namespace, and UTC timezone first', async () => {
    const server = await startWireServer();
    const ctx = contextFor(server.port, { catalog: 'analytics', schema: 'sales' });

    const result = await databricksConnector.test(ctx);
    expect(result.ok, JSON.stringify(result.steps)).toBe(true);
    expect(result.steps.map((step) => [step.step, step.status])).toEqual([
      ['resolve', 'ok'],
      ['connect', 'ok'],
      ['tls', 'ok'],
      ['authenticate', 'ok'],
      ['query', 'ok'],
    ]);
    expect(result.serverVersion).toBe('Databricks (Spark 3.5.0)');

    expect(server.requests.length).toBeGreaterThan(0);
    for (const request of server.requests) {
      expect(request.url).toBe(HTTP_PATH);
      expect(request.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(request.headers['user-agent']).toContain('riosoma');
    }
    expect(server.initialNamespaces).toEqual([{ catalogName: 'analytics', schemaName: 'sales' }]);
    expect(server.statements[0]?.statement).toBe("SET TIME ZONE 'UTC'");
    expect(server.statements[1]?.statement).toBe('SELECT version() AS version');

    const defaultServer = await startWireServer();
    await databricksConnector.listObjects(contextFor(defaultServer.port));
    expect(defaultServer.initialNamespaces).toEqual([{}]);
    expect(defaultServer.statements[0]?.statement).toBe("SET TIME ZONE 'UTC'");
    expect(defaultServer.statements[1]?.statement).toBe('SELECT current_catalog() AS catalog');
    expectEverythingClosed(defaultServer);
    expectEverythingClosed(server);
  });

  // The driver sends no telemetry to a loopback address, so the setting is what a test can see.
  it("turns the driver's telemetry off", async () => {
    const connect = vi.spyOn(DBSQLClient.prototype, 'connect');
    try {
      const server = await startWireServer();
      await databricksConnector.listObjects(contextFor(server.port));
      expect(connect).toHaveBeenCalledTimes(1);
      expect(connect.mock.calls[0]?.[0]).toMatchObject({ telemetryEnabled: false });
    } finally {
      connect.mockRestore();
    }
  });

  it('sends named parameters as :schema and :table', async () => {
    const server = await startWireServer();
    const ctx = contextFor(server.port, { catalog: 'analytics', schema: 'sales' });

    const described = await databricksConnector.describe(ctx, {
      kind: 'object',
      object: { schema: 'sales', name: 'sample_rows' },
    });
    expect(described.length).toBe(SAMPLE_COLUMN_ROWS.length);

    const lookup = server.statements.find((entry) =>
      entry.statement.includes('`information_schema`.`columns`'),
    );
    expect(lookup?.statement).toContain('lower(table_schema) = lower(:schema)');
    expect(lookup?.statement).toContain('lower(table_name) = lower(:table)');
    expect(lookup?.parameters).toEqual([
      { name: 'schema', type: 'STRING', value: 'sales' },
      { name: 'table', type: 'STRING', value: 'sample_rows' },
    ]);
    expectEverythingClosed(server);
  });

  it('maps getSchema types in position order, decimal precision/scale, and empty schemas', async () => {
    const server = await startWireServer({
      planStatement: (statement) => {
        if (statement.includes('FROM (\nSELECT all_types')) {
          return {
            hasResultSet: true,
            schema: ALL_TYPES_SCHEMA,
            arrowSchema: serializeArrowSchema([new arrow.Field('id', new arrow.Int64(), true)]),
          };
        }
        if (statement.includes('FROM (\nSELECT empty_cols')) {
          return { hasResultSet: false };
        }
        if (statement.includes('FROM (\nSELECT zero_cols')) {
          return { hasResultSet: true, schema: new TCLIService_types.TTableSchema({ columns: [] }) };
        }
        return defaultPlan(statement);
      },
    });
    const ctx = contextFor(server.port, { catalog: 'analytics', schema: 'sales' });

    const columns = await databricksConnector.describe(ctx, {
      kind: 'query',
      sql: 'SELECT all_types FROM t',
    });
    expect(columns.map((column) => [column.name, column.sourceType, column.suggested])).toEqual([
      ['id', 'BIGINT', { type: 'number', options: { precision: 0 } }],
      ['amount', 'DECIMAL(30,4)', { type: 'number', options: { precision: 4 } }],
      ['ratio', 'DOUBLE', { type: 'number', options: { precision: null } }],
      ['flag', 'BOOLEAN', { type: 'checkbox', options: {} }],
      ['day', 'DATE', { type: 'date', options: {} }],
      ['stamp', 'TIMESTAMP', { type: 'date', options: { includeTime: true, timeZone: 'UTC' } }],
      ['label', 'STRING', { type: 'text', options: {} }],
      ['raw', 'BINARY', null],
      ['tags', 'ARRAY', { type: 'longText', options: {} }],
      ['address', 'STRUCT', { type: 'longText', options: {} }],
      ['lookup', 'MAP', { type: 'longText', options: {} }],
    ]);

    const emptyColumns = await databricksConnector.describe(ctx, {
      kind: 'query',
      sql: 'SELECT empty_cols FROM t',
    });
    expect(emptyColumns).toEqual([]);
    const zeroColumns = await databricksConnector.describe(ctx, {
      kind: 'query',
      sql: 'SELECT zero_cols FROM t',
    });
    expect(zeroColumns).toEqual([]);
    expectEverythingClosed(server);
  });

  it('decodes Arrow results, preserves wide integer and decimal digits, converts nested values, and pages in order', async () => {
    const server = await startWireServer();
    const ctx = contextFor(server.port, { catalog: 'analytics', schema: 'sales' });
    const select: SourceSelect = { kind: 'object', object: { schema: 'sales', name: 'sample_rows' } };

    const preview = await databricksConnector.preview(ctx, select, 3);
    expect(preview.rows).toHaveLength(3);
    const previewRow = Object.fromEntries(
      preview.columns.map((column, index) => [column.name, preview.rows[0]?.[index]]),
    );
    expect(previewRow).toMatchObject({
      flag: true,
      day: '2026-02-03',
      stamp: '2026-02-03T02:05:06.000Z',
      local_time: '2026-02-03T04:05:06.000Z',
      tags: '["a","b"]',
      address: '{"city":"Lisbon","zip":1000}',
      lookup: '{"k":7}',
      ratio: 1.25,
      raw: null,
    });

    const dataQuery = server.statements.find((entry) =>
      entry.statement.includes('FROM `analytics`.`sales`.`sample_rows` LIMIT 3'),
    );
    expect(dataQuery?.canReadArrowResult).toBe(true);
    expect(dataQuery?.useArrowNativeTypes).toEqual({
      timestampAsArrow: true,
      decimalAsArrow: true,
      complexTypesAsArrow: true,
    });

    server.fetches.length = 0;
    const batches: SourceRow[][] = [];
    for await (const batch of databricksConnector.read(ctx, select, {
      columns: ['id', 'label', 'amount', 'day', 'stamp', 'local_time', 'tags', 'address', 'lookup'],
      types: {
        id: 'text',
        label: 'text',
        amount: 'text',
        day: 'date',
        stamp: 'date',
        local_time: 'date',
        tags: 'longText',
        address: 'longText',
        lookup: 'longText',
      },
      keyColumns: ['id', 'part'],
      batchSize: 4,
    })) {
      batches.push(batch);
    }

    expect(batches.map((batch) => batch.length)).toEqual([4, 4, 4, 1]);
    expect(batches.flat().map((row) => row.values.label)).toEqual(
      Array.from({ length: 13 }, (_unused, index) => `row ${index}`),
    );
    expect(batches.flat().map((row) => row.key)).toEqual(
      Array.from({ length: 13 }, (_unused, index) =>
        JSON.stringify([String(9007199254740993n + BigInt(index)), index]),
      ),
    );
    expect(batches[0]?.[0]?.values).toEqual({
      id: '9007199254740993',
      label: 'row 0',
      amount: '12345678901234567890.1200',
      day: '2026-02-03',
      stamp: '2026-02-03T02:05:06.000Z',
      local_time: '2026-02-03T04:05:06.000Z',
      tags: '["a","b"]',
      address: '{"city":"Lisbon","zip":1000}',
      lookup: '{"k":7}',
    });

    const readFetches = server.fetches
      .filter(
        (entry) =>
          entry.statement ===
          'SELECT `id`, `label`, `amount`, `day`, `stamp`, `local_time`, `tags`, `address`, `lookup`, `part` FROM `analytics`.`sales`.`sample_rows`',
      )
      .map(({ orientation, maxRows, delivered, hasMoreRows }) => ({
        orientation,
        maxRows,
        delivered,
        hasMoreRows,
      }));
    expect(readFetches).toEqual([
      { orientation: TFetchOrientation.FETCH_FIRST, maxRows: 4, delivered: 4, hasMoreRows: true },
      { orientation: TFetchOrientation.FETCH_NEXT, maxRows: 4, delivered: 4, hasMoreRows: true },
      { orientation: TFetchOrientation.FETCH_NEXT, maxRows: 4, delivered: 4, hasMoreRows: true },
      { orientation: TFetchOrientation.FETCH_NEXT, maxRows: 4, delivered: 1, hasMoreRows: false },
    ]);
    expectEverythingClosed(server);
  });

  it('rejects HTTP 401 and 403 token refusals without leaking the token', async () => {
    for (const statusCode of [401, 403]) {
      const server = await startWireServer({ httpStatusOnRequest: () => statusCode });
      const ctx = contextFor(server.port, { catalog: 'analytics', schema: 'sales' });

      const testResult = await databricksConnector.test(ctx);
      expect(testResult.ok).toBe(false);
      expect(testResult.steps.at(-1)).toMatchObject({
        step: 'authenticate',
        status: 'failed',
        messageKey: 'sources.test.authenticate',
      });
      expect(testResult.steps.at(-1)?.detail).toContain(String(statusCode));
      expect(JSON.stringify(testResult)).not.toContain(TOKEN);

      await expect(databricksConnector.listObjects(ctx)).rejects.toMatchObject({
        messageKey: 'sources.sync.read',
        detail: expect.stringContaining(String(statusCode)),
      });
      expect(await server.waitForSocketsClosed()).toBe(true);
      expectEverythingClosed(server);
    }
  });

  it('maps TABLE_OR_VIEW_NOT_FOUND to objectMissing and closes the operation and session', async () => {
    const server = await startWireServer({
      planStatement: (statement) => {
        if (statement.includes('missing_table')) {
          return {
            hasResultSet: true,
            sqlState: '42P01',
            errorMessage:
              '[TABLE_OR_VIEW_NOT_FOUND] The table or view `analytics`.`sales`.`missing_table` cannot be found.',
          };
        }
        return defaultPlan(statement);
      },
    });
    const ctx = contextFor(server.port, { catalog: 'analytics', schema: 'sales' });

    await expect(
      databricksConnector.describe(ctx, { kind: 'query', sql: 'SELECT * FROM missing_table' }),
    ).rejects.toMatchObject({
      messageKey: 'sources.sync.objectMissing',
    });
    expect(await server.waitForSocketsClosed()).toBe(true);
    expectEverythingClosed(server);
  });

  it('fails within the connector timeout when the server stops answering, with no open sockets', async () => {
    const serverOpenHang = await startWireServer({ hangOpenSession: true });
    const startedTest = Date.now();
    const testResult = await databricksConnector.test(
      contextFor(serverOpenHang.port, { catalog: 'analytics', schema: 'sales', timeoutMs: 250 }),
    );
    expect(Date.now() - startedTest).toBeLessThan(STOPPED_WITHIN_MS);
    expect(testResult.ok).toBe(false);
    expect(testResult.steps.at(-1)).toMatchObject({
      step: 'authenticate',
      status: 'failed',
      messageKey: 'sources.test.timeout',
    });
    expect(await serverOpenHang.waitForSocketsClosed()).toBe(true);

    const serverFetchHang = await startWireServer({
      hangAllAfterFirstStatement: true,
      planStatement: (statement) =>
        statement.includes('FROM `analytics`.`sales`.`sample_rows`')
          ? { hasResultSet: true, schema: SAMPLE_SCHEMA, hangFetch: true }
          : defaultPlan(statement),
    });
    const startedRead = Date.now();
    const readPromise = (async () => {
      for await (const _batch of databricksConnector.read(
        contextFor(serverFetchHang.port, { catalog: 'analytics', schema: 'sales', timeoutMs: 250 }),
        { kind: 'object', object: { schema: 'sales', name: 'sample_rows' } },
        { columns: ['label'], types: { label: 'text' }, keyColumns: ['id'], batchSize: 4 },
      )) {
        // Consumes batches until timeout.
      }
    })();
    await expect(readPromise).rejects.toMatchObject({
      messageKey: 'sources.sync.read',
      params: { reason: 'timeout' },
      detail: 'the source took longer than 250 ms to answer',
    });
    expect(Date.now() - startedRead).toBeLessThan(STOPPED_WITHIN_MS);
    expect(await serverFetchHang.waitForSocketsClosed()).toBe(true);
    for (const request of serverFetchHang.requests) {
      expect(request.method).toBe('POST');
      expect(request.url).toBe(HTTP_PATH);
    }
  });

  it('uses plain HTTPS without trusting extra CAs when the certificate is untrusted', async () => {
    const server = await startWireServer();
    setDefaultCACertificates(originalCas);
    try {
      const result = await databricksConnector.test(
        contextFor(server.port, { catalog: 'analytics', schema: 'sales' }),
      );
      expect(result.ok).toBe(false);
      expect(result.steps.at(-1)).toMatchObject({
        step: 'tls',
        status: 'failed',
        messageKey: 'sources.test.tls',
      });
      expect(server.requests).toEqual([]);
    } finally {
      setDefaultCACertificates([...originalCas, tlsIdentity.cert]);
    }
  });
});
