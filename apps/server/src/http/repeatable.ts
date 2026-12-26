import type { FastifyInstance, FastifyRequest } from 'fastify';
import { IMPORT_PLATFORMS, isFileImportPlatform } from '@riosoma/contracts';
import { DEMO_READS } from '../demo/reads.js';

/** Routes that are safe to send again, besides reads, which GET routes and the public demo's list cover. */
export const SAFE_AGAIN: ReadonlySet<string> = new Set([
  // These only read or try something out, but take a body.
  'POST /api/public/views/:linkId/aggregate',
  'POST /api/public/views/:linkId/password',
  'POST /api/databases/:databaseId/column-suggestions',
  'POST /api/v1/databases/:databaseId/column-suggestions',
  'POST /api/databases/:databaseId/join-suggestions',
  'POST /api/databases/:databaseId/commands/preview',
  'POST /api/fields/:fieldId/conversion-preview',
  'POST /api/fields/:fieldId/ai/estimate',
  'POST /api/tables/:tableId/duplicates',
  'POST /api/interfaces/:interfaceId/site/preview',
  'POST /api/home/drop-preview',
  'POST /api/home/move-preview',
  'POST /api/knowledge/similar',
  'POST /api/knowledge/search',
  'POST /api/knowledge/images',
  'POST /api/automations/:automationId/simulate',
  'POST /api/automations/:automationId/runs/:runId/diagnose',
  'POST /api/rio/routines/draft',
  'POST /api/rio/routines/sites',
  'POST /api/views/:viewId/sync-out/places',
  'POST /api/views/:viewId/sync-out/preview',
  'POST /api/sources/test',
  'POST /api/sources/airtable-bases',
  'POST /api/sources/:sourceId/airtable-bases',
  'POST /api/sources/endpoint-preview',
  'POST /api/sources/:sourceId/endpoint-preview',
  'POST /api/sources/graphql-suggestions',
  'POST /api/sources/:sourceId/graphql-suggestions',
  'POST /api/sources/report-setup',
  'POST /api/sources/:sourceId/report-setup',
  'POST /api/sources/:sourceId/preview',
  'POST /api/ai/test',
  'POST /api/ai/gateways/discover',
  'POST /api/admin/sso/test',
  'POST /api/admin/sso/saml/metadata',
  'POST /api/admin/integrations/:provider/test',
  'POST /api/admin/feedback/:feedbackId/hub/preview',
  'POST /api/admin/feedback/:feedbackId/github/preview',
  'POST /api/org/units/:unitId/policy/preview',
  'POST /api/tables/:tableId/import/records',
  'POST /api/tables/:tableId/records/:recordId/signature-preview',
  'POST /api/knowledge/search-documents',
  'POST /api/imports/spreadsheet',
  'POST /api/imports/document',
  'POST /api/v1/imports/document',
  'POST /api/setup/unlock',
  'POST /api/setup/database/test',
  'POST /api/me/mfa/passkeys/options',
  'POST /api/me/mfa/proof/options',
  'POST /api/imports/airtable/bases',
  ...IMPORT_PLATFORMS.map((platform) => `POST /api/imports/${platform}/preview`),
  ...IMPORT_PLATFORMS.filter((platform) => !isFileImportPlatform(platform)).map(
    (platform) => `POST /api/imports/${platform}/bases`,
  ),
  // The app sends these again with the same command ID, and the server never does one twice.
  'POST /api/databases/:databaseId/commands',
  'POST /api/databases/:databaseId/undo',
  'POST /api/databases/:databaseId/redo',
  // Summarizing a conversation again replaces its summary and leaves one more note that says so.
  'POST /api/rio/conversations/:conversationId/compact',
  // Uploading an archive again only makes another preview, which goes away on its own.
  'POST /api/organization-archives/import',
  // Signing in again starts another session, and signing out again ends nothing more.
  'POST /api/auth/sign-in',
  'POST /api/auth/sign-out',
  'POST /api/auth/link',
  'POST /api/auth/link/redeem',
  'POST /api/auth/passkey',
  'POST /api/auth/passkey/options',
  'POST /api/auth/second-step',
  'POST /api/auth/second-step/options',
  'POST /api/auth/second-step/passkeys/options',
  'POST /api/auth/password-reset',
]);

/** Requests whose handler hasn't started.  All that came before is the sign-in and request limits. */
const waiting = new WeakSet<FastifyRequest>();

/**
 * Notes when each request's own work starts.  It has to come before the hooks that check who's
 * asking, so that a failure in one of them counts as nothing started.
 */
export function trackHandlers(app: FastifyInstance): void {
  app.addHook('onRequest', (request, _reply, done) => {
    waiting.add(request);
    done();
  });
  app.addHook('onRoute', (route) => {
    const handler = route.handler;
    route.handler = function (request, reply) {
      waiting.delete(request);
      return handler.call(this, request, reply);
    };
  });
}

/**
 * Whether a failed request can be sent again without saving anything twice: it only reads, it
 * failed before its handler started, or it's on the list above.  A route this doesn't recognize
 * counts as a change.
 */
export function repeatable(request: FastifyRequest): boolean {
  if (request.method === 'GET' || request.method === 'HEAD' || waiting.has(request)) return true;
  const { url, config } = request.routeOptions;
  const policy = config?.policy;
  if (policy?.kind === 'token' && [policy.scope].flat().every((scope) => scope.endsWith(':read')))
    return true;
  const route = `${request.method} ${url}`;
  return DEMO_READS.has(route) || SAFE_AGAIN.has(route);
}
