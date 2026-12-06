import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { newId, type SessionInfo, type SsoProvider, type UnitPolicyView } from '@riosoma/contracts';
import { ident, query, sql } from '@riosoma/db';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import type { MailMessage } from '../../mail/index.js';
import { startServer, type ServerFixture } from '../../test/fixture.js';
import { APPLE_CALLBACK_PATH, APPLE_ISSUER } from './apple.js';
import type * as Oidc from './oidc.js';
import { newProviderId, providersTable, sealSecret } from './store.js';

const transport = vi.hoisted(() => vi.fn<typeof fetch>());
vi.mock('./oidc.js', async (original) => ({
  ...(await original<typeof Oidc>()),
  oidcFetch: () => transport,
}));

const BASE = 'https://riosoma.example.test';
const REDIRECT_URI = `${BASE}${APPLE_CALLBACK_PATH}`;
const SERVICES_ID = 'test.riosoma.signin';
const TEAM_ID = 'TEAM123456';
const KEY_ID = 'TEST123456';
const CODE = 'fake-apple-authorization-code';
const COOKIE = '__Host-rio_apple';
const relay = 'relay-account@privaterelay.appleid.com';
const privateKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();
const originalKey = signingKey('original');
const rotatedKey = signingKey('rotated');
let kit: TestPostgres;
let server: ServerFixture;
let sequence = 0;
let remoteAddress: string;

function signingKey(kid: string) {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    ...keys,
    kid,
    jwk: { ...keys.publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeAll(async () => {
  kit = await startTestPostgres();
});
beforeEach(async () => {
  remoteAddress = `127.0.1.${++sequence}`;
  server = await startServer(kit, 'appleflow', { baseUrl: BASE });
  transport.mockReset();
});
afterEach(async () => {
  await server?.close();
});
afterAll(async () => {
  await kit?.stop();
});

const settings = {
  kind: 'apple',
  name: 'Apple',
  clientId: SERVICES_ID,
  clientSecret: privateKey,
  appleTeamId: TEAM_ID,
  appleKeyId: KEY_ID,
  allowedDomains: ['privaterelay.appleid.com'],
  autoCreate: true,
};

function createProvider(overrides = {}) {
  return server.app.inject({
    method: 'POST',
    url: '/api/admin/sso',
    headers: server.owner.headers,
    payload: { ...settings, ...overrides },
  });
}

async function addProvider(overrides = {}) {
  const response = await createProvider(overrides);
  expect(response.statusCode).toBe(200);
  return response.json<SsoProvider>();
}

function cookie(response: LightMyRequestResponse, name: string) {
  const header = response.headers['set-cookie'];
  return (Array.isArray(header) ? header : [header]).find((value) => value?.startsWith(`${name}=`));
}

async function begin(provider: Pick<SsoProvider, 'id'>, invitationCookie?: string) {
  const started = await server.app.inject({
    url: `/api/auth/sso/${provider.id}/start?next=/settings`,
    headers: invitationCookie ? { cookie: invitationCookie } : {},
  });
  expect(started.statusCode).toBe(302);
  const url = new URL(String(started.headers.location));
  const header = cookie(started, COOKIE);
  expect(header).toContain('Secure');
  expect(header).toContain('HttpOnly');
  expect(header).toContain('SameSite=None');
  expect(started.headers['cache-control']).toBe('no-store');
  return {
    url,
    cookie: header!.split(';')[0]!,
    nonce: url.searchParams.get('nonce')!,
    state: url.searchParams.get('state')!,
  };
}

async function callback(flow: Awaited<ReturnType<typeof begin>>, fields: Record<string, string> = {}) {
  const result = await server.app.inject({
    method: 'POST',
    url: APPLE_CALLBACK_PATH,
    remoteAddress,
    headers: {
      cookie: flow.cookie,
      origin: APPLE_ISSUER,
      'content-type': 'application/x-www-form-urlencoded',
    },
    payload: new URLSearchParams({ state: flow.state, ...fields }).toString(),
  });
  expect(result.statusCode).toBe(303);
  expect(cookie(result, COOKIE)).toContain(`${COOKIE}=;`);
  return result;
}

function token(nonce: string, overrides: Record<string, unknown> = {}, key = originalKey): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const payload = {
    iss: APPLE_ISSUER,
    aud: SERVICES_ID,
    sub: 'stable-apple-subject',
    nonce,
    exp: Math.floor(Date.now() / 1000) + 300,
    email: relay,
    email_verified: 'true',
    c_hash: createHash('sha256').update(CODE).digest().subarray(0, 16).toString('base64url'),
    ...overrides,
  };
  const body = `${encode({ alg: 'RS256', kid: key.kid })}.${encode(payload)}`;
  return `${body}.${sign('RSA-SHA256', Buffer.from(body), key.privateKey).toString('base64url')}`;
}

function appleReplies(
  nonce: string,
  overrides: Record<string, unknown> = {},
  {
    key = originalKey,
    published = [key],
    beforeExchange,
  }: {
    key?: typeof originalKey;
    published?: (typeof originalKey)[];
    beforeExchange?: () => Promise<void>;
  } = {},
) {
  let keyRequests = 0;
  transport.mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (request.url === `${APPLE_ISSUER}/auth/keys`) {
      const publishedKey = published[Math.min(keyRequests++, published.length - 1)]!;
      return Response.json({ keys: [publishedKey.jwk] });
    }
    expect(request.url).toBe(`${APPLE_ISSUER}/auth/token`);
    expect(request.method).toBe('POST');
    const body = new URLSearchParams(await request.text());
    expect(body.get('client_id')).toBe(overrides.aud ?? SERVICES_ID);
    expect(body.get('client_secret')!.split('.')).toHaveLength(3);
    expect(body.get('code')).toBe(CODE);
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('redirect_uri')).toBe(REDIRECT_URI);
    await beforeExchange?.();
    return Response.json({ id_token: token(nonce, { c_hash: undefined, ...overrides }, key) });
  });
}

async function session(result: LightMyRequestResponse) {
  expect(result.headers.location).toBe('/settings');
  const header = cookie(result, 'rio_session');
  expect(header).toBeDefined();
  const response = await server.app.inject({
    url: '/api/auth/session',
    headers: { cookie: header!.split(';')[0]! },
  });
  expect(response.statusCode).toBe(200);
  return response.json<SessionInfo>();
}

function refused(result: LightMyRequestResponse, reason: string) {
  expect(result.headers.location).toBe(`/sign-in?error=${reason}&next=%2Fsettings`);
  expect(cookie(result, 'rio_session')).toBeUndefined();
}

async function signIn(
  provider: Pick<SsoProvider, 'id' | 'clientId'>,
  email?: string,
  invitationCookie?: string,
) {
  const flow = await begin(provider, invitationCookie);
  const claims = { aud: provider.clientId, email };
  appleReplies(flow.nonce, claims);
  return session(await callback(flow, { code: CODE, id_token: token(flow.nonce, claims) }));
}

async function requireSso() {
  const policy = await server.app.inject({ url: '/api/admin/unit-policy', headers: server.owner.headers });
  const required = await server.app.inject({
    method: 'PUT',
    url: '/api/admin/unit-policy',
    headers: server.owner.headers,
    payload: { values: { requireSso: true }, overridable: policy.json<UnitPolicyView>().overridable },
  });
  expect(required.statusCode).toBe(200);
}

describe('Sign in with Apple', () => {
  it('only offers enabled providers with valid sealed settings', async () => {
    expect((await server.app.inject('/api/auth/sso')).json()).toEqual([]);
    expect((await createProvider({ appleKeyId: undefined })).statusCode).toBe(422);
    const invalid = await createProvider({ clientSecret: 'not a private key' });
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json().error.fields.clientSecret).toBe('validation.invalid_format');
    const provider = await addProvider({ enabled: false });
    expect(provider).toMatchObject({
      kind: 'apple',
      appleTeamId: TEAM_ID,
      appleKeyId: KEY_ID,
      clientId: SERVICES_ID,
      hasSecret: true,
      redirectUri: REDIRECT_URI,
      enabled: false,
    });
    expect(provider).not.toHaveProperty('clientSecret');
    const stored = await server.pool.query<{ sealed_secret: string }>(
      `SELECT sealed_secret FROM "${server.schemas.app}".sso_providers WHERE id = $1`,
      [provider.id],
    );
    expect(stored.rows[0]!.sealed_secret).not.toContain('PRIVATE KEY');
    expect((await server.app.inject('/api/auth/sso')).json()).toEqual([]);
    const enabled = await server.app.inject({
      method: 'PATCH',
      url: `/api/admin/sso/${provider.id}`,
      headers: server.owner.headers,
      payload: { enabled: true },
    });
    expect(enabled.statusCode).toBe(200);
    expect((await server.app.inject('/api/auth/sso')).json()).toEqual([
      { id: provider.id, kind: 'apple', name: 'Apple' },
    ]);
  });

  it('stores the first name with a private relay address and keeps the account by subject on return', async () => {
    const provider = await addProvider();
    const first = await begin(provider);
    expect(first.url.origin + first.url.pathname).toBe(`${APPLE_ISSUER}/auth/authorize`);
    expect(Object.fromEntries(first.url.searchParams)).toEqual({
      client_id: SERVICES_ID,
      redirect_uri: REDIRECT_URI,
      response_type: 'code id_token',
      response_mode: 'form_post',
      scope: 'name email',
      state: first.state,
      nonce: first.nonce,
    });
    appleReplies(first.nonce);
    const created = await session(
      await callback(first, {
        code: CODE,
        id_token: token(first.nonce),
        user: JSON.stringify({ email: server.owner.email, name: { firstName: 'Mae', lastName: 'Jemison' } }),
      }),
    );
    expect(created.user).toMatchObject({ name: 'Mae Jemison', email: relay });
    const later = await begin(provider);
    const changed = { email: server.owner.email, email_verified: false };
    appleReplies(later.nonce, changed);
    const returned = await session(
      await callback(later, { code: CODE, id_token: token(later.nonce, changed) }),
    );
    expect(returned.user).toEqual(created.user);
    expect(transport.mock.calls.filter(([url]) => url === `${APPLE_ISSUER}/auth/keys`)).toHaveLength(1);
  });

  it.each([false, 'false'])('refuses to link by email verified as %s', async (email_verified) => {
    const flow = await begin(await addProvider());
    const overrides = { email: server.owner.email, email_verified };
    appleReplies(flow.nonce, overrides);
    refused(await callback(flow, { code: CODE, id_token: token(flow.nonce, overrides) }), 'sso.noAccount');
  });

  it('atomically consumes a matching state even when the original cookie is replayed', async () => {
    const flow = await begin(await addProvider());
    appleReplies(flow.nonce);
    const fields = { code: CODE, id_token: token(flow.nonce) };
    const results = await Promise.all([callback(flow, fields), callback(flow, fields)]);
    expect(results.map((result) => result.headers.location).sort()).toEqual([
      '/settings',
      '/sign-in?error=sso.state&next=%2Fsettings',
    ]);
    expect(transport.mock.calls.filter(([url]) => url === `${APPLE_ISSUER}/auth/token`)).toHaveLength(1);
  });

  it.each([
    ['disabled', { enabled: false }],
    ['given a new Services ID', { clientId: 'test.riosoma.replacement' }],
    ['given a new Apple team ID', { appleTeamId: 'TEAM654321' }],
    ['given a new Apple key ID', { appleKeyId: 'TEST654321' }],
    [
      'given a new private key',
      {
        clientSecret: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({
          type: 'pkcs8',
          format: 'pem',
        }),
      },
    ],
  ])('refuses to create a link or session when the provider is %s during exchange', async (_, payload) => {
    const provider = await addProvider();
    const flow = await begin(provider);
    const started = deferred<void>();
    const resume = deferred<void>();
    const claims = { email: server.owner.email };
    appleReplies(flow.nonce, claims, {
      beforeExchange: async () => {
        started.resolve();
        await resume.promise;
      },
    });

    const completing = callback(flow, { code: CODE, id_token: token(flow.nonce, claims) });
    try {
      await Promise.race([
        started.promise,
        completing.then(() => {
          throw new Error('Exchange was not reached');
        }),
      ]);
      const updated = await server.app.inject({
        method: 'PATCH',
        url: `/api/admin/sso/${provider.id}`,
        headers: server.owner.headers,
        payload,
      });
      expect(updated.statusCode, updated.body).toBe(200);
    } finally {
      resume.resolve();
    }

    const result = await completing;
    const header = cookie(result, 'rio_session');
    const opened = await server.app.inject({
      url: '/api/auth/session',
      headers: header ? { cookie: header.split(';')[0]! } : {},
    });
    expect(opened.statusCode).toBe(401);
    refused(result, 'sso.unavailable');
    const stored = await server.app.inject({
      url: '/api/admin/sso',
      headers: server.owner.headers,
    });
    expect(stored.json()).toEqual([expect.objectContaining({ id: provider.id, identities: 0 })]);
  });

  it('links the same Apple team subject to a verified alias in a second organization', async () => {
    const first = await signIn(await addProvider(), server.owner.email);
    expect(first.user.id).toBe(server.owner.userId);

    const orgId = newId('org');
    const userId = newId('user');
    const providerId = newProviderId();
    const clientId = 'test.riosoma.second-org';
    const app = server.schemas.app;
    await query(
      server.pool,
      sql`INSERT INTO ${ident(app, 'orgs')} (id, name) VALUES (${orgId}, 'Second organization')`,
    );
    await query(
      server.pool,
      sql`INSERT INTO ${ident(app, 'users')} (id, email) VALUES (${userId}, ${relay})`,
    );
    await query(
      server.pool,
      sql`INSERT INTO ${ident(app, 'memberships')} (org_id, user_id, kind) VALUES (${orgId}, ${userId}, 'member')`,
    );
    const sealed = await sealSecret(server.config.secretKey, providerId, privateKey, orgId, server.pool);
    await query(
      server.pool,
      sql`INSERT INTO ${providersTable(server.schemas)}
        (id, org_id, kind, name, issuer, client_id, sealed_secret, apple_team_id, apple_key_id)
        VALUES (${providerId}, ${orgId}, 'apple', 'Second Apple provider', ${APPLE_ISSUER},
          ${clientId}, ${sealed}, ${TEAM_ID}, ${KEY_ID})`,
    );

    const signedIn = await signIn({ id: providerId, clientId }, relay);
    expect(signedIn).toMatchObject({ org: { id: orgId }, user: { id: userId } });
  });

  it('links identical Apple subjects from separate teams to separate accounts', async () => {
    await signIn(await addProvider(), server.owner.email);
    const otherTeam = await addProvider({ clientId: 'test.riosoma.other-team', appleTeamId: 'TEAM654321' });
    const member = await server.addMember();
    const separate = await signIn(otherTeam, member.email);
    expect(separate.user.id).toBe(member.userId);
  });

  it('recognizes a linked Apple subject across Services IDs in one team under an SSO requirement', async () => {
    const member = await server.addMember();
    const first = await addProvider();
    const sameTeam = await addProvider({ clientId: 'test.riosoma.same-team' });
    await requireSso();
    await signIn(first, member.email);
    expect((await signIn(sameTeam)).user.id).toBe(member.userId);
  });

  it('accepts an invitation for an Apple subject already linked in another team', async () => {
    await signIn(await addProvider(), server.owner.email);
    const otherTeam = await addProvider({ clientId: 'test.riosoma.other-team', appleTeamId: 'TEAM654321' });
    const sent = deferred<MailMessage>();
    server.ctx.mailer = { send: async (message) => sent.resolve(message) };
    const invited = await server.app.inject({
      method: 'POST',
      url: '/api/org/invitations',
      headers: server.owner.headers,
      payload: { emails: [relay], kind: 'member' },
    });
    expect(invited.statusCode, invited.body).toBe(200);
    const invitationToken = (await sent.promise).text.match(/#token=([\w-]+)/)![1];
    const preview = await server.app.inject(`/api/auth/invitations/${invitationToken}`);
    expect(preview.statusCode).toBe(200);
    const invitationCookie = cookie(preview, 'rio_invitation')!.split(';')[0]!;
    const signedIn = await signIn(otherTeam, relay, invitationCookie);
    expect(signedIn.user.email).toBe(relay);
    expect((await server.app.inject(`/api/auth/invitations/${invitationToken}`)).statusCode).toBe(404);
  });

  it('does not block an Apple sign-in because another team linked the same subject to the demo account', async () => {
    const demo = await server.addMember();
    await signIn(await addProvider(), demo.email);
    const otherTeam = await addProvider({ clientId: 'test.riosoma.other-team', appleTeamId: 'TEAM654321' });
    server.config.demoAccount = demo.email;
    server.config.demoMode = true;
    expect((await signIn(otherTeam, server.owner.email)).user.id).toBe(server.owner.userId);
  });

  it.each([
    ['nonce', 'different-nonce'],
    ['exp', 1],
    ['iss', 'https://issuer.example.test'],
    ['aud', 'different-services-id'],
    ['c_hash', 'different-authorization-code'],
  ])('rejects a posted token with invalid %s', async (claim, value) => {
    const flow = await begin(await addProvider());
    appleReplies(flow.nonce);
    refused(
      await callback(flow, { code: CODE, id_token: token(flow.nonce, { [claim]: value }) }),
      'sso.token',
    );
    expect(transport.mock.calls.every(([url]) => url === `${APPLE_ISSUER}/auth/keys`)).toBe(true);
  });

  it('rejects a token signed with a different key under a known key ID', async () => {
    const flow = await begin(await addProvider());
    appleReplies(flow.nonce);
    const forged = token(flow.nonce, {}, { ...rotatedKey, kid: originalKey.kid });
    refused(await callback(flow, { code: CODE, id_token: forged }), 'sso.token');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('requires the exchanged token to represent the same Apple subject', async () => {
    const flow = await begin(await addProvider());
    appleReplies(flow.nonce, { sub: 'different-apple-subject' });
    refused(await callback(flow, { code: CODE, id_token: token(flow.nonce) }), 'sso.token');
  });

  it('refreshes the JWKS when the token names a newly rotated key', async () => {
    const flow = await begin(await addProvider());
    appleReplies(flow.nonce, {}, { key: rotatedKey, published: [originalKey, rotatedKey] });
    await session(await callback(flow, { code: CODE, id_token: token(flow.nonce, {}, rotatedKey) }));
    expect(transport.mock.calls.filter(([url]) => url === `${APPLE_ISSUER}/auth/keys`)).toHaveLength(2);
  });

  it('handles a canceled sign-in after checking the state', async () => {
    const flow = await begin(await addProvider());
    const error = 'user_cancelled_authorize';
    refused(await callback(flow, { state: 'wrong', error }), 'sso.state');
    refused(await callback(flow, { error }), 'sso.denied');
    refused(await callback(flow, { error }), 'sso.state');
    expect(transport).not.toHaveBeenCalled();
  });

  it('signs a member in to an SSO-only organization', async () => {
    const provider = await addProvider();
    const member = await server.addMember();
    await requireSso();
    const password = await server.app.inject({
      method: 'POST',
      url: '/api/auth/sign-in',
      payload: { email: member.email, password: 'a long test password' },
    });
    expect(password.statusCode).toBe(403);
    const flow = await begin(provider);
    const overrides = { email: member.email, email_verified: true };
    appleReplies(flow.nonce, overrides);
    const signedIn = await session(
      await callback(flow, { code: CODE, id_token: token(flow.nonce, overrides) }),
    );
    expect(signedIn.user.id).toBe(member.userId);
  });
});
