import { z } from 'zod';
import { SourceReport } from './source-reports.js';
import { APP_CATALOG_ENTRIES } from './app-catalog.generated.js';

export type AppSecretName =
  'token' | 'apiKey' | 'password' | 'clientSecret' | 'refreshToken' | 'serviceAccountJson';

/** Public form metadata and the rules for each non-secret setting. */
export type AppSetting = {
  key: string;
  required: boolean;
  labelMessageId: string;
  helpMessageId: string;
  requiredMessageId?: string;
  invalidMessageId?: string;
} & (
  | { type: 'text'; maxLength: number; pattern?: string }
  | { type: 'choice'; values: readonly string[]; valueMessageIds?: Readonly<Record<string, string>> }
  | { type: 'account-choice' }
  | {
      type: 'address';
      domain: string;
      allowBareName?: boolean;
      subdomainRequired?: boolean;
      addressMessageIds?: Partial<Record<AppAddressProblem, string>>;
    }
);

export type AppCatalogEntry = {
  id: string;
  /** Company names retain the company's spelling and are never translated. */
  name: string;
  settings: readonly AppSetting[];
  report?: {
    levels?: readonly { value: string; labelMessageId: string; maxDimensions?: number }[];
    accountPicker?: string;
    /** Loaded fields include ones that belong to the account, such as a property's custom dimensions,
     *  so changing the account clears them and the choices made from them. */
    accountFields?: true;
  };
  /** A sign-in method the app no longer accepts.  A stored source that still uses it has to
   *  reconnect, and reconnecting drops the secrets the old method stored. */
  retiredSignIn?: {
    /** A setting only the retired method saved. */
    setting: string;
    /** A setting the current method requires.  A source that has it already moved. */
    replacedBy: string;
    /** Secrets the retired method stored. */
    secrets: readonly AppSecretName[];
    /** Shown when a source still on the retired method is tested, saved, previewed, or synced. */
    reconnectMessageId: string;
  };
} & (
  | {
      secret: AppSecret;
      additionalSecrets?: readonly AppAdditionalSecret[];
      keyUrl: string;
      /** When present, this option replaces the main credential with a connected account. */
      connect?: { provider: string; whenSetting?: { name: string; value: string } };
    }
  | {
      connect: { provider: string; whenSetting?: never };
      secret?: never;
      additionalSecrets?: readonly AppAdditionalSecret[];
      keyUrl?: never;
    }
);

type AppSecretField = { name: AppSecretName; helpMessageId: string; optional?: true };
type AppSecret = AppSecretField & { deniedMessageId: string; labelMessageId?: string };
type AppAdditionalSecret = AppSecretField & { labelMessageId: string };

/** Whether the source settings select a connected account. */
export function appUsesConnection(
  entry: AppCatalogEntry | undefined,
  settings: Readonly<Record<string, unknown>>,
): boolean {
  const connect = entry?.connect;
  if (!connect) return false;
  if (connect.whenSetting !== undefined)
    return settings[connect.whenSetting.name] === connect.whenSetting.value;
  return Boolean(!entry.secret || settings.connectionId);
}

export function appSecretFields(
  entry: AppCatalogEntry | undefined,
  settings: Readonly<Record<string, unknown>>,
) {
  return [
    ...(entry?.secret && !appUsesConnection(entry, settings) ? [entry.secret] : []),
    ...(entry?.additionalSecrets ?? []),
  ];
}

export function appDeniedMessage(entry: AppCatalogEntry): string {
  return entry.secret?.deniedMessageId ?? 'sources.app.connectionRefused';
}

const catalog: AppCatalogEntry[] = [...APP_CATALOG_ENTRIES];
export const APP_CATALOG: readonly AppCatalogEntry[] = catalog;

/** Indexed presets register their metadata before the server validates source requests. */
export function registerAppCatalog(entries: readonly AppCatalogEntry[]): void {
  for (const entry of entries) {
    const index = catalog.findIndex((app) => app.id === entry.id);
    if (index === -1) catalog.push(entry);
    else catalog[index] = entry;
  }
}

export type AppAddressProblem =
  'invalid' | 'https' | 'host' | 'credentials' | 'port' | 'path' | 'query' | 'fragment';

/** Check the original address too, since URL parsing erases default ports and normalizes paths. */
export function appAddressProblem(
  address: string,
  domain: string,
  subdomainRequired = false,
): AppAddressProblem | null {
  try {
    const url = new URL(address);
    if (
      /\s/.test(address) ||
      address.includes('\\') ||
      Array.from(address).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
    )
      return 'invalid';
    if (url.protocol !== 'https:') return 'https';
    const authority = /^[a-z]+:\/\/([^/?#]*)/i.exec(address)?.[1];
    if (!authority) return 'invalid';
    if (authority.includes('@')) return 'credentials';
    if (authority.includes(':')) return 'port';
    if (
      !(url.hostname.endsWith(`.${domain}`) || (!subdomainRequired && url.hostname === domain)) ||
      !url.hostname.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
    )
      return 'host';
    if (address.includes('?')) return 'query';
    if (address.includes('#')) return 'fragment';
    const tail = address.slice(address.indexOf(authority) + authority.length);
    if (tail !== '' && tail !== '/') return 'path';
    return null;
  } catch {
    return 'invalid';
  }
}

/** A customer's address must stay on the app's domain and carry no credentials or parameters. */
export function isAppAddress(address: string, domain: string): boolean {
  return appAddressProblem(address, domain) === null;
}

/** The connector can use the same validation with an isolated test catalog. */
export function appConnectionSchema(
  catalog: readonly AppCatalogEntry[],
  options: { allowMissingReportAccount?: boolean } = {},
) {
  return z
    .object({
      kind: z.literal('app'),
      app: z.string(),
      settings: z.record(z.string(), z.unknown()).default({}),
      reports: z.array(SourceReport).max(20).optional(),
    })
    .strict()
    .superRefine((connection, ctx) => {
      const entry = catalog.find((app) => app.id === connection.app);
      if (!entry) {
        ctx.addIssue({ code: 'custom', path: ['app'], message: 'sources.app.unknown' });
        return;
      }
      const connected = appUsesConnection(entry, connection.settings);
      const acceptsAccountSettings =
        connected || Boolean(entry.connect && entry.connect.whenSetting === undefined);
      if (connection.reports !== undefined && !entry.report)
        ctx.addIssue({ code: 'custom', path: ['reports'], message: 'sources.app.undeclaredSetting' });
      const reports = connection.reports ?? [];
      if (new Set(reports.map(({ name }) => name)).size !== reports.length)
        ctx.addIssue({ code: 'custom', path: ['reports'], message: 'sources.report.nameUsed' });
      for (const [index, report] of reports.entries()) {
        const levels = entry.report?.levels;
        const level = levels?.find(({ value }) => value === report.level);
        if (
          (levels ? !level : report.level !== undefined) ||
          report.dimensions.length > (level?.maxDimensions ?? 7)
        )
          ctx.addIssue({ code: 'custom', path: ['reports', index], message: 'sources.report.fields' });
      }
      for (const key of Object.keys(connection.settings))
        if (
          !entry.settings.some((setting) => setting.key === key) &&
          !(acceptsAccountSettings && ['connectionId', 'connectedBy'].includes(key))
        )
          ctx.addIssue({
            code: 'custom',
            path: ['settings', key],
            message: 'sources.app.undeclaredSetting',
          });
      if (acceptsAccountSettings) {
        for (const key of ['connectionId', 'connectedBy']) {
          const value = connection.settings[key];
          if (
            ((key === 'connectionId' && connected) || value !== undefined) &&
            (typeof value !== 'string' ||
              !value.trim() ||
              value.length > 255 ||
              Array.from(value).some(
                (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
              ))
          )
            ctx.addIssue({
              code: 'custom',
              path: ['settings', key],
              message: 'sources.app.connectionRequired',
            });
        }
      }
      for (const setting of entry.settings) {
        const value = connection.settings[setting.key];
        if (value === undefined || value === '') {
          if (
            setting.required &&
            !(options.allowMissingReportAccount && entry.report?.accountPicker === setting.key)
          )
            ctx.addIssue({
              code: 'custom',
              path: ['settings', setting.key],
              message: setting.requiredMessageId ?? 'sources.app.settingRequired',
            });
          continue;
        }
        if (setting.type === 'address' && typeof value === 'string') {
          // A bare name gains the app's domain, and a host pasted without its scheme gains https, so
          // `example`, `example.myshopify.com`, and `https://example.myshopify.com` all mean the same.
          const host = value.trim().replace(/\/$/, '').toLowerCase();
          const address =
            setting.allowBareName && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(value)
              ? `https://${value.toLowerCase()}.${setting.domain}`
              : /^[a-z0-9.-]+$/.test(host) && host.endsWith(`.${setting.domain}`)
                ? `https://${host}`
                : value;
          connection.settings[setting.key] = address;
          const problem =
            address.length > 2_000
              ? 'invalid'
              : appAddressProblem(address, setting.domain, setting.subdomainRequired);
          if (problem)
            ctx.addIssue({
              code: 'custom',
              path: ['settings', setting.key],
              message:
                setting.addressMessageIds?.[problem] ?? setting.invalidMessageId ?? 'sources.app.address',
            });
          continue;
        }
        const valid =
          typeof value === 'string' &&
          (setting.type === 'choice'
            ? setting.values.includes(value)
            : setting.type === 'account-choice'
              ? value.length <= 255 &&
                !Array.from(value).some(
                  (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
                )
              : setting.type === 'address'
                ? false
                : value.length <= setting.maxLength &&
                  !Array.from(value).some(
                    (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
                  ) &&
                  (!setting.pattern || new RegExp(setting.pattern).test(value)));
        if (!valid)
          ctx.addIssue({
            code: 'custom',
            path: ['settings', setting.key],
            message:
              setting.invalidMessageId ??
              (setting.type === 'address' ? 'sources.app.address' : 'sources.app.settingInvalid'),
          });
      }
    });
}

export const AppConnection = appConnectionSchema(APP_CATALOG);
export type AppConnection = z.infer<typeof AppConnection>;

export function appReconnectMessage(connection: AppConnection): string | undefined {
  const retired = APP_CATALOG.find((entry) => entry.id === connection.app)?.retiredSignIn;
  if (
    retired &&
    connection.settings?.[retired.replacedBy] === undefined &&
    typeof connection.settings?.[retired.setting] === 'string'
  )
    return retired.reconnectMessageId;
}

export function retiredAppSecrets(before: AppConnection, after: AppConnection): readonly AppSecretName[] {
  if (before.app !== after.app || !appReconnectMessage(before) || appReconnectMessage(after)) return [];
  return APP_CATALOG.find((entry) => entry.id === before.app)?.retiredSignIn?.secrets ?? [];
}
