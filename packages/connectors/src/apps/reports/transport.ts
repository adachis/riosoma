import type { AppCatalogEntry } from '@riosoma/contracts';
import {
  createRestConnector,
  type RestConnectorContext,
  type RestConnectorOptions,
} from '../../rest/connector.js';
import { cachedToken, keepToken, tokenKey } from '../../rest/http.js';
import { parseJson, textAt, valueAt } from '../../rest/records.js';
import { ConnectorError, type ConnectorContext } from '../../types.js';

export const GOOGLE_TOKEN = 'https://oauth2.googleapis.com';
export const REPORT_FIELDS = 'sources.report.fields';
export const REPORT_ACCOUNT = 'sources.report.account';
export const REPORT_RESPONSE = 'sources.report.response';
export const REPORT_CONNECTION_REFUSED = 'sources.app.connectionRefused';

export interface ReportClient {
  context: ConnectorContext;
  options: RestConnectorOptions;
  settings: Record<string, unknown>;
  signal: AbortSignal;
  now: number;
  deadlineAt: number;
  bearer?: RestConnectorContext['bearer'];
}

interface Transport {
  origin: string;
  token?: string;
  headers?: Record<string, string>;
  contentType?: string;
  classify?: RestConnectorOptions['responseError'];
  rateLimitKey?: string;
}

export function reportRequest(client: ReportClient, transport: Transport) {
  const bearer = transport.token ? client.bearer : undefined;
  const rest = createRestConnector({
    ...client.options,
    headers: transport.headers,
    responseError(ctx, status, body, hidden, canRenewToken, headers) {
      const error = transport.classify?.(ctx, status, body, hidden, canRenewToken, headers);
      return canRenewToken && error?.messageKey === REPORT_CONNECTION_REFUSED ? undefined : error;
    },
    renewToken: bearer ? client.context.onTokenRenew : undefined,
    contentType: transport.contentType,
    rateLimitKey: transport.rateLimitKey,
  });
  const context = {
    ...client.context,
    connection: {
      kind: 'rest' as const,
      baseUrl: transport.origin,
      auth: transport.token ? ({ method: 'bearer' } as const) : ({ method: 'none' } as const),
      endpoints: [],
      requestsPerSecond: 5,
    },
    secrets: { ...client.context.secrets, ...(transport.token ? { token: transport.token } : {}) },
    bearer,
    deadlineAt: client.deadlineAt,
    signal: client.signal,
  };
  return async (path: string, body?: string): Promise<unknown> => {
    const bytes = await rest.request(context, new URL(path, transport.origin), body);
    try {
      return parseJson(bytes.toString('utf8'));
    } catch {
      throw new ConnectorError(REPORT_RESPONSE);
    }
  };
}

export async function googleReportToken(
  client: ReportClient,
  cache: readonly unknown[],
  form: URLSearchParams,
) {
  const key = tokenKey(['report', ...cache]);
  const now = client.options.now ?? Date.now;
  const cached = cachedToken(key, now());
  if (cached) return cached;
  const request = reportRequest(client, {
    origin: GOOGLE_TOKEN,
    contentType: 'application/x-www-form-urlencoded',
    classify: (_ctx, status) =>
      [400, 401, 403].includes(status) ? new ConnectorError('sources.report.googleToken') : undefined,
  });
  const response = await request('/token', form.toString());
  const token = textAt(response, 'access_token');
  const seconds = Number(textAt(response, 'expires_in'));
  if (!token || !Number.isFinite(seconds) || seconds <= 0) throw new ConnectorError(REPORT_RESPONSE);
  keepToken(key, token, now() + seconds * 1_000, now());
  return token;
}

export function reportError(
  catalog: AppCatalogEntry,
  status: number,
  document: unknown,
  connected = Boolean(catalog.connect),
) {
  const state = textAt(document, 'error.status');
  if (status === 429 || state === 'RESOURCE_EXHAUSTED') return new ConnectorError('sources.rest.rateLimited');
  if (status === 401 || state === 'UNAUTHENTICATED')
    return new ConnectorError(
      connected ? REPORT_CONNECTION_REFUSED : (catalog.secret?.deniedMessageId ?? REPORT_ACCOUNT),
    );
  if (status === 403 || state === 'PERMISSION_DENIED') return new ConnectorError(REPORT_ACCOUNT);
  if (status === 400 || state === 'INVALID_ARGUMENT') return new ConnectorError(REPORT_FIELDS);
  if (status >= 400 && status < 500) return new ConnectorError(REPORT_RESPONSE);
  return undefined;
}

export function errorDocument(body: Buffer): unknown {
  try {
    return parseJson(body.toString('utf8'));
  } catch {
    return null;
  }
}

/** Keep blank dimensions and boolean attributes distinct from missing values. */
export function reportValue(document: unknown, path: string): string | null {
  const value = valueAt(document, path);
  return typeof value === 'string' || typeof value === 'boolean' ? String(value) : textAt(document, path);
}
