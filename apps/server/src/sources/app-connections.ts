import {
  APP_CATALOG,
  AppError,
  appUsesConnection,
  type AppConnection,
  type SourceConnection,
} from '@riosoma/contracts';
import { ConnectorError, type ConnectorContext } from '@riosoma/connectors';
import { ident, query, sql, type Queryable } from '@riosoma/db';
import type { AppContext } from '../app.js';
import { AccessScope } from '../data/access.js';
import { dataStore } from '../data/context.js';
import type { Actor } from '../http/policy.js';
import { availableApp } from '../oauth/apps.js';
import { connectionSettingChoices, driveAccess } from '../oauth/connections.js';
import { passingFailure } from '../transient.js';

function connectedApp(connection: AppConnection) {
  const entry = APP_CATALOG.find((candidate) => candidate.id === connection.app);
  // An app that offers both signs in through the account only when a connection is chosen.
  return entry && appUsesConnection(entry, connection.settings) ? entry : undefined;
}

/** Saving binds an account to its owner, provider, and organization before any source is written. */
export async function ownAppConnection(
  ctx: AppContext,
  actor: Actor,
  connection: SourceConnection,
  db: Queryable = dataStore(ctx).pool,
): Promise<SourceConnection> {
  if (connection.kind !== 'app') return connection;
  const entry = connectedApp(connection);
  if (!entry?.connect) return connection;
  const { provider } = entry.connect;
  await availableApp(ctx, db, actor.orgId, provider);
  const { schemas } = dataStore(ctx);
  const found = await query<{ name: string }>(
    db,
    sql`
    SELECT u.name FROM ${ident(schemas.app, 'oauth_connections')} c
    JOIN ${ident(schemas.app, 'users')} u ON u.id = c.user_id
    WHERE c.id = ${connection.settings.connectionId} AND c.org_id = ${actor.orgId}
      AND c.user_id = ${actor.userId} AND c.provider = ${provider} FOR SHARE OF c`,
  );
  if (!found.rows[0]) throw new AppError('validation_failed', 'sources.app.connectionRequired');
  const choices = entry.settings.filter((setting) => setting.type === 'account-choice');
  if (choices.length) {
    const allowed = await connectionSettingChoices(
      ctx,
      db,
      actor,
      provider,
      String(connection.settings.connectionId),
    );
    for (const setting of choices)
      if (!allowed?.[setting.key]?.some((choice) => choice.value === connection.settings[setting.key]))
        throw new AppError('validation_failed', 'sources.app.settingInvalid');
  }
  return { ...connection, settings: { ...connection.settings, connectedBy: found.rows[0].name } };
}

/** Scheduled work resolves the stored account's owner, independently of the person viewing a table. */
export async function appConnectionContext(
  ctx: AppContext | undefined,
  orgId: string,
  context: ConnectorContext,
): Promise<ConnectorContext> {
  if (context.connection.kind !== 'app') return context;
  const entry = connectedApp(context.connection);
  if (!entry?.connect) return context;
  const { name, connect } = entry;
  const settings = context.connection.settings;
  const reconnect = () =>
    new ConnectorError('sources.app.reconnect', undefined, {
      name: typeof settings.connectedBy === 'string' ? settings.connectedBy : '',
    });
  /** Renewing a token is safe to repeat, so only the caller knows whether its own work is. */
  function renewalError(error: unknown): AppError | ConnectorError {
    if (error instanceof AppError) {
      if (error.messageKey === 'drives.reconnect') return reconnect();
      if (error.messageKey === 'drives.appRefused')
        return new AppError('unavailable', 'sources.app.appRefused', { params: { app: name } });
      if (error.messageKey === 'drives.providerFailed')
        return new AppError('unavailable', 'sources.app.read');
      return passingFailure(error, true) ?? error;
    }
    return passingFailure(error, true) ?? new AppError('internal', 'errors.internal', { cause: error });
  }
  if (!ctx) throw reconnect();
  const { pool, schemas } = dataStore(ctx);
  const found = await query<{ user_id: string }>(
    pool,
    sql`
    SELECT user_id FROM ${ident(schemas.app, 'oauth_connections')}
    WHERE id = ${settings.connectionId} AND org_id = ${orgId} AND provider = ${connect.provider}`,
  );
  const row = found.rows[0];
  if (!row) throw reconnect();
  let access;
  try {
    await new AccessScope(pool, schemas, {
      orgId,
      userId: row.user_id,
      sessionId: '',
      kind: 'member',
      adminRoles: [],
      csrfToken: '',
    }).requireOrganization();
    access = await driveAccess(
      ctx,
      { orgId, userId: row.user_id },
      connect.provider,
      String(settings.connectionId),
    );
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    if (error.messageKey === 'errors.unavailable' || error.code === 'internal') throw error;
    if (error.code === 'unavailable') throw renewalError(error);
    throw reconnect();
  }
  return {
    ...context,
    secrets: { ...context.secrets, token: access.accessToken },
    accountValues: access.accountValues,
    async onTokenRenew(failedToken) {
      try {
        return await access.renew(failedToken);
      } catch (error) {
        throw renewalError(error);
      }
    },
    async onAuthRefused(failedToken) {
      try {
        return await access.refused(failedToken);
      } catch (error) {
        throw renewalError(error);
      }
    },
  };
}
