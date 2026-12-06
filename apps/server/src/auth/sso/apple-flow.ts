import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AppError, SsoProviderId } from '@riosoma/contracts';
import { z } from 'zod';
import type { AppContext } from '../../app.js';
import { dataStore } from '../../data/context.js';
import { refuseDemoAuthentication } from '../database.js';
import { seal, unseal } from '../../secrets.js';
import { INVITATION_COOKIE } from '../invitation-cookie.js';
import { clearCookie, readCookie } from '../mfa/cookies.js';
import { sendFirstStep } from '../mfa/pending.js';
import { mfaTables, spend } from '../mfa/store.js';
import { lockedFor, refuse, safeNext, signInClaimed, signInPath, type Outcome } from './accounts.js';
import { APPLE_CALLBACK_PATH, AppleClient, appleAuthorizationUrl, appleName } from './apple.js';
import { grantFailure, oidcFetch } from './oidc.js';
import { enabledProvider, identityScope, providerSecret, redirectUri, type ProviderRow } from './store.js';

const FLOW_CONTEXT = 'riosoma:apple-flow';
const FLOW_SECONDS = 10 * 60;
const COOKIE = '__Host-rio_apple';
// Apple's cross-site POST carries only the sealed, short-lived authorization cookie.
const COOKIE_OPTIONS = { httpOnly: true, secure: true, sameSite: 'none' as const, path: '/' };
const BODY_LIMIT = 32 * 1024;

const Challenge = z.string().regex(/^[a-zA-Z0-9_-]{43}$/);
const Flow = z.object({
  providerId: SsoProviderId,
  invitationToken: z.string().min(20).max(200).optional(),
  state: Challenge,
  nonce: Challenge,
  next: z.string().max(2048),
  expires: z.number().int(),
});
type Flow = z.infer<typeof Flow>;

export function startApple(
  ctx: AppContext,
  request: FastifyRequest,
  reply: FastifyReply,
  provider: ProviderRow,
  next: string,
) {
  const callback = redirectUri(ctx, request, provider.kind);
  if (request.customDomain || !callback.startsWith('https://'))
    return reply.redirect(signInPath('sso.unavailable', next));
  const flow: Flow = {
    providerId: provider.id,
    invitationToken: readCookie(ctx, request, INVITATION_COOKIE)?.token,
    state: randomBytes(32).toString('base64url'),
    nonce: randomBytes(32).toString('base64url'),
    next,
    expires: Date.now() + FLOW_SECONDS * 1000,
  };
  const destination = appleAuthorizationUrl(provider.client_id, callback, flow.state, flow.nonce);
  clearCookie(ctx, request, reply, INVITATION_COOKIE);
  reply.setCookie(COOKIE, seal(ctx.config.secretKey, JSON.stringify(flow), FLOW_CONTEXT), {
    ...COOKIE_OPTIONS,
    maxAge: FLOW_SECONDS,
  });
  return reply.redirect(destination.href);
}

function readFlow(ctx: AppContext, request: FastifyRequest): Flow | null {
  const sealed = request.cookies[COOKIE];
  if (!sealed) return null;
  try {
    const flow = Flow.parse(JSON.parse(unseal(ctx.config.secretKey, sealed, FLOW_CONTEXT)));
    return flow.expires > Date.now() ? flow : null;
  } catch {
    return null;
  }
}

function single(form: URLSearchParams, key: string): string | undefined {
  const values = form.getAll(key);
  return values.length === 1 ? values[0] : undefined;
}

export async function appleRoutes(app: FastifyInstance): Promise<void> {
  const ctx = app.ctx;
  const client = new AppleClient(oidcFetch());
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string', bodyLimit: BODY_LIMIT },
    (_request, body, done) => done(null, new URLSearchParams(String(body))),
  );
  app.addHook('onSend', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
  });

  // This public POST uses one-time browser state and a signed nonce instead of session CSRF.
  app.post(
    APPLE_CALLBACK_PATH,
    { config: { policy: { kind: 'public' } }, bodyLimit: BODY_LIMIT },
    async (request, reply) => {
      if (!ctx.pool || !ctx.config.database || request.customDomain)
        return reply.redirect(signInPath('sso.unavailable', '/'), 303);
      const flow = readFlow(ctx, request);
      reply.clearCookie(COOKIE, COOKIE_OPTIONS);
      const next = safeNext(flow?.next);
      const outcome = await complete(request, flow);
      if ('failure' in outcome) {
        await refuse(ctx, request, outcome.failure, flow?.providerId);
        return reply.redirect(signInPath(outcome.failure, next), 303);
      }
      sendFirstStep(ctx, request, reply, outcome);
      if ('pending' in outcome) return reply.redirect(`/sign-in?${new URLSearchParams({ next })}`, 303);
      return reply.redirect(next, 303);
    },
  );

  async function complete(request: FastifyRequest, flow: Flow | null): Promise<Outcome> {
    if (await lockedFor(ctx, request)) return { failure: 'sso.locked' };
    if (!flow || !(request.body instanceof URLSearchParams)) return { failure: 'sso.state' };
    const form = request.body;
    const state = Challenge.safeParse(single(form, 'state'));
    if (!state.success || !timingSafeEqual(Buffer.from(state.data), Buffer.from(flow.state)))
      return { failure: 'sso.state' };
    const { pool, schemas } = dataStore(ctx);
    const spendState = () =>
      flow.expires > Date.now() && spend(pool, mfaTables(schemas), `apple:${flow.state}`, flow.expires);
    if (form.has('error')) return { failure: (await spendState()) ? 'sso.denied' : 'sso.state' };
    const code = single(form, 'code');
    const idToken = single(form, 'id_token');
    if (!code || !idToken) return { failure: 'sso.token' };
    const provider = await enabledProvider(pool, schemas, flow.providerId);
    if (provider?.kind !== 'apple' || !provider.apple_team_id || !provider.apple_key_id)
      return { failure: 'sso.unavailable' };
    let claims: Awaited<ReturnType<AppleClient['checkAuthorization']>>;
    try {
      claims = await client.checkAuthorization(provider.client_id, flow.nonce, code, idToken);
      await refuseDemoAuthentication(ctx, {
        ...identityScope(provider),
        issuer: claims.iss,
        subject: claims.sub,
        email: claims.email,
        token: flow.invitationToken,
      });
      // A checked authorization spends its state before the provider sees the code.
      if (!(await spendState())) return { failure: 'sso.state' };
      const privateKey = await providerSecret(ctx.config.secretKey, provider);
      await client.verifyExchange(
        {
          teamId: provider.apple_team_id,
          servicesId: provider.client_id,
          keyId: provider.apple_key_id,
          privateKey,
        },
        redirectUri(ctx, request, provider.kind),
        code,
        claims,
      );
    } catch (error) {
      if (error instanceof AppError && error.messageKey === 'demo.readOnly') throw error;
      const failure = grantFailure(error);
      request.log.warn({ providerId: provider.id, failure }, 'Apple sign-in refused');
      return { failure };
    }
    return signInClaimed(ctx, request, provider, {
      invitationToken: flow.invitationToken,
      issuer: claims.iss,
      subject: claims.sub,
      email: claims.email,
      emailVerified: claims.email_verified === true || claims.email_verified === 'true',
      name: appleName(single(form, 'user')),
    });
  }
}
