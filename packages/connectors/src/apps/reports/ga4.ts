import { GOOGLE_ANALYTICS_READ_SCOPE, type SourceReport } from '@riosoma/contracts';
import { isRecordObject, textAt, valueAt } from '../../rest/records.js';
import { readServiceAccountKey, serviceAccountAssertion } from '../../sheets/google.js';
import { ConnectorError } from '../../types.js';
import { accountSetting, preset, reportWindow } from './catalog.js';
import {
  GOOGLE_TOKEN,
  REPORT_FIELDS,
  REPORT_RESPONSE,
  errorDocument,
  googleReportToken,
  reportError,
  reportRequest,
  reportValue,
} from './transport.js';
import type { ReportApp, ReportFields, ReportMetric } from './types.js';

const app = 'ga4';
const origin = 'https://analyticsdata.googleapis.com';
const relativeDimensions = new Set(['nthDay', 'nthWeek', 'nthMonth', 'nthYear', 'nthHour', 'nthMinute']);
const catalog = {
  id: app,
  name: 'Google Analytics 4',
  report: { accountFields: true as const },
  connect: { provider: 'google-analytics', whenSetting: { name: 'auth', value: 'google' } },
  settings: [
    accountSetting(app, 'propertyId'),
    {
      key: 'auth',
      type: 'choice',
      required: false,
      values: ['service-account', 'google'],
      labelMessageId: 'sources.report.auth',
      helpMessageId: 'sources.report.ga4.authHelp',
      valueMessageIds: {
        'service-account': 'sources.report.serviceAccount',
        google: 'sources.report.googleAccount',
      },
    } as const,
    reportWindow,
  ],
  secret: {
    name: 'serviceAccountJson' as const,
    helpMessageId: 'sources.report.ga4.keyHelp',
    deniedMessageId: 'sources.report.ga4.denied',
  },
  keyUrl: 'https://console.cloud.google.com/iam-admin/serviceaccounts',
};

function fieldsFor(report: SourceReport) {
  return {
    dimensions: ['date', ...report.dimensions].map((name) => ({ name })),
    metrics: report.metrics.map((name) => ({ name })),
  };
}

function list(document: unknown, path: string): unknown[] {
  const value = valueAt(document, path);
  return Array.isArray(value) ? value : [];
}

export const ga4: ReportApp = {
  catalog,
  presets: [
    preset(app, 'channels', ['sessionDefaultChannelGroup'], ['sessions', 'totalUsers']),
    preset(app, 'pages', ['pagePath'], ['screenPageViews']),
    preset(app, 'events', ['eventName'], ['eventCount']),
    preset(app, 'conversions', ['eventName'], ['keyEvents']),
  ],
  shape(report) {
    if (report.level || report.dimensions.includes('date') || report.metrics.includes('date'))
      throw new ConnectorError(REPORT_FIELDS);
    if (report.dimensions.some((name) => relativeDimensions.has(name)))
      throw new ConnectorError('sources.report.ga4.relativeDimension');
    const keys = ['date', ...report.dimensions];
    return { keys, columns: [...keys, ...report.metrics] };
  },
  async open(client) {
    const oauth = client.settings.auth === 'google';
    let token = client.context.secrets.token;
    if (!oauth) {
      const json = client.context.secrets.serviceAccountJson ?? '';
      const key = readServiceAccountKey(json);
      if (!key) throw new ConnectorError(catalog.secret.deniedMessageId);
      token = await googleReportToken(
        client,
        [GOOGLE_ANALYTICS_READ_SCOPE, json],
        new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion: serviceAccountAssertion(
            key,
            GOOGLE_ANALYTICS_READ_SCOPE,
            `${GOOGLE_TOKEN}/token`,
            Math.floor(client.now / 1_000),
          ),
        }),
      );
    }
    if (!token) throw new ConnectorError('sources.app.connectionRequired');
    const request = reportRequest(client, {
      origin,
      token,
      rateLimitKey: String(client.settings.propertyId),
      classify: (_ctx, status, body) => reportError(catalog, status, errorDocument(body), oauth),
    });
    const property = `/v1beta/properties/${String(client.settings.propertyId)}`;
    return {
      async fields(): Promise<ReportFields> {
        const document = await request(`${property}/metadata`);
        const field = (entry: unknown) => ({
          name: textAt(entry, 'apiName') ?? '',
          label: textAt(entry, 'uiName') ?? undefined,
          description: textAt(entry, 'description') ?? undefined,
        });
        const metrics = list(document, 'metrics');
        if (!metrics.length) throw new ConnectorError(REPORT_RESPONSE);
        return {
          dimensions: list(document, 'dimensions')
            .map(field)
            .filter(({ name }) => name && name !== 'date' && !relativeDimensions.has(name)),
          metrics: metrics
            .map((entry): ReportMetric => ({
              ...field(entry),
              kind: textAt(entry, 'type') === 'TYPE_INTEGER' ? 'integer' : 'decimal',
            }))
            .filter(({ name }) => name),
        };
      },
      async validate(report) {
        const result = await request(`${property}:checkCompatibility`, JSON.stringify(fieldsFor(report)));
        if (
          ['dimensionCompatibilities', 'metricCompatibilities'].some((path) =>
            list(result, path).some((field) => textAt(field, 'compatibility') === 'INCOMPATIBLE'),
          )
        )
          throw new ConnectorError(REPORT_FIELDS);
      },
      async account() {
        const result = await request(
          `${property}:runReport`,
          JSON.stringify({
            ...fieldsFor({ name: 'timezone', dimensions: [], metrics: ['sessions'] }),
            dateRanges: [{ startDate: 'yesterday', endDate: 'yesterday' }],
            limit: '1',
          }),
        );
        return { timeZone: textAt(result, 'metadata.timeZone') ?? '' };
      },
      async *pages(report, range, previewLimit) {
        const { dimensions, metrics } = fieldsFor(report);
        const limit = previewLimit ?? 10_000;
        let offset = 0;
        let firstRowCount: number | undefined;
        for (;;) {
          const result = await request(
            `${property}:runReport`,
            JSON.stringify({
              dimensions,
              metrics,
              limit: String(limit),
              offset: String(offset),
              dateRanges: [{ startDate: range.start, endDate: range.end }],
              orderBys: dimensions.map(({ name }) => ({ dimension: { dimensionName: name } })),
              keepEmptyRows: false,
            }),
          );
          if (!isRecordObject(result) || 'error' in result) throw new ConnectorError(REPORT_RESPONSE);
          const raw = result.rows ?? [];
          if (!Array.isArray(raw)) throw new ConnectorError(REPORT_RESPONSE);
          const total = Number(valueAt(result, 'rowCount') ?? 0);
          firstRowCount ??= total;
          if (
            !Number.isSafeInteger(total) ||
            total < 0 ||
            total !== firstRowCount ||
            total < offset + raw.length ||
            (!raw.length && total > offset)
          )
            throw new ConnectorError(REPORT_RESPONSE);
          let grouped = valueAt(result, 'metadata.dataLossFromOtherRow') === true;
          const rows = raw.flatMap((row) => {
            const day = textAt(row, 'dimensionValues.0.value');
            if (day === '(other)') {
              grouped = true;
              return [];
            }
            if (!day || !/^\d{8}$/.test(day)) throw new ConnectorError(REPORT_RESPONSE);
            const date = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}`;
            const values = [
              ...dimensions
                .slice(1)
                .map(({ name }, i) => [name, reportValue(row, `dimensionValues.${i + 1}.value`)]),
              ...metrics.map(({ name }, i) => [name, textAt(row, `metricValues.${i}.value`)]),
            ] as [string, string | null][];
            if (values.some(([, value]) => value === '(other)')) grouped = true;
            return [{ ...Object.fromEntries(values), date }];
          });
          const warnings: string[] = [];
          if (grouped) warnings.push('sources.report.grouped');
          if (valueAt(result, 'metadata.subjectToThresholding') === true)
            warnings.push('sources.report.thresholded');
          if (list(result, 'metadata.samplingMetadatas').length) warnings.push('sources.report.sampled');
          yield { rows, warnings };
          offset += raw.length;
          if (previewLimit || offset >= total) break;
        }
      },
    };
  },
};
