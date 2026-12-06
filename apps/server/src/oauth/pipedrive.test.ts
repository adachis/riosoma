import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionsView, newId } from '@riosoma/contracts';
import { ident, query, sql } from '@riosoma/db';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import { startServer, type ServerFixture } from '../test/fixture.js';
import type { Actor } from '../http/policy.js';
import { driveAccess } from './connections.js';
import { registerOAuthProvider } from './providers.js';
import { pipedrive } from './pipedrive.js';

let listener: Server;
let origin: string;
let kit: TestPostgres;
let server: ServerFixture;
let companyDomain = 'https://acme.pipedrive.com';
let badDomain: string | null = null;
let omitDomain = false;
let refused = false;
let basicValid = true;
let expiresIn = 60;
const clientId = 'pipedrive-client';
const secret = randomBytes(24).toString('hex');
const refresh = new Set<string>();
const issued = new Set<string>();
const grants: string[] = [];
const accountCalls: Array<{ host: string; authorization: string }> = [];
const revoked: Array<{ authorization: string; token: string; hint: string }> = [];
const realFetch = globalThis.fetch;
const base = 'https://riosoma.example.test';

beforeAll(async () => {
  listener = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', origin);
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/token') {
      let text = '';
      for await (const chunk of req) text += String(chunk);
      const input = new URLSearchParams(text);
      grants.push(input.get('grant_type') ?? '');
      const valid =
        req.headers.authorization === `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}` &&
        !input.has('client_secret') &&
        !input.has('client_id');
      basicValid &&= valid;
      if (!valid) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'invalid_client' }));
        return;
      }
      const renewal = input.get('refresh_token');
      if (
        refused ||
        input.get('code')?.startsWith('riosoma-test-') ||
        (input.get('grant_type') === 'refresh_token' && !refresh.delete(renewal ?? ''))
      ) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      }
      const access = randomBytes(24).toString('hex');
      const next = randomBytes(24).toString('hex');
      issued.add(access);
      issued.add(next);
      refresh.add(next);
      res.end(
        JSON.stringify({
          access_token: access,
          refresh_token: next,
          expires_in: expiresIn,
          scope: 'deals:read contacts:read',
          ...(omitDomain ? {} : { api_domain: badDomain ?? companyDomain }),
        }),
      );
      return;
    }
    if (url.pathname === '/oauth/revoke') {
      let text = '';
      for await (const chunk of req) text += String(chunk);
      const input = new URLSearchParams(text);
      revoked.push({
        authorization: String(req.headers.authorization ?? ''),
        token: input.get('token') ?? '',
        hint: input.get('token_type_hint') ?? '',
      });
      res.end('{}');
      return;
    }
    if (url.pathname === '/api/v1/users/me') {
      accountCalls.push({
        host: String(req.headers['x-test-host'] ?? ''),
        authorization: String(req.headers.authorization ?? ''),
      });
      if (!issued.has(String(req.headers.authorization ?? '').replace(/^Bearer /, ''))) {
        res.writeHead(401);
        res.end('{}');
        return;
      }
      res.end(
        JSON.stringify({
          success: true,
          data: {
            id: 7,
            company_id: 42,
            name: 'Example Person',
            email: 'person@example.test',
            company_name: 'Acme',
          },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  kit = await startTestPostgres();
  server = await startServer(kit, 'pipedrive_accounts', {
    baseUrl: base,
    automationsAllowPrivateHosts: true,
    oauthApps: { pipedrive: { clientId, clientSecret: secret } },
  });
  registerOAuthProvider({ ...pipedrive, tokenUrl: `${origin}/token` });
}, 90_000);
beforeEach(() => {
  companyDomain = 'https://acme.pipedrive.com';
  badDomain = null;
  omitDomain = false;
  refused = false;
  basicValid = true;
  expiresIn = 60;
  grants.length = 0;
  accountCalls.length = 0;
  revoked.length = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(String(input));
    if (url.host.endsWith('.pipedrive.com'))
      return realFetch(`${origin}${url.pathname}${url.search}`, {
        ...init,
        headers: { ...Object.fromEntries(new Headers(init?.headers)), 'x-test-host': url.host },
      });
    return realFetch(input, init);
  });
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  vi.restoreAllMocks();
  await server?.close();
  await kit?.stop();
  listener?.closeAllConnections();
  if (listener) await new Promise<void>((resolve) => listener.close(() => resolve()));
});

function actor(): Actor {
  return {
    orgId: server.owner.info.org.id,
    userId: server.owner.userId,
    sessionId: '',
    kind: 'owner',
    adminRoles: [],
    csrfToken: server.owner.info.csrfToken,
  };
}

async function connect(person = server.owner) {
  const start = await server.app.inject({
    url: '/api/oauth/start/pipedrive',
    headers: person.headers,
  });
  expect(start.statusCode).toBe(302);
  const authorize = new URL(String(start.headers.location));
  expect(authorize.origin + authorize.pathname).toBe(pipedrive.authorizeUrl);
  expect(authorize.searchParams.get('client_id')).toBe(clientId);
  expect(authorize.searchParams.get('redirect_uri')).toBe(`${base}/api/oauth/callback/pipedrive`);
  expect(authorize.searchParams.get('state')).toBeTruthy();
  // Scopes are fixed on the app at Pipedrive, never requested in the address.
  expect(authorize.searchParams.has('scope')).toBe(false);
  const callback = new URL(authorize.searchParams.get('redirect_uri')!);
  callback.searchParams.set('state', authorize.searchParams.get('state')!);
  callback.searchParams.set('code', 'pipedrive-code');
  return server.app.inject({ url: callback.pathname + callback.search, headers: person.headers });
}

async function account(person = server.owner) {
  const response = await server.app.inject({ url: '/api/connections', headers: person.headers });
  expect([...issued, secret].some((value) => response.body.includes(value))).toBe(false);
  return ConnectionsView.parse(response.json()).providers.find((entry) => entry.provider === 'pipedrive')!
    .account;
}

describe('Pipedrive connected accounts', () => {
  it('accepts valid admin credentials using HTTP Basic client authentication', async () => {
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/admin/integrations/pipedrive/test',
      headers: server.owner.headers,
      payload: {},
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, messageKey: 'drives.test.ok' });
    expect(basicValid).toBe(true);
  });

  it('connects, reads the account at the company host, and keeps the validated origin', async () => {
    const response = await connect();
    expect(new URL(String(response.headers.location), base).searchParams.get('connected')).toBe('pipedrive');
    expect([...issued, secret].some((value) => response.body.includes(value))).toBe(false);
    const connected = await account();
    expect(connected).toMatchObject({ name: 'Example Person (Acme)', email: 'person@example.test' });
    expect(accountCalls).toHaveLength(1);
    expect(accountCalls[0]!.host).toBe('acme.pipedrive.com');
    expect(issued.has(accountCalls[0]!.authorization.replace(/^Bearer /, ''))).toBe(true);
    const access = await driveAccess(server.ctx, actor(), 'pipedrive', connected!.id);
    expect(access.accountValues).toEqual({ apiDomain: 'https://acme.pipedrive.com' });
    expect(basicValid).toBe(true);
  });

  it('updates the stored company host when a refresh names another, and keeps it when omitted', async () => {
    await connect();
    const connected = await account();
    companyDomain = 'https://other-company.pipedrive.com';
    const first = await driveAccess(server.ctx, actor(), 'pipedrive', connected!.id);
    expect(first.accountValues).toEqual({ apiDomain: 'https://other-company.pipedrive.com' });
    omitDomain = true;
    const second = await driveAccess(server.ctx, actor(), 'pipedrive', connected!.id);
    expect(second.accountValues).toEqual({ apiDomain: 'https://other-company.pipedrive.com' });
  });

  it('reuses one rotating refresh for concurrent refusals of the same access token', async () => {
    expiresIn = 3_600;
    await connect();
    const connected = (await account())!;
    const [first, second] = await Promise.all([
      driveAccess(server.ctx, actor(), 'pipedrive', connected.id),
      driveAccess(server.ctx, actor(), 'pipedrive', connected.id),
    ]);
    expect(first.accessToken).toBe(second.accessToken);
    expect(grants).toEqual(['authorization_code']);

    companyDomain = 'https://renamed.pipedrive.com';
    const [renewed, reused] = await Promise.all([
      first.renew(first.accessToken),
      second.renew(second.accessToken),
    ]);
    expect(grants).toEqual(['authorization_code', 'refresh_token']);
    expect(renewed.accessToken).not.toBe(first.accessToken);
    expect(renewed.accountValues).toEqual({ apiDomain: companyDomain });
    expect(reused).toEqual(renewed);
    const stored = await driveAccess(server.ctx, actor(), 'pipedrive', connected.id);
    expect(stored.accessToken).toBe(renewed.accessToken);
    expect(stored.accountValues).toEqual(renewed.accountValues);
    expect((await account())!.needsReconnect).toBe(false);
  });

  it.each([
    'http://acme.pipedrive.com',
    'https://pipedrive.com.evil.example',
    'https://evilpipedrive.com',
    'https://pipedrive.com',
    'https://acme.pipedrive.com:443',
    'https://acme.pipedrive.com/path',
    'https://acme.pipedrive.com?q=x',
    'https://acme.pipedrive.com#fragment',
    'https://user:pass@acme.pipedrive.com',
    'not an address',
  ])('refuses the untrusted company address %s', async (domain) => {
    await query(
      server.pool,
      sql`DELETE FROM ${ident(server.schemas.app, 'oauth_connections')} WHERE provider = 'pipedrive'`,
    );
    badDomain = domain;
    const response = await connect();
    expect(new URL(String(response.headers.location), base).searchParams.get('connectError')).toBe(
      'drives.connect.domain',
    );
    expect(await account()).toBeNull();
  });

  it('marks a refused grant for reconnection and keeps credentials out of responses', async () => {
    await connect();
    const connected = await account();
    refused = true;
    await expect(driveAccess(server.ctx, actor(), 'pipedrive', connected!.id)).rejects.toMatchObject({
      messageKey: 'drives.reconnect',
    });
    expect((await account())!.needsReconnect).toBe(true);
  });

  it('asks Pipedrive to forget the refresh token on disconnect', async () => {
    await connect();
    const response = await server.app.inject({
      method: 'DELETE',
      url: '/api/connections/pipedrive?confirm=true',
      headers: server.owner.headers,
    });
    expect(response.statusCode).toBe(204);
    expect(revoked).toHaveLength(1);
    expect(revoked[0]!.authorization).toBe(
      `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}`,
    );
    expect(revoked[0]!.hint).toBe('refresh_token');
    expect(issued.has(revoked[0]!.token)).toBe(true);
    expect(await account()).toBeNull();
  });

  it('refuses another person’s connection and one from another organization', async () => {
    const member = await server.addMember();
    await connect(member);
    const theirs = (await account(member))!.id!;
    await connect();
    const own = (await account())!.id!;
    await expect(driveAccess(server.ctx, actor(), 'pipedrive', theirs)).rejects.toMatchObject({
      messageKey: 'drives.notConnected',
    });
    const memberActor: Actor = {
      orgId: member.info.org.id,
      userId: member.userId,
      sessionId: '',
      kind: 'member',
      adminRoles: [],
      csrfToken: member.info.csrfToken,
    };
    await expect(driveAccess(server.ctx, memberActor, 'pipedrive', own)).rejects.toMatchObject({
      messageKey: 'drives.notConnected',
    });
    const orgId = newId('org');
    await query(
      server.pool,
      sql`INSERT INTO ${ident(server.schemas.app, 'orgs')} (id, name) VALUES (${orgId}, 'Other organization')`,
    );
    await query(
      server.pool,
      sql`UPDATE ${ident(server.schemas.app, 'oauth_connections')} SET org_id = ${orgId} WHERE id = ${own}`,
    );
    try {
      await expect(driveAccess(server.ctx, actor(), 'pipedrive', own)).rejects.toMatchObject({
        messageKey: 'drives.notConnected',
      });
    } finally {
      await query(
        server.pool,
        sql`DELETE FROM ${ident(server.schemas.app, 'oauth_connections')} WHERE id = ${own}`,
      );
    }
  });
});
