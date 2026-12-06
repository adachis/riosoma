import { createHash } from 'node:crypto';
import {
  AppError,
  appConnectionSchema,
  appUsesConnection,
  dayIn,
  isDateOnly,
  isTimeZone,
  type CellValue,
  type SourceColumn,
  type SourceReport,
  type SourceSelect,
  type SourceTestResult,
} from '@riosoma/contracts';
import { sourceKey } from '../../registry.js';
import type { RestConnectorContext, RestConnectorOptions } from '../../rest/connector.js';
import {
  ConnectorError,
  type Connector,
  type ConnectorContext,
  type SourceRow,
  type Validators,
} from '../../types.js';
import {
  REPORT_ACCOUNT,
  REPORT_CONNECTION_REFUSED,
  REPORT_FIELDS,
  REPORT_RESPONSE,
  type ReportClient,
} from './transport.js';
import type { MetricKind, ReportApp } from './types.js';

const DAY = 86_400_000;
const DEFAULT_WINDOW = 30;
const LOOKBACK = 3;
const DATE = 'date';
type ReportConnector = Omit<Connector, 'kind'>;
type ReportContext = ConnectorContext & Pick<RestConnectorContext, 'bearer'>;

export function shiftReportDay(day: string, days: number): string {
  return new Date(Date.parse(day) + days * DAY).toISOString().slice(0, 10);
}

export function reportRange(today: string, windowDays: number, previous?: string) {
  const end = shiftReportDay(today, -1);
  const earliest = shiftReportDay(end, 1 - windowDays);
  const start =
    previous && isDateOnly(previous) && previous <= end
      ? [earliest, shiftReportDay(previous, -LOOKBACK)].sort()[1]!
      : earliest;
  return { start, end };
}

function dateColumn(): SourceColumn {
  return {
    name: DATE,
    sourceType: 'date',
    nullable: false,
    suggested: { type: 'date', options: { includeTime: false } },
    alternatives: ['text'],
  };
}

/**
 * Whole-number metrics are numbers, and a value past the exact range stops the read instead of being
 * rounded, so a text field is offered to keep every digit.  Amounts converted from micros stay exact
 * decimal text, with a number field offered for someone who accepts the rounding.
 */
function suggestion(kind?: MetricKind): Pick<SourceColumn, 'suggested' | 'alternatives'> {
  switch (kind) {
    case 'decimal':
      return { suggested: { type: 'number', options: { precision: null } }, alternatives: ['longText'] };
    case 'integer':
      return { suggested: { type: 'number', options: { precision: 0 } }, alternatives: ['text', 'longText'] };
    case 'micros':
      return { suggested: { type: 'text', options: {} }, alternatives: ['number', 'longText'] };
    default:
      return { suggested: { type: 'text', options: {} }, alternatives: ['longText'] };
  }
}

function column(name: string, kind?: MetricKind): SourceColumn {
  if (name === DATE) return dateColumn();
  return { name, sourceType: kind ?? 'dimension', nullable: true, ...suggestion(kind) };
}

function cell(raw: CellValue | undefined, type: string): CellValue {
  if (raw === null || raw === undefined) return null;
  if (type === 'number') {
    const value = Number(raw);
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))
      throw new ConnectorError('sources.report.precision');
    return value;
  }
  return String(raw);
}

/** Report definitions are immutable as selected objects, including their source account. */
export function createReportConnector(app: ReportApp, options: RestConnectorOptions): ReportConnector {
  const catalog = [app.catalog];
  const timeout = options.deadlineMs ?? 20 * 60_000;

  function connection(ctx: ConnectorContext, allowMissingReportAccount = false) {
    const result = appConnectionSchema(catalog, { allowMissingReportAccount }).safeParse(ctx.connection);
    if (!result.success) throw new ConnectorError(result.error.issues[0]?.message ?? REPORT_FIELDS);
    return result.data;
  }

  function objects(ctx: ConnectorContext) {
    const { settings, reports } = connection(ctx);
    const accountId = String(settings.propertyId ?? settings.customerId);
    const account = settings.loginCustomerId ? [accountId, settings.loginCustomerId] : accountId;
    return [...app.presets, ...(reports ?? [])].map((report) => {
      const digest = createHash('sha256')
        .update(JSON.stringify([account, report]))
        .digest('hex')
        .slice(0, 24);
      const name = `${'id' in report ? report.id : 'custom'}-${digest}`;
      return { name, report };
    });
  }

  function reportOf(ctx: ConnectorContext, select: SourceSelect): SourceReport {
    const row =
      select.kind === 'object' && select.object.schema === null && !select.filter && !select.nativeFilter
        ? objects(ctx).find(({ name }) => name === select.object.name)
        : undefined;
    if (!row) throw new ConnectorError('sources.report.missing');
    app.shape(row.report);
    return row.report;
  }

  function reportClient(ctx: ReportContext, accounts = false): ReportClient {
    const { settings } = connection(ctx, accounts);
    const deadlineAt = Date.now() + timeout;
    const signal = AbortSignal.any([AbortSignal.timeout(timeout), ...(ctx.signal ? [ctx.signal] : [])]);
    const now = (options.now ?? Date.now)();
    const bearer = appUsesConnection(app.catalog, settings) ? (ctx.bearer ?? {}) : undefined;
    return { context: ctx, options, settings, signal, now, deadlineAt, bearer };
  }

  function refuse(client: ReportClient, error: unknown): Promise<never> {
    const { bearer, context } = client;
    if (
      bearer &&
      context.onAuthRefused &&
      error instanceof ConnectorError &&
      (error.messageKey === REPORT_CONNECTION_REFUSED || error.messageKey === 'sources.app.reconnect')
    )
      return context.onAuthRefused(bearer.renewed?.accessToken ?? context.secrets.token);
    throw error;
  }

  async function use<T>(
    ctx: ReportContext,
    action: (session: Awaited<ReturnType<ReportApp['open']>>) => Promise<T>,
    accounts = false,
  ) {
    const client = reportClient(ctx, accounts);
    try {
      return await action(await app.open(client));
    } catch (error) {
      return refuse(client, error);
    }
  }

  async function describe(ctx: ReportContext, select: SourceSelect) {
    const report = reportOf(ctx, select);
    return use(ctx, async (session) => {
      const fields = await session.fields(report.level);
      const metrics = new Map(fields.metrics.map(({ name, kind }) => [name, kind]));
      return app.shape(report).columns.map((name) => column(name, metrics.get(name)));
    });
  }

  async function* pages(ctx: ReportContext, report: SourceReport, previous?: Validators, limit?: number) {
    const client = reportClient(ctx);
    const { settings, now } = client;
    try {
      const session = await app.open(client);
      const { timeZone, currency } = await session.account();
      if (!isTimeZone(timeZone)) throw new ConnectorError(REPORT_RESPONSE);
      const today = dayIn(timeZone, new Date(now));
      const windowDays = Number(settings.windowDays || DEFAULT_WINDOW);
      const window = limit ? Math.min(windowDays, 3) : windowDays;
      const projection = JSON.stringify([timeZone, window]);
      const range = reportRange(
        today,
        window,
        previous?.projection === projection ? previous.reportRange?.end : undefined,
      );
      const { keys, currencyColumn } = app.shape(report);
      for await (const { rows, warnings } of session.pages(report, range, limit)) {
        for (const row of rows) {
          if (
            typeof row.date !== 'string' ||
            !isDateOnly(row.date) ||
            row.date < range.start ||
            row.date > range.end
          )
            throw new ConnectorError(REPORT_RESPONSE);
          for (const name of keys) if (!(name in row)) throw new ConnectorError(REPORT_RESPONSE);
          if (currencyColumn) row[currencyColumn] = currency ?? null;
        }
        yield { rows, warnings, range, projection };
      }
      yield { rows: [], range, projection };
    } catch (error) {
      await refuse(client, error);
      throw error;
    }
  }

  return {
    async test(input) {
      const ctx = { ...input, bearer: {} };
      const start = Date.now();
      try {
        await use(ctx, async (session) => {
          await session.fields(app.presets[0]!.level);
        });
        const { name } = objects(ctx)[0]!;
        const result = await this.preview(ctx, { kind: 'object', object: { schema: null, name } }, 1);
        return {
          ok: true,
          steps: [
            { step: 'authenticate', status: 'ok', ms: 0 },
            { step: 'rows', status: 'ok', ms: Date.now() - start },
            ...(result.columns[0]?.notes ?? []).map(({ messageKey }) => ({
              step: 'rows' as const,
              status: 'skipped' as const,
              ms: 0,
              messageKey,
            })),
          ],
        };
      } catch (error) {
        // A refused sign-in asks the person to reconnect; that refusal is not a report response.
        if (error instanceof AppError) throw error;
        const problem = error instanceof ConnectorError ? error : undefined;
        return {
          ok: false,
          steps: [
            {
              step: 'rows',
              status: 'failed',
              ms: Date.now() - start,
              messageKey: problem?.messageKey ?? REPORT_RESPONSE,
              // The reconnect refusal names the connecting person, and the message needs it.
              ...(problem?.params
                ? { params: problem.params as SourceTestResult['steps'][number]['params'] }
                : {}),
            },
          ],
        };
      }
    },
    async listObjects(ctx) {
      return objects(ctx).map(({ name, report }) => ({
        schema: null,
        name,
        label: report.name,
        ...('labelMessageId' in report && typeof report.labelMessageId === 'string'
          ? { labelMessageId: report.labelMessageId }
          : {}),
        type: 'endpoint',
        rowEstimate: null,
      }));
    },
    reportSetup(ctx, action) {
      return use(
        ctx,
        async (session) => {
          if (action.kind === 'accounts') {
            if (!session.accounts) throw new ConnectorError(REPORT_ACCOUNT);
            return { kind: 'accounts', accounts: await session.accounts() };
          }
          if (action.kind === 'fields') {
            const { dimensions, metrics } = await session.fields(action.level);
            return { kind: 'fields', dimensions, metrics };
          }
          const report = action.report;
          app.shape(report);
          const fields = await session.fields(report.level);
          if (
            report.dimensions.some((name) => !fields.dimensions.some((field) => field.name === name)) ||
            report.metrics.some((name) => !fields.metrics.some((field) => field.name === name))
          )
            throw new ConnectorError(REPORT_FIELDS);
          await session.validate(report);
          return { kind: 'validate' };
        },
        action.kind === 'accounts',
      );
    },
    describe,
    async keyCandidates(ctx, object) {
      return [app.shape(reportOf(ctx, { kind: 'object', object })).keys];
    },
    async preview(input: ReportContext, select, limit) {
      const ctx = { ...input, bearer: input.bearer ?? {} };
      const report = reportOf(ctx, select);
      const columns = await describe(ctx, select);
      const rows: CellValue[][] = [];
      const warnings = new Set<string>();
      for await (const page of pages(ctx, report, undefined, limit)) {
        for (const messageKey of page.warnings ?? []) warnings.add(messageKey);
        for (const row of page.rows.slice(0, limit - rows.length))
          rows.push(columns.map((col) => cell(row[col.name], col.suggested!.type)));
        if (rows.length >= limit) break;
      }
      if (warnings.size) columns[0]!.notes = [...warnings].map((messageKey) => ({ messageKey }));
      return { rows, columns, rowEstimate: null };
    },
    async *read(ctx, select, read) {
      const report = reportOf(ctx, select);
      const { keys } = app.shape(report);
      if (keys.length !== read.keyColumns.length || keys.some((key, index) => key !== read.keyColumns[index]))
        throw new ConnectorError('sources.report.keys');
      read.onIncremental?.();
      let batch: SourceRow[] = [];
      let validators: Validators | undefined;
      const warnings = new Set<string>();
      for await (const page of pages(ctx, report, read.since)) {
        validators = { reportRange: page.range, projection: page.projection };
        for (const messageKey of page.warnings ?? []) warnings.add(messageKey);
        for (const row of page.rows) {
          batch.push({
            // Encode optional dimensions too, so null, blank, and a literal placeholder stay distinct.
            key: sourceKey([row.date!, ...keys.slice(1).map((name) => JSON.stringify(row[name] ?? null))]),
            values: Object.fromEntries(
              read.columns.map((name) => [name, cell(row[name], read.types[name]!)]),
            ),
          });
          if (batch.length >= (read.batchSize ?? 5_000)) {
            yield batch;
            batch = [];
          }
        }
      }
      if (batch.length) yield batch;
      for (const messageKey of warnings) read.onWarning?.(messageKey);
      if (validators && !warnings.size) read.onValidators?.(validators);
    },
  };
}
