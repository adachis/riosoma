import type { SourceReport } from '@riosoma/contracts';
import { isRecordObject, textAt, valueAt } from '../../rest/records.js';
import { ConnectorError } from '../../types.js';
import { accountSetting, preset, reportWindow } from './catalog.js';
import { shiftReportDay } from './connector.js';
import {
  REPORT_ACCOUNT,
  REPORT_FIELDS,
  REPORT_RESPONSE,
  errorDocument,
  reportError,
  reportRequest,
  reportValue,
} from './transport.js';
import type { MetricKind, ReportApp } from './types.js';

const app = 'googleAds';
const origin = 'https://googleads.googleapis.com';
const version = '/v26';
const levels = {
  campaign: ['campaign.id'],
  ad_group: ['ad_group.id'],
  search_term_view: ['ad_group.id', 'search_term_view.search_term'],
} as const;
const microsFields = new Set([
  'average_cost',
  'average_cpc',
  'average_cpe',
  'average_cpm',
  'average_cpv',
  'cost_per_all_conversions',
  'cost_per_conversion',
  'cost_per_current_model_attributed_conversion',
  'cost_per_platform_comparable_conversion',
  'cost_converted_currency_per_platform_comparable_conversion',
  'active_view_cpm',
  'benchmark_average_max_cpc',
  'trueview_average_cpv',
]);

function micros(field: string) {
  return field.endsWith('_micros') || microsFields.has(field.slice('metrics.'.length));
}

/** Expands scientific notation into plain decimal text, digit by digit, never through a float. */
function expandScientific(value: string): string | undefined {
  const parts = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(value);
  if (!parts) return undefined;
  const [, sign, whole, fraction = '', exponent] = parts;
  const shift = Number(exponent);
  const point = whole!.length + shift;
  // A wild exponent would ask for more digits than any response may carry.
  if (!Number.isSafeInteger(shift) || point > 1_000 || point < -1_000)
    throw new ConnectorError(REPORT_RESPONSE);
  const digits = `${whole}${fraction}`;
  const text =
    point <= 0
      ? `0.${'0'.repeat(-point)}${digits}`
      : point >= digits.length
        ? `${digits}${'0'.repeat(point - digits.length)}`
        : `${digits.slice(0, point)}.${digits.slice(point)}`;
  return `${sign}${text}`;
}

export function fromMicros(value: string): string {
  const parts = /^(-?)(\d+)(?:\.(\d+))?$/.exec(expandScientific(value) ?? value);
  if (!parts) throw new ConnectorError(REPORT_RESPONSE);
  const [, sign, amount, fraction = ''] = parts;
  const digits = amount!.padStart(7, '0');
  const text = `${sign}${digits.slice(0, -6)}.${digits.slice(-6)}${fraction}`.replace(/\.?0+$/, '');
  return text === '-0' ? '0' : text;
}

const catalog = {
  id: 'google-ads',
  name: 'Google Ads',
  connect: { provider: 'google-ads' },
  additionalSecrets: [
    {
      name: 'apiKey' as const,
      optional: true as const,
      labelMessageId: 'sources.report.googleAds.developerToken',
      helpMessageId: 'sources.report.googleAds.developerTokenHelp',
    },
  ],
  settings: [accountSetting(app, 'customerId'), accountSetting(app, 'loginCustomerId', false), reportWindow],
  report: {
    accountPicker: 'customerId',
    levels: Object.entries(levels).map(([value, keys]) => ({
      maxDimensions: 7 - keys.length,
      value,
      labelMessageId: `sources.report.googleAds.level.${value}`,
    })),
  },
};

function levelOf(level: string | undefined): keyof typeof levels {
  if (level && Object.hasOwn(levels, level)) return level as keyof typeof levels;
  throw new ConnectorError(REPORT_FIELDS);
}

function nativeKeys(report: SourceReport) {
  return [...levels[levelOf(report.level)], ...report.dimensions];
}

function array(document: unknown, path: string): unknown[] {
  const values = valueAt(document, path);
  return Array.isArray(values) ? values : [];
}

function resultRows(document: unknown): unknown[] {
  if (!isRecordObject(document)) throw new ConnectorError(REPORT_RESPONSE);
  if (document.error) throw reportError(catalog, 0, document) ?? new ConnectorError(REPORT_RESPONSE);
  const { results = [] } = document;
  if (!Array.isArray(results)) throw new ConnectorError(REPORT_RESPONSE);
  return results;
}

function streamRows(document: unknown) {
  if (!Array.isArray(document)) throw new ConnectorError(REPORT_RESPONSE);
  return document.flatMap(resultRows);
}

function camel(field: string) {
  return field.replace(/_([a-z])/g, (_whole, next: string) => next.toUpperCase());
}

function query(report: SourceReport, start: string, end: string, limit?: number) {
  return `SELECT segments.date, ${[...nativeKeys(report), ...report.metrics].join(', ')} FROM ${levelOf(report.level)} WHERE segments.date BETWEEN '${start}' AND '${end}'${limit ? ` LIMIT ${limit}` : ''}`;
}

export const googleAds: ReportApp = {
  catalog,
  presets: Object.entries(levels).map(([level]) =>
    preset(
      app,
      level,
      [],
      ['metrics.impressions', 'metrics.clicks', 'metrics.cost_micros', 'metrics.conversions'],
      level,
    ),
  ),
  shape(report) {
    const keys = ['date', ...nativeKeys(report)];
    if (
      keys.length > 8 ||
      new Set(keys).size !== keys.length ||
      report.dimensions.some((field) => field === 'segments.date' || field.startsWith('metrics.')) ||
      report.metrics.some((field) => !field.startsWith('metrics.'))
    )
      throw new ConnectorError(REPORT_FIELDS);
    const currencyColumn = report.metrics.some(micros) ? 'currency_code' : undefined;
    return {
      keys,
      columns: [...keys, ...report.metrics, ...(currencyColumn ? [currencyColumn] : [])],
      currencyColumn,
    };
  },
  async open(client) {
    const { settings, context } = client;
    const developer = context.secrets.apiKey;
    const token = context.secrets.token;
    if (!token) throw new ConnectorError('sources.app.connectionRequired');
    if (developer && /[^\x21-\x7e]/.test(developer))
      throw new ConnectorError('sources.report.googleAds.developerDenied');
    const manager = typeof settings.loginCustomerId === 'string' ? settings.loginCustomerId : '';
    const customer = String(settings.customerId ?? '');
    const classify = (_ctx: unknown, status: number, body: Buffer) => {
      if (status < 400) return undefined;
      const document = errorDocument(body);
      const errors = array(document, 'error.details').flatMap((detail) => array(detail, 'errors'));
      const authentication = errors.map((error) => textAt(error, 'errorCode.authenticationError'));
      const authorization = errors.map((error) => textAt(error, 'errorCode.authorizationError'));
      if (
        authentication.includes('DEVELOPER_TOKEN_INVALID') ||
        authorization.some((code) => code?.startsWith('DEVELOPER_TOKEN_'))
      )
        return new ConnectorError('sources.report.googleAds.developerDenied');
      if (authorization.some((code) => code?.startsWith('CLOUD_PROJECT_') || code === 'PROJECT_DISABLED'))
        return new ConnectorError('sources.report.googleAds.projectDenied');
      if (
        authentication.includes('CUSTOMER_NOT_FOUND') ||
        authorization.some((code) => code === 'CUSTOMER_NOT_ENABLED' || code === 'USER_PERMISSION_DENIED')
      )
        return new ConnectorError(REPORT_ACCOUNT);
      return reportError(catalog, status, document);
    };
    const requestFor = (login: string) =>
      reportRequest(client, {
        origin,
        token,
        headers: {
          ...(developer ? { 'developer-token': developer } : {}),
          ...(login ? { 'login-customer-id': login } : {}),
        },
        rateLimitKey: login || customer,
        classify,
      });
    const request = requestFor(manager);
    const search = (id: string, statement: string, login = manager) =>
      requestFor(login)(
        `${version}/customers/${id}/googleAds:searchStream`,
        JSON.stringify({ query: statement }),
      ).then(streamRows);

    async function* searchPages(statement: string) {
      let pageToken: string | undefined;
      const seen = new Set<string>();
      do {
        const response = await request(
          `${version}/customers/${customer}/googleAds:search`,
          JSON.stringify({ query: statement, pageToken }),
        );
        const rows = resultRows(response);
        const next = valueAt(response, 'nextPageToken');
        if (next !== undefined && typeof next !== 'string') throw new ConnectorError(REPORT_RESPONSE);
        if (next && seen.has(next)) throw new ConnectorError(REPORT_RESPONSE);
        if (next) seen.add(next);
        pageToken = next;
        yield rows;
      } while (pageToken);
    }

    return {
      async accounts() {
        const document = await requestFor('')(`${version}/customers:listAccessibleCustomers`);
        const direct = array(document, 'resourceNames').flatMap((name) => {
          const id = typeof name === 'string' ? /^customers\/(\d+)$/.exec(name)?.[1] : undefined;
          return id ? [id] : [];
        });
        const ids = manager ? [manager] : direct;
        const accounts = [];
        for (const id of ids) {
          try {
            const rows = manager
              ? await search(
                  id,
                  'SELECT customer_client.id, customer_client.descriptive_name FROM customer_client WHERE customer_client.manager = FALSE AND customer_client.status = ENABLED',
                )
              : await search(
                  id,
                  'SELECT customer.id, customer.descriptive_name, customer.manager FROM customer LIMIT 1',
                );
            for (const row of rows) {
              if (valueAt(row, 'customer.manager') === true) continue;
              const member = manager ? 'customerClient' : 'customer';
              const value = textAt(row, `${member}.id`);
              const label = textAt(row, `${member}.descriptiveName`);
              if (value && /^\d+$/.test(value))
                accounts.push({ value, label: label ? `${label} (${value})` : value });
            }
          } catch (error) {
            if (!(error instanceof ConnectorError) || error.messageKey !== REPORT_ACCOUNT || manager)
              throw error;
          }
        }
        return accounts;
      },
      async fields(level) {
        const resource = levelOf(level);
        const artifact = await request(`${version}/googleAdsFields/${resource}`);
        const availableMetrics = new Set(array(artifact, 'metrics'));
        const availableSegments = new Set(array(artifact, 'segments'));
        const resources = new Set([resource, ...array(artifact, 'attributeResources'), ...availableSegments]);
        if (!availableMetrics.size) throw new ConnectorError(REPORT_RESPONSE);
        const dimensions = [];
        const metrics = [];
        const seen = new Set<string>();
        let pageToken: string | undefined;
        do {
          const response = await request(
            `${version}/googleAdsFields:search`,
            JSON.stringify({
              query: `SELECT name, category, data_type WHERE selectable = TRUE AND is_repeated = FALSE AND category IN ('ATTRIBUTE', 'SEGMENT', 'METRIC')`,
              pageSize: 1000,
              pageToken,
            }),
          );
          for (const entry of array(response, 'results')) {
            const name = textAt(entry, 'name');
            const category = textAt(entry, 'category');
            const type = textAt(entry, 'dataType');
            if (!name || !type || type === 'MESSAGE') continue;
            if (category === 'METRIC' && availableMetrics.has(name)) {
              const kind: MetricKind = micros(name)
                ? 'micros'
                : type === 'INT64' || type === 'INT32'
                  ? 'integer'
                  : 'decimal';
              metrics.push({ name, kind });
            } else if (
              name !== 'segments.date' &&
              name !== 'date' &&
              !(levels[resource] as readonly string[]).includes(name) &&
              (category === 'SEGMENT'
                ? availableSegments.has(name)
                : category === 'ATTRIBUTE' && resources.has(name.split('.')[0]))
            ) {
              dimensions.push({ name });
            }
          }
          const next = textAt(response, 'nextPageToken');
          if (next && seen.has(next)) throw new ConnectorError(REPORT_RESPONSE);
          if (next) seen.add(next);
          pageToken = next ?? undefined;
        } while (pageToken);
        if (!metrics.length) throw new ConnectorError(REPORT_RESPONSE);
        return { dimensions, metrics };
      },
      async validate(report) {
        const day = shiftReportDay(new Date(client.now).toISOString().slice(0, 10), -1);
        await request(
          `${version}/customers/${customer}/googleAds:search`,
          JSON.stringify({
            query: query(report, day, day),
            validateOnly: true,
          }),
        );
      },
      async account() {
        const [row] = await search(
          customer,
          'SELECT customer.time_zone, customer.currency_code FROM customer LIMIT 1',
        );
        const currency = textAt(row, 'customer.currencyCode');
        if (!currency || !/^[A-Z]{3}$/.test(currency)) throw new ConnectorError(REPORT_RESPONSE);
        return { timeZone: textAt(row, 'customer.timeZone') ?? '', currency };
      },
      async *pages(report, range, previewLimit) {
        const dims = nativeKeys(report);
        for (let start = range.start; start <= range.end;) {
          const end = [range.end, shiftReportDay(start, 6)].sort()[0]!;
          const statement = query(report, start, end, previewLimit);
          const resultPages =
            previewLimit === undefined ? searchPages(statement) : [await search(customer, statement)];
          for await (const results of resultPages) {
            const rows = results.map((row) => {
              const values = Object.fromEntries(
                [...dims, ...report.metrics].map((field) => {
                  const value = reportValue(row, camel(field));
                  return [field, value !== null && micros(field) ? fromMicros(value) : value];
                }),
              );
              return { ...values, date: textAt(row, 'segments.date') };
            });
            yield { rows };
          }
          start = shiftReportDay(end, 1);
        }
      },
    };
  },
};
