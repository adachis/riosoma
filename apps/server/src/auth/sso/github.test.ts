import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  newId,
  type SessionInfo,
  type SsoButton,
  type SsoProvider,
  type UnitPolicyView,
} from '@riosoma/contracts';
import { ident, query, sql } from '@riosoma/db';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import * as network from '../../automations/outbound.js';
import { fakeVault } from '../../credentials/http.test-support.js';
import { VaultProfile } from '../../credentials/settings.js';
import { startServer, type ServerFixture } from '../../test/fixture.js';
import { PATCH_SCHEMA, USER_SCHEMA } from '../scim/patch.js';
import { attemptKey } from '../attempts.js';
import { exchangeGithubCode, GITHUB_USER_URL, readGithubIdentity } from './github.js';

const BASE = 'https://riosoma.example.test';
const CALLBACK = `${BASE}/api/auth/sso/callback`;

interface GithubEmailEntry {
  email: string;
  primary: boolean;
  verified: boolean;
  visibility?: 'public' | 'private' | null;
}

interface GithubAccount {
  id: number;
  login: string;
  name: string | null;
  emails: GithubEmailEntry[];
}

interface GithubGrant {
  clientId: string;
  redirectUri: string;
  challenge: string;
  account: GithubAccount;
  emailsStatus?: number;
  emailsRateLimit?: 'primary' | 'secondary' | 'retry' | null;
}

interface TestGithub {
  clientId: string;
  clientSecret: string;
  local: string;
  account: GithubAccount;
  authorizeError: string | null;
  tokenError: string | null;
  tokenStatus: number;
  beforeTokenResponse?: () => Promise<void>;
  emailsStatus: number;
  emailsRateLimit: 'primary' | 'secondary' | 'retry' | null;
  requests: { authorize: number; token: number; user: number; emails: number };
  lastAuthorization: URLSearchParams | null;
  lastEmailsQuery: URLSearchParams | null;
  authorize(location: string): Promise<URL>;
  close(): Promise<void>;
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Local synthetic GitHub OAuth + REST API server, routed through the server's pinned HTTPS client
 * so DNS validation, redirect refusal, PKCE, state, and GitHub response shapes are all exercised.
 */
async function startTestGithub(): Promise<TestGithub> {
  const grants = new Map<string, GithubGrant>();
  const tokens = new Map<
    string,
    {
      account: GithubAccount;
      emailsStatus: number;
      emailsRateLimit: 'primary' | 'secondary' | 'retry' | null;
    }
  >();

  const github: TestGithub = {
    clientId: `gh-client-${randomBytes(4).toString('hex')}`,
    clientSecret: `gh-secret-${randomBytes(12).toString('base64url')}`,
    local: '',
    account: {
      id: 424242,
      login: 'octocat',
      name: 'The Octocat',
      emails: [{ email: 'octocat@example.test', primary: true, verified: true, visibility: 'public' }],
    },
    authorizeError: null,
    tokenError: null,
    tokenStatus: 200,
    emailsStatus: 200,
    emailsRateLimit: null,
    requests: { authorize: 0, token: 0, user: 0, emails: 0 },
    lastAuthorization: null,
    lastEmailsQuery: null,
    async authorize(location) {
      const target = new URL(location);
      expect(`${target.origin}${target.pathname}`).toBe('https://github.com/login/oauth/authorize');
      const response = await fetch(`${github.local}${target.pathname}${target.search}`, {
        redirect: 'manual',
      });
      const back = response.headers.get('location');
      if (response.status !== 302 || !back) throw new Error(`GitHub authorize failed: ${response.status}`);
      return new URL(back);
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'https://github.com');
    if (request.method === 'GET' && url.pathname === '/login/oauth/authorize') {
      github.requests.authorize += 1;
      github.lastAuthorization = url.searchParams;
      const redirect = url.searchParams.get('redirect_uri');
      const challenge = url.searchParams.get('code_challenge');
      if (!redirect || url.searchParams.get('client_id') !== github.clientId)
        return sendJson(response, 400, {});
      const back = new URL(redirect);
      const state = url.searchParams.get('state');
      if (state) back.searchParams.set('state', state);
      if (github.authorizeError) {
        back.searchParams.set('error', github.authorizeError);
      } else {
        if (!challenge || url.searchParams.get('code_challenge_method') !== 'S256')
          return sendJson(response, 400, {});
        const code = randomBytes(16).toString('base64url');
        grants.set(code, {
          clientId: github.clientId,
          redirectUri: redirect,
          challenge,
          account: {
            ...github.account,
            emails: github.account.emails.map((entry) => ({ ...entry })),
          },
          emailsStatus: github.emailsStatus,
          emailsRateLimit: github.emailsRateLimit,
        });
        back.searchParams.set('code', code);
      }
      response.writeHead(302, { location: back.href });
      response.end();
      return;
    }

    if (request.method === 'POST' && url.pathname === '/login/oauth/access_token') {
      github.requests.token += 1;
      if (github.tokenStatus >= 500) return sendJson(response, github.tokenStatus, { error: 'server_error' });
      const form = new URLSearchParams(await readBody(request));
      if (form.get('client_id') !== github.clientId || form.get('client_secret') !== github.clientSecret) {
        return sendJson(response, 200, { error: 'incorrect_client_credentials' });
      }
      if (github.tokenError) {
        return sendJson(response, github.tokenStatus, { error: github.tokenError });
      }
      const code = form.get('code') ?? '';
      const grant = grants.get(code);
      // GitHub authorization codes are single-use.
      grants.delete(code);
      const verifier = form.get('code_verifier') ?? '';
      if (
        !grant ||
        grant.redirectUri !== form.get('redirect_uri') ||
        createHash('sha256').update(verifier).digest('base64url') !== grant.challenge
      ) {
        return sendJson(response, 200, { error: 'bad_verification_code' });
      }
      const token = `gho_${randomBytes(16).toString('hex')}`;
      tokens.set(token, {
        account: grant.account,
        emailsStatus: grant.emailsStatus ?? 200,
        emailsRateLimit: grant.emailsRateLimit ?? null,
      });
      await github.beforeTokenResponse?.();
      return sendJson(response, 200, {
        access_token: token,
        token_type: 'bearer',
        scope: 'read:user,user:email',
      });
    }

    const auth = request.headers.authorization;
    const token = auth?.startsWith('Bearer ') ? auth.slice(7) : '';
    const session = tokens.get(token);
    if (!session) return sendJson(response, 401, { message: 'Bad credentials' });

    if (request.method === 'GET' && url.pathname === '/user') {
      github.requests.user += 1;
      return sendJson(response, 200, {
        id: session.account.id,
        login: session.account.login,
        name: session.account.name,
        email: session.account.emails.find((entry) => entry.primary)?.email ?? null,
      });
    }
    if (request.method === 'GET' && url.pathname === '/user/emails') {
      github.requests.emails += 1;
      github.lastEmailsQuery = url.searchParams;
      if (session.emailsRateLimit === 'primary')
        return sendJson(
          response,
          403,
          { message: 'API rate limit exceeded' },
          { 'x-ratelimit-remaining': '0' },
        );
      if (session.emailsRateLimit === 'secondary')
        return sendJson(
          response,
          403,
          { message: 'You have exceeded a secondary rate limit' },
          { 'retry-after': '60' },
        );
      if (session.emailsRateLimit === 'retry')
        return sendJson(response, 429, { message: 'Too many requests' }, { 'retry-after': '120' });
      if (session.emailsStatus >= 400) return sendJson(response, session.emailsStatus, { message: 'error' });
      // GitHub pages emails 30 at a time unless per_page asks for more.
      const perPage = Number(url.searchParams.get('per_page') ?? '30');
      return sendJson(response, 200, session.account.emails.slice(0, perPage));
    }
    return sendJson(response, 404, {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  github.local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return github;
}

function routeGithubRequests(github: TestGithub): void {
  const resolve = network.systemResolve;
  vi.spyOn(network, 'systemResolve').mockImplementation((hostname) =>
    hostname === 'github.com' || hostname === 'api.github.com'
      ? Promise.resolve([{ address: '93.184.216.34', family: 4 }])
      : resolve(hostname),
  );
  const request = https.request.bind(https);
  vi.spyOn(https, 'request').mockImplementation(((
    url: URL,
    options: https.RequestOptions,
    callback: (response: IncomingMessage) => void,
  ) => {
    if (url.hostname !== 'github.com' && url.hostname !== 'api.github.com')
      return request(url, options, callback);
    return httpRequest(
      new URL(`${url.pathname}${url.search}`, github.local),
      { ...options, lookup: undefined },
      callback,
    );
  }) as typeof https.request);
}

let kit: TestPostgres;
const cleanups: Array<() => Promise<void>> = [];

beforeAll(async () => {
  kit = await startTestPostgres();
}, 60_000);
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()?.();
});
afterAll(async () => {
  await kit?.stop();
});

async function setup(overrides: Parameters<typeof startServer>[2] = {}) {
  const github = await startTestGithub();
  cleanups.push(() => github.close());
  routeGithubRequests(github);
  const server = await startServer(kit, 'githubsso', { baseUrl: `${BASE}/`, ...overrides });
  cleanups.push(() => server.close());
  return { server, github };
}

async function addGithubProvider(
  server: ServerFixture,
  github: TestGithub,
  overrides: Record<string, unknown> = {},
): Promise<SsoProvider> {
  const response = await server.app.inject({
    method: 'POST',
    url: '/api/admin/sso',
    headers: server.owner.headers,
    payload: {
      kind: 'github',
      name: 'GitHub',
      clientId: github.clientId,
      clientSecret: github.clientSecret,
      ...overrides,
    },
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<SsoProvider>();
}

function setCookies(response: LightMyRequestResponse): string[] {
  const header = response.headers['set-cookie'];
  return Array.isArray(header) ? header : header ? [header] : [];
}

function cookieHeader(response: LightMyRequestResponse, name: string): string | undefined {
  return setCookies(response).find((cookie) => cookie.startsWith(`${name}=`));
}

async function begin(server: ServerFixture, provider: SsoProvider, next?: string) {
  const response = await server.app.inject({
    url: `/api/auth/sso/${provider.id}/start${next === undefined ? '' : `?next=${encodeURIComponent(next)}`}`,
  });
  expect(response.statusCode, response.body).toBe(302);
  const location = new URL(String(response.headers.location), BASE);
  const cookie = cookieHeader(response, 'rio_sso')?.split(';')[0] ?? '';
  return { response, location, cookie };
}

function finish(server: ServerFixture, callback: URL, cookie: string, remoteAddress = '127.0.0.1') {
  return server.app.inject({
    url: `${callback.pathname}${callback.search}`,
    headers: cookie ? { cookie } : {},
    remoteAddress,
  });
}

async function signInThrough(
  server: ServerFixture,
  github: TestGithub,
  provider: SsoProvider,
  next?: string,
) {
  const { location, cookie } = await begin(server, provider, next);
  return finish(server, await github.authorize(location.href), cookie);
}

function failureOf(response: LightMyRequestResponse): string | null {
  expect(response.statusCode).toBe(302);
  const location = new URL(String(response.headers.location), BASE);
  expect(location.pathname).toBe('/sign-in');
  expect(cookieHeader(response, 'rio_session')).toBeUndefined();
  return location.searchParams.get('error');
}

function sessionCookie(response: LightMyRequestResponse): string {
  const header = cookieHeader(response, 'rio_session');
  expect(header).toBeDefined();
  return header!.split(';')[0]!;
}

async function sessionOf(server: ServerFixture, response: LightMyRequestResponse): Promise<SessionInfo> {
  const resolved = await server.app.inject({
    url: '/api/auth/session',
    headers: { cookie: sessionCookie(response) },
  });
  expect(resolved.statusCode).toBe(200);
  return resolved.json<SessionInfo>();
}

function identities(server: ServerFixture) {
  return query<{
    issuer: string;
    subject: string;
    user_id: string;
    provider_id: string;
    email: string | null;
  }>(
    server.pool,
    sql`SELECT issuer, subject, user_id, provider_id, email FROM ${ident(server.schemas.app, 'sso_identities')}
    ORDER BY created_at`,
  );
}

describe('Sign in with GitHub', () => {
  it('is off unless configured, and lists only enabled GitHub providers', async () => {
    const { server, github } = await setup();
    expect((await server.app.inject({ url: '/api/auth/sso' })).json<SsoButton[]>()).toEqual([]);
    await addGithubProvider(server, github, { enabled: false });
    expect((await server.app.inject({ url: '/api/auth/sso' })).json<SsoButton[]>()).toEqual([]);
    const enabled = await addGithubProvider(server, github, { name: 'GitHub' });
    expect((await server.app.inject({ url: '/api/auth/sso' })).json<SsoButton[]>()).toEqual([
      { id: enabled.id, kind: 'github', name: 'GitHub' },
    ]);
  });

  it('uses state and PKCE with read:user user:email, links by verified primary email, and keys identity by GitHub user id', async () => {
    const { server, github } = await setup();
    const provider = await addGithubProvider(server, github);
    github.account = {
      id: 9001,
      login: 'owner-login',
      name: 'Owner Name',
      emails: [
        { email: 'secondary@example.test', primary: false, verified: true },
        { email: server.owner.email.toUpperCase(), primary: true, verified: true },
      ],
    };

    const { response, location, cookie } = await begin(server, provider, '/settings/people?tab=1#top');
    const params = location.searchParams;
    expect(`${location.origin}${location.pathname}`).toBe('https://github.com/login/oauth/authorize');
    expect(params.get('client_id')).toBe(github.clientId);
    expect(params.get('redirect_uri')).toBe(CALLBACK);
    expect(params.get('response_type')).toBe('code');
    expect(params.get('scope')).toBe('read:user user:email');
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(params.get('state')).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(response.headers['cache-control']).toBe('no-store');
    const flow = cookieHeader(response, 'rio_sso')!;
    for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/', 'Max-Age=600'])
      expect(flow).toContain(attribute);
    expect(flow).not.toContain(params.get('state')!);

    const callback = await github.authorize(location.href);
    expect(`${callback.origin}${callback.pathname}`).toBe(CALLBACK);
    const done = await finish(server, callback, cookie);
    expect(done.statusCode).toBe(302);
    expect(done.headers.location).toBe('/settings/people?tab=1#top');
    expect(cookieHeader(done, 'rio_sso')).toMatch(/^rio_sso=;.*Expires=Thu, 01 Jan 1970/);
    expect((await sessionOf(server, done)).user.id).toBe(server.owner.userId);
    expect((await identities(server)).rows).toEqual([
      {
        issuer: 'https://github.com',
        subject: '9001',
        user_id: server.owner.userId,
        provider_id: provider.id,
        email: server.owner.email,
      },
    ]);

    // Edge case: GitHub user changes both their login and their primary email after linking.
    github.account = {
      id: 9001,
      login: 'completely-new-login',
      name: 'Renamed Owner',
      emails: [{ email: 'new-address@elsewhere.example', primary: true, verified: true }],
    };
    const again = await signInThrough(server, github, provider);
    expect(again.headers.location).toBe('/');
    expect((await sessionOf(server, again)).user.id).toBe(server.owner.userId);

    const events = await query<{ action: string; metadata: Record<string, unknown> }>(
      server.pool,
      sql`SELECT action, metadata FROM ${ident(server.schemas.audit, 'events')}
      WHERE action LIKE 'auth.%' AND metadata ? 'providerId' ORDER BY id`,
    );
    expect(events.rows.map((event) => event.action)).toEqual([
      'auth.sso.linked',
      'auth.sign_in',
      'auth.sign_in',
    ]);
    expect(events.rows.at(-1)?.metadata).toMatchObject({ method: 'sso', providerId: provider.id });
    expect(JSON.stringify(events.rows)).not.toContain(server.owner.email);
  });

  it('refuses when there is no verified email or when primary is unverified while another is verified', async () => {
    const { server, github } = await setup();
    const provider = await addGithubProvider(server, github, {
      allowedDomains: ['example.org'],
      autoCreate: true,
      linkByEmail: true,
    });
    const member = await server.addMember();

    // No emails at all
    github.account = { id: 101, login: 'no-emails', name: 'No Emails', emails: [] };
    expect(failureOf(await signInThrough(server, github, provider))).toBe('sso.noAccount');

    // Primary email unverified, no other emails
    github.account = {
      id: 102,
      login: 'unverified-only',
      name: 'Unverified',
      emails: [{ email: member.email, primary: true, verified: false }],
    };
    expect(failureOf(await signInThrough(server, github, provider))).toBe('sso.noAccount');

    // Primary email unverified while a secondary email IS verified (matching member and allowed domain!)
    github.account = {
      id: 103,
      login: 'primary-unverified',
      name: 'Primary Unverified',
      emails: [
        { email: 'unverified@example.org', primary: true, verified: false },
        { email: member.email, primary: false, verified: true },
        { email: 'verified-secondary@example.org', primary: false, verified: true },
      ],
    };
    expect(failureOf(await signInThrough(server, github, provider))).toBe('sso.noAccount');
    expect((await identities(server)).rows).toEqual([]);
  });

  it('honors linkByEmail, allowedDomains, autoCreate, and invitations, and falls back to login when name is null', async () => {
    const { server, github } = await setup();
    const provider = await addGithubProvider(server, github, {
      allowedDomains: ['example.org'],
      autoCreate: true,
      linkByEmail: false,
    });
    const existing = await server.addMember();
    github.account = {
      id: 201,
      login: 'existing-gh',
      name: 'Existing',
      emails: [{ email: existing.email, primary: true, verified: true }],
    };
    expect(failureOf(await signInThrough(server, github, provider))).toBe('sso.noAccount');

    // Disallowed domain
    github.account = {
      id: 202,
      login: 'outside',
      name: 'Outside',
      emails: [{ email: 'person@elsewhere.example', primary: true, verified: true }],
    };
    expect(failureOf(await signInThrough(server, github, provider))).toBe('sso.noAccount');

    // Allowed domain creates a member, using login if name is null
    github.account = {
      id: 203,
      login: 'handle-only',
      name: null,
      emails: [{ email: 'Created@Example.org', primary: true, verified: true }],
    };
    const created = await signInThrough(server, github, provider);
    const session = await sessionOf(server, created);
    expect(session.user).toMatchObject({ email: 'created@example.org', name: 'handle-only' });
    expect(session.membership).toEqual({ kind: 'member', adminRoles: [] });

    // Invitation acceptance with GitHub
    const inviter = await addGithubProvider(server, github, {
      name: 'GitHub Invites',
      allowedDomains: ['example.test'],
      autoCreate: false,
      linkByEmail: false,
    });
    const databaseId = newId('database');
    await server.app.inject({
      method: 'POST',
      url: '/api/databases',
      headers: server.owner.headers,
      payload: {
        id: databaseId,
        name: 'Shared projects',
        table: {
          id: newId('table'),
          name: 'Tasks',
          fields: [{ id: newId('field'), name: 'Name', type: 'text' }],
          view: { id: newId('view'), name: 'All' },
        },
      },
    });
    const shared = await server.app.inject({
      method: 'POST',
      url: '/api/home/commands',
      headers: server.owner.headers,
      payload: {
        id: newId('command'),
        action: {
          kind: 'share.invite',
          resource: { kind: 'database', id: databaseId },
          email: 'guest@example.test',
          role: 'reader',
        },
      },
    });
    const token = new URL(shared.json().invitationLink as string).hash.slice('#token='.length);
    const preview = await server.app.inject({ url: `/api/auth/invitations/${token}` });
    expect(preview.json()).toMatchObject({ sso: { id: inviter.id, kind: 'github' } });
    const invitedCookie = cookieHeader(preview, 'rio_invitation')!.split(';')[0]!;
    const start = await server.app.inject({
      url: `/api/auth/sso/${inviter.id}/start?next=${encodeURIComponent(`/${databaseId}`)}`,
      headers: { cookie: invitedCookie },
    });
    github.account = {
      id: 204,
      login: 'invited-gh',
      name: 'Invited Guest',
      emails: [{ email: 'GUEST@EXAMPLE.TEST', primary: true, verified: true }],
    };
    const callback = await github.authorize(String(start.headers.location));
    const finished = await finish(server, callback, cookieHeader(start, 'rio_sso')!.split(';')[0]!);
    expect(finished.headers.location).toBe(`/${databaseId}`);
    const guestSession = await sessionOf(server, finished);
    expect(guestSession).toMatchObject({
      user: { email: 'guest@example.test' },
      membership: { kind: 'guest' },
    });
  });

  it('refuses canceled consent, replayed or mismatched state, and expired codes', async () => {
    const { server, github } = await setup();
    const provider = await addGithubProvider(server, github);
    github.account = {
      id: 301,
      login: 'owner',
      name: 'Owner',
      emails: [{ email: server.owner.email, primary: true, verified: true }],
    };

    // Canceled consent (error=access_denied)
    github.authorizeError = 'access_denied';
    const deniedStart = await begin(server, provider, '/settings/sso');
    const deniedCallback = await github.authorize(deniedStart.location.href);
    expect(deniedCallback.searchParams.get('error')).toBe('access_denied');
    const deniedResponse = await finish(server, deniedCallback, deniedStart.cookie);
    expect(failureOf(deniedResponse)).toBe('sso.denied');
    expect(new URL(String(deniedResponse.headers.location), BASE).searchParams.get('next')).toBe(
      '/settings/sso',
    );
    expect(github.requests.token).toBe(0);
    github.authorizeError = null;

    // Missing, mismatched, forged, missing-param, and stale state
    const first = await begin(server, provider);
    const second = await begin(server, provider);
    const callback = await github.authorize(first.location.href);
    expect(failureOf(await finish(server, callback, ''))).toBe('sso.state');
    expect(failureOf(await finish(server, callback, second.cookie))).toBe('sso.state');
    expect(failureOf(await finish(server, callback, `rio_sso=${first.cookie.slice(8, -4)}AAAA`))).toBe(
      'sso.state',
    );
    const stateless = new URL(callback);
    stateless.searchParams.delete('state');
    expect(failureOf(await finish(server, stateless, first.cookie))).toBe('sso.state');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000);
    expect(failureOf(await finish(server, callback, first.cookie))).toBe('sso.state');
    clock.mockRestore();
    expect(github.requests.token).toBe(0);

    // First callback succeeds, replayed callback fails (without cookie -> sso.state, with saved cookie -> sso.token)
    const done = await finish(server, callback, first.cookie);
    expect((await sessionOf(server, done)).user.id).toBe(server.owner.userId);
    expect(failureOf(await finish(server, callback, ''))).toBe('sso.state');
    expect(failureOf(await finish(server, callback, first.cookie))).toBe('sso.token');

    // Expired authorization code (GitHub returns bad_verification_code)
    github.tokenError = 'bad_verification_code';
    expect(failureOf(await signInThrough(server, github, provider))).toBe('sso.token');
    github.tokenError = null;

    // Incorrect client credentials
    github.tokenError = 'incorrect_client_credentials';
    expect(failureOf(await signInThrough(server, github, provider))).toBe('sso.token');
    github.tokenError = null;

    // GitHub 5xx -> sso.unavailable
    github.tokenStatus = 502;
    expect(failureOf(await signInThrough(server, github, provider))).toBe('sso.unavailable');
    github.tokenStatus = 200;

    github.emailsStatus = 503;
    expect(failureOf(await signInThrough(server, github, provider))).toBe('sso.unavailable');
    github.emailsStatus = 200;
  });

  it('asks for a full page of emails so a primary address beyond the first 30 is found', async () => {
    const { server, github } = await setup();
    const provider = await addGithubProvider(server, github);
    const emails: GithubEmailEntry[] = Array.from({ length: 40 }, (_, index) => ({
      email: `alias-${index}@example.test`,
      primary: false,
      verified: true,
    }));
    emails[35] = { email: server.owner.email, primary: true, verified: true };
    github.account = { id: 801, login: 'many-emails', name: 'Many Emails', emails };
    const done = await signInThrough(server, github, provider);
    expect(done.headers.location).toBe('/');
    expect((await sessionOf(server, done)).user.id).toBe(server.owner.userId);
    expect(github.lastEmailsQuery?.get('per_page')).toBe('100');
  });

  it('treats GitHub rate limits as unavailable, not a bad token', async () => {
    const { server, github } = await setup();
    const provider = await addGithubProvider(server, github);
    github.account = {
      id: 802,
      login: 'owner',
      name: 'Owner',
      emails: [{ email: server.owner.email, primary: true, verified: true }],
    };
    // Primary (403 + exhausted budget), secondary (403 + Retry-After), and 429 rate limits.
    for (const kind of ['primary', 'secondary', 'retry'] as const) {
      github.emailsRateLimit = kind;
      expect(failureOf(await signInThrough(server, github, provider))).toBe('sso.unavailable');
    }
    github.emailsRateLimit = null;
    // A plain 403 without rate-limit headers is still a refused profile, not an outage.
    github.emailsStatus = 403;
    expect(failureOf(await signInThrough(server, github, provider))).toBe('sso.token');
    github.emailsStatus = 200;
    expect((await signInThrough(server, github, provider)).headers.location).toBe('/');
  });

  it('refuses deactivated people and checks SCIM domain verification', async () => {
    const { server, github } = await setup();
    const provider = await addGithubProvider(server, github, {
      allowedDomains: ['scim.example.test'],
    });
    const person = await server.addMember();
    github.account = {
      id: 401,
      login: 'member',
      name: 'Member',
      emails: [{ email: person.email, primary: true, verified: true }],
    };
    await signInThrough(server, github, provider);
    await server.app.inject({
      method: 'PATCH',
      url: `/api/org/members/${person.userId}/status`,
      headers: server.owner.headers,
      payload: { deactivated: true },
    });
    expect(failureOf(await signInThrough(server, github, provider))).toBe('sso.deactivated');

    // SCIM-managed user requires verified domain for this provider before linking
    const directory = await addGithubProvider(server, github, {
      name: 'Directory',
      allowedDomains: ['scim.example.test'],
    });
    await query(
      server.pool,
      sql`INSERT INTO ${ident(server.schemas.app, 'sso_domain_verifications')}
      (org_id, provider_id, domain, challenge, verified_at)
      VALUES (${server.owner.info.org.id}, ${directory.id}, 'scim.example.test', ${randomBytes(16).toString('hex')}, clock_timestamp())`,
    );
    const tokenResponse = await server.app.inject({
      method: 'POST',
      url: '/api/admin/scim/tokens',
      headers: server.owner.headers,
      payload: { name: 'Directory' },
    });
    const scimToken = tokenResponse.json<{ token: string }>().token;
    const managedEmail = 'managed@scim.example.test';
    const created = await server.app.inject({
      method: 'POST',
      url: '/scim/v2/Users',
      headers: { authorization: `Bearer ${scimToken}`, 'content-type': 'application/scim+json' },
      payload: JSON.stringify({ schemas: [USER_SCHEMA], userName: managedEmail, active: true }),
    });
    expect(created.statusCode, created.body).toBe(201);
    const managedId = created.json<{ id: string }>().id;
    github.account = {
      id: 402,
      login: 'scim-user',
      name: 'SCIM User',
      emails: [{ email: managedEmail, primary: true, verified: true }],
    };
    expect(failureOf(await signInThrough(server, github, provider))).toBe('sso.domainUnverified');
    // Deactivated via SCIM
    await server.app.inject({
      method: 'PATCH',
      url: `/scim/v2/Users/${managedId}`,
      headers: { authorization: `Bearer ${scimToken}`, 'content-type': 'application/scim+json' },
      payload: JSON.stringify({
        schemas: [PATCH_SCHEMA],
        Operations: [{ op: 'replace', path: 'active', value: false }],
      }),
    });
    expect(failureOf(await signInThrough(server, github, provider))).toBe('sso.deactivated');
  });

  it('works with either a separate GitHub app or a reused app with two callback URLs', async () => {
    const { server, github } = await setup();
    server.config.oauthApps = {
      github: {
        clientId: github.clientId,
        clientSecret: github.clientSecret,
      },
    };
    // Data-source app is configured in Integrations with its own callback URL.
    const integrations = await server.app.inject({
      url: '/api/admin/integrations',
      headers: server.owner.headers,
    });
    expect(integrations.statusCode).toBe(200);
    const dataSourceApp = integrations
      .json<Array<{ provider: string; redirectUri: string; fromEnvironment: boolean }>>()
      .find((entry) => entry.provider === 'github')!;
    expect(dataSourceApp.fromEnvironment).toBe(true);
    expect(dataSourceApp.redirectUri).toBe(`${BASE}/api/oauth/callback/github`);

    // Reusing the same client ID and secret for sign-in uses the sign-in callback and read:user user:email.
    const reused = await addGithubProvider(server, github, {
      name: 'GitHub Reused',
      clientId: github.clientId,
      clientSecret: github.clientSecret,
    });
    expect(reused.redirectUri).toBe(CALLBACK);
    expect(reused.redirectUri).not.toBe(dataSourceApp.redirectUri);

    github.account = {
      id: 501,
      login: 'reused-owner',
      name: 'Owner',
      emails: [{ email: server.owner.email, primary: true, verified: true }],
    };
    const { location, cookie } = await begin(server, reused);
    expect(location.searchParams.get('scope')).toBe('read:user user:email');
    expect(location.searchParams.get('redirect_uri')).toBe(CALLBACK);
    const done = await finish(server, await github.authorize(location.href), cookie);
    expect((await sessionOf(server, done)).user.id).toBe(server.owner.userId);
  });

  it.each([
    ['disables', { enabled: false }],
    ['changes the client ID of', { clientId: 'replacement-client' }],
    ['rotates the secret for', { clientSecret: 'replacement-secret' }],
  ] as const)('refuses a callback after an administrator %s its GitHub provider', async (_action, update) => {
    const { server, github } = await setup();
    const member = await server.addMember();
    const provider = await addGithubProvider(server, github);
    github.account.emails = [{ email: member.email, primary: true, verified: true }];
    let started!: () => void;
    let release!: () => void;
    const exchanging = new Promise<void>((resolve) => {
      started = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    github.beforeTokenResponse = async () => {
      started();
      await blocked;
    };

    const signIn = signInThrough(server, github, provider, '/settings');
    try {
      await Promise.race([
        exchanging,
        signIn.then(() => {
          throw new Error('Sign-in completed before the token exchange');
        }),
      ]);
      const edited = await server.app.inject({
        method: 'PATCH',
        url: `/api/admin/sso/${provider.id}`,
        headers: server.owner.headers,
        payload: update,
      });
      expect(edited.statusCode, edited.body).toBe(200);
    } finally {
      release();
    }
    expect(failureOf(await signIn)).toBe('sso.unavailable');
    expect((await identities(server)).rows).toEqual([]);
  });

  it('keeps GitHub sign-in valid under requireSso after switching OAuth apps', async () => {
    const { server, github } = await setup();
    const member = await server.addMember();
    const original = await addGithubProvider(server, github);
    github.account.emails = [{ email: member.email, primary: true, verified: true }];
    expect((await sessionOf(server, await signInThrough(server, github, original))).user.id).toBe(
      member.userId,
    );

    const current = await server.app.inject({ url: '/api/admin/unit-policy', headers: server.owner.headers });
    expect(current.statusCode, current.body).toBe(200);
    const required = await server.app.inject({
      method: 'PUT',
      url: '/api/admin/unit-policy',
      headers: server.owner.headers,
      payload: { values: { requireSso: true }, overridable: current.json<UnitPolicyView>().overridable },
    });
    expect(required.statusCode, required.body).toBe(200);

    github.clientId = 'replacement-client';
    github.clientSecret = 'replacement-secret';
    const replacement = await addGithubProvider(server, github, { linkByEmail: false });
    const disabled = await server.app.inject({
      method: 'PATCH',
      url: `/api/admin/sso/${original.id}`,
      headers: server.owner.headers,
      payload: { enabled: false },
    });
    expect(disabled.statusCode, disabled.body).toBe(200);
    const signedIn = await signInThrough(server, github, replacement, '/settings');
    expect(signedIn.headers.location).toBe('/settings');
    expect((await sessionOf(server, signedIn)).user.id).toBe(member.userId);
    expect((await identities(server)).rows).toMatchObject([
      { provider_id: replacement.id, user_id: member.userId, email: member.email },
    ]);

    const removed = await server.app.inject({
      method: 'DELETE',
      url: `/api/admin/sso/${original.id}`,
      headers: server.owner.headers,
    });
    expect(removed.statusCode, removed.body).toBe(204);
    expect((await sessionOf(server, signedIn)).user.id).toBe(member.userId);
  });

  it('signs a linked member in by GitHub ID after email permission is lost', async () => {
    const { server, github } = await setup();
    const member = await server.addMember();
    const provider = await addGithubProvider(server, github);
    github.account.emails = [{ email: member.email, primary: true, verified: true }];
    expect((await sessionOf(server, await signInThrough(server, github, provider))).user.id).toBe(
      member.userId,
    );

    github.emailsStatus = 403;
    const returning = await signInThrough(server, github, provider, '/settings');
    expect(returning.headers.location).toBe('/settings');
    expect((await sessionOf(server, returning)).user.id).toBe(member.userId);

    github.account.id += 1;
    expect(failureOf(await signInThrough(server, github, provider))).toBe('sso.token');
    expect((await identities(server)).rows).toMatchObject([{ user_id: member.userId }]);
  });

  it('follows the workspace requireSso policy the same way other SSO providers do', async () => {
    const { server, github } = await setup();
    const current = (
      await server.app.inject({ url: '/api/admin/unit-policy', headers: server.owner.headers })
    ).json<UnitPolicyView>();
    await server.app.inject({
      method: 'PUT',
      url: '/api/admin/unit-policy',
      headers: server.owner.headers,
      payload: { values: {}, overridable: [...current.overridable, 'requireSso'] },
    });
    const unitResponse = await server.app.inject({
      method: 'POST',
      url: '/api/org/units',
      headers: server.owner.headers,
      payload: { name: 'Engineering', parentId: null },
    });
    expect(unitResponse.statusCode).toBe(201);
    const unitId = unitResponse.json<{ id: string }>().id;

    // Another SSO provider enables requireSso on the unit.
    const oidcId = randomBytes(8).toString('hex');
    await query(
      server.pool,
      sql`INSERT INTO ${ident(server.schemas.app, 'sso_providers')}
      (id, org_id, kind, name, issuer, client_id, sealed_secret)
      VALUES (${oidcId}, ${server.owner.info.org.id}, 'oidc', 'Okta', 'https://okta.example.test', 'c', 's')`,
    );
    const requireRes = await server.app.inject({
      method: 'PUT',
      url: `/api/org/units/${unitId}/policy`,
      headers: server.owner.headers,
      payload: { requireSso: true },
    });
    expect(requireRes.statusCode).toBe(200);

    const member = await server.addMember();
    await server.app.inject({
      method: 'PUT',
      url: `/api/org/members/${member.userId}/unit`,
      headers: server.owner.headers,
      payload: { unitId },
    });
    // Password sign-in is refused under requireSso, and a disabled GitHub provider is refused too.
    const disabledGithub = await addGithubProvider(server, github, { enabled: false });
    expect(failureOf((await begin(server, disabledGithub)).response)).toBe('sso.unavailable');

    // When GitHub is enabled as an SSO provider, it behaves like Google/Microsoft: satisfies requireSso
    // while enabled, and turning it off invalidates the session.
    await server.app.inject({
      method: 'PATCH',
      url: `/api/admin/sso/${disabledGithub.id}`,
      headers: server.owner.headers,
      payload: { enabled: true },
    });
    github.account = {
      id: 601,
      login: 'eng-member',
      name: 'Member',
      emails: [{ email: member.email, primary: true, verified: true }],
    };
    const signedIn = await signInThrough(server, github, disabledGithub);
    const cookie = sessionCookie(signedIn);
    expect((await server.app.inject({ url: '/api/auth/session', headers: { cookie } })).statusCode).toBe(200);

    await server.app.inject({
      method: 'PATCH',
      url: `/api/admin/sso/${disabledGithub.id}`,
      headers: server.owner.headers,
      payload: { enabled: false },
    });
    expect((await server.app.inject({ url: '/api/auth/session', headers: { cookie } })).statusCode).toBe(401);
    expect(failureOf((await begin(server, disabledGithub)).response)).toBe('sso.unavailable');

    // Removing the OIDC provider leaves GitHub as the sole enabled provider, which cannot be turned off while required.
    await server.app.inject({
      method: 'PATCH',
      url: `/api/admin/sso/${disabledGithub.id}`,
      headers: server.owner.headers,
      payload: { enabled: true },
    });
    await query(
      server.pool,
      sql`DELETE FROM ${ident(server.schemas.app, 'sso_providers')} WHERE id = ${oidcId}`,
    );
    const refusedOff = await server.app.inject({
      method: 'PATCH',
      url: `/api/admin/sso/${disabledGithub.id}`,
      headers: server.owner.headers,
      payload: { enabled: false },
    });
    expect(refusedOff.statusCode).toBe(409);
    expect(refusedOff.json().error.messageKey).toBe('orgUnits.policy.ssoStillRequired');
  });

  it('shares the IP rate limit and fails closed when vault credentials are unavailable', async () => {
    let unavailable = false;
    const entries = new Map<string, string>();
    const vault = await fakeVault((call) => {
      if (unavailable) return { status: 503 };
      if (call.method === 'POST') entries.set(call.path, (call.body.data as { value: string }).value);
      return { body: { data: { data: { value: entries.get(call.path) } } } };
    });
    cleanups.push(() => vault.close());
    const { server, github } = await setup({
      credentialPollMs: 0,
      credentials: {
        cacheSeconds: 0,
        profiles: [
          VaultProfile.parse({
            id: 'primary',
            kind: 'vault',
            endpoint: vault.endpoint,
            auth: { kind: 'token', token: randomBytes(24).toString('hex') },
          }),
        ],
      },
    });
    const move = await server.app.inject({
      method: 'POST',
      url: '/api/admin/credentials/commands',
      headers: server.owner.headers,
      payload: { id: randomUUID(), kind: 'move', profile: 'primary', revision: 0 },
    });
    expect(move.statusCode).toBe(200);
    const provider = await addGithubProvider(server, github);
    github.account = {
      id: 701,
      login: 'owner',
      name: 'Owner',
      emails: [{ email: server.owner.email, primary: true, verified: true }],
    };
    const pending = await begin(server, provider);
    const callback = await github.authorize(pending.location.href);
    unavailable = true;
    expect(failureOf(await finish(server, callback, pending.cookie))).toBe('sso.unavailable');
    unavailable = false;

    const key = attemptKey('ip', '198.51.100.42');
    await query(
      server.pool,
      sql`INSERT INTO ${ident(server.schemas.app, 'auth_attempts')} (key, at) SELECT ${key}, clock_timestamp() FROM generate_series(1, 100)`,
    );
    const locked = await server.app.inject({
      url: `/api/auth/sso/${provider.id}/start`,
      remoteAddress: '198.51.100.42',
    });
    expect(failureOf(locked)).toBe('sso.locked');
  });
});

describe('GitHub SSO error bodies are canceled', () => {
  function disconnectedBody(status: number): Response {
    const interrupted = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('GitHub disconnected after sending headers'));
      },
    });
    return new Response(interrupted, { status });
  }

  /** A response whose body stays open until canceled, so a leak is observable. */
  function openBody(status: number, headers: Record<string, string> = {}) {
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        canceled = true;
      },
    });
    return { response: new Response(stream, { status, headers }), wasCanceled: () => canceled };
  }

  function jsonBody(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }

  const tokenInput = {
    clientId: 'client-id',
    clientSecret: 'client-secret',
    code: 'code',
    verifier: 'verifier',
    redirectUri: 'https://riosoma.example.test/api/auth/sso/callback',
  };

  it('cancels the token response body on a 5xx instead of leaving it open', async () => {
    const token = openBody(503);
    const transport = (async () => token.response) as typeof fetch;
    const result = await exchangeGithubCode(transport, tokenInput);
    expect(result).toEqual({ failure: 'sso.unavailable', reason: 'status' });
    expect(token.wasCanceled()).toBe(true);
  });

  it('reports a token server error even if canceling its body fails', async () => {
    const transport: typeof fetch = async () => disconnectedBody(503);
    await expect(exchangeGithubCode(transport, tokenInput)).resolves.toEqual({
      failure: 'sso.unavailable',
      reason: 'status',
    });
  });

  function profileTransport(user: Response, emails: Response): typeof fetch {
    return (async (input: unknown) => (String(input) === GITHUB_USER_URL ? user : emails)) as typeof fetch;
  }

  it('reports a rate limit if the profile body disconnects while GitHub rate-limits emails', async () => {
    const emails = openBody(429);
    const transport = profileTransport(disconnectedBody(200), emails.response);
    await expect(readGithubIdentity(transport, 'fixture-token')).resolves.toEqual({
      failure: 'sso.unavailable',
      reason: 'rate_limited',
    });
    expect(emails.wasCanceled()).toBe(true);
  });

  it('cancels both profile bodies when either answers 5xx', async () => {
    const user = openBody(500);
    const emails = openBody(200);
    const result = await readGithubIdentity(profileTransport(user.response, emails.response), 'token');
    expect(result).toEqual({ failure: 'sso.unavailable', reason: 'status' });
    expect(user.wasCanceled()).toBe(true);
    expect(emails.wasCanceled()).toBe(true);
  });

  it('cancels both profile bodies on a 429 rate limit', async () => {
    const user = openBody(429);
    const emails = openBody(200);
    const result = await readGithubIdentity(profileTransport(user.response, emails.response), 'token');
    expect(result).toEqual({ failure: 'sso.unavailable', reason: 'rate_limited' });
    expect(user.wasCanceled()).toBe(true);
    expect(emails.wasCanceled()).toBe(true);
  });

  it('cancels both profile bodies on a 403 with an exhausted rate budget', async () => {
    const user = openBody(403, { 'x-ratelimit-remaining': '0' });
    const emails = openBody(200);
    const result = await readGithubIdentity(profileTransport(user.response, emails.response), 'token');
    expect(result).toEqual({ failure: 'sso.unavailable', reason: 'rate_limited' });
    expect(user.wasCanceled()).toBe(true);
    expect(emails.wasCanceled()).toBe(true);
  });

  it('cancels both profile bodies on a refusal that is not a rate limit', async () => {
    const user = openBody(401);
    const emails = openBody(200);
    const result = await readGithubIdentity(profileTransport(user.response, emails.response), 'token');
    expect(result).toEqual({ failure: 'sso.token', reason: 'profile_refused' });
    expect(user.wasCanceled()).toBe(true);
    expect(emails.wasCanceled()).toBe(true);
  });

  it('reads both bodies on success without canceling them', async () => {
    const user = jsonBody(200, { id: 7, login: 'ada', name: 'Ada' });
    const emails = jsonBody(200, [{ email: 'ada@contoso.test', primary: true, verified: true }]);
    const result = await readGithubIdentity(profileTransport(user, emails), 'token');
    expect(result).toEqual({
      identity: { id: '7', email: 'ada@contoso.test', emailVerified: true, name: 'Ada' },
    });
  });
});
