import { generateKeyPairSync } from 'node:crypto';
import type {
  AuthenticatorSetup,
  SecondStepSetupDone,
  SsoProvider,
  SsoProviderUpdate,
  UnitPolicyView,
} from '@riosoma/contracts';
import { withTransaction } from '@riosoma/db';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import type { LightMyRequestResponse } from 'fastify';
import { generate } from 'otplib';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { startServer, type ServerFixture } from '../../test/fixture.js';
import { APPLE_CALLBACK_PATH, APPLE_ISSUER, AppleClient } from './apple.js';

const privateKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();
let kit: TestPostgres;
let server: ServerFixture;

beforeAll(async () => {
  kit = await startTestPostgres();
});
beforeEach(async () => {
  server = await startServer(kit, 'appleregression', { baseUrl: 'https://riosoma.example.test' });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
});
afterAll(async () => {
  await kit?.stop();
});

async function provider(clientId: string, options: { appleTeamId?: string; enabled?: boolean } = {}) {
  const response = await server.app.inject({
    method: 'POST',
    url: '/api/admin/sso',
    headers: server.owner.headers,
    payload: {
      kind: 'apple',
      name: clientId,
      clientId,
      clientSecret: privateKey,
      appleTeamId: 'TEAM123456',
      appleKeyId: 'TEST123456',
      ...options,
    },
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<SsoProvider>();
}

function cookie(response: LightMyRequestResponse, name: string) {
  return [response.headers['set-cookie']]
    .flat()
    .find((value) => value?.startsWith(`${name}=`))
    ?.split(';')[0];
}

async function signIn(apple: SsoProvider, email?: string) {
  vi.spyOn(AppleClient.prototype, 'checkAuthorization').mockImplementation(async (aud, nonce) => ({
    iss: APPLE_ISSUER,
    aud,
    nonce,
    sub: 'same-team-subject',
    exp: Math.floor(Date.now() / 1000) + 300,
    ...(email ? { email, email_verified: true } : {}),
  }));
  vi.spyOn(AppleClient.prototype, 'verifyExchange').mockResolvedValue(undefined);
  const start = await server.app.inject(`/api/auth/sso/${apple.id}/start?next=/settings`);
  expect(start.statusCode).toBe(302);
  const flow = cookie(start, '__Host-rio_apple');
  expect(flow).toBeDefined();
  const state = new URL(String(start.headers.location)).searchParams.get('state')!;
  const response = await server.app.inject({
    method: 'POST',
    url: APPLE_CALLBACK_PATH,
    headers: { cookie: flow!, origin: APPLE_ISSUER, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ state, code: 'fixture-code', id_token: 'fixture-token' }).toString(),
  });
  expect(response.statusCode, response.body).toBe(303);
  return response;
}

async function setOrganizationPolicy(values: { requireSso?: boolean }, moreOverrides: string[] = []) {
  const current = await server.app.inject({ url: '/api/admin/unit-policy', headers: server.owner.headers });
  const overridable = [...new Set([...current.json<UnitPolicyView>().overridable, ...moreOverrides])];
  const response = await server.app.inject({
    method: 'PUT',
    url: '/api/admin/unit-policy',
    headers: server.owner.headers,
    payload: { values, overridable },
  });
  expect(response.statusCode, response.body).toBe(200);
}

async function sessionStatus(session?: string) {
  return (await server.app.inject({ url: '/api/auth/session', headers: { cookie: session ?? '' } }))
    .statusCode;
}

async function changeProvider(apple: SsoProvider, payload?: SsoProviderUpdate) {
  const response = await server.app.inject({
    method: payload ? 'PATCH' : 'DELETE',
    url: `/api/admin/sso/${apple.id}`,
    headers: server.owner.headers,
    ...(payload ? { payload } : {}),
  });
  expect(response.statusCode, response.body).toBe(payload ? 200 : 204);
}

it.each([false, true])(
  'preserves a shared Apple identity after deletion (original team changed: %s)',
  async (changeTeam) => {
    const member = await server.addMember();
    const original = await provider('test.original');
    const replacement = await provider('test.replacement');
    await setOrganizationPolicy({ requireSso: true });
    expect(await sessionStatus(cookie(await signIn(original, member.email), 'rio_session'))).toBe(200);
    const replacementSession = cookie(await signIn(replacement), 'rio_session');
    expect(await sessionStatus(replacementSession)).toBe(200);

    if (changeTeam) await changeProvider(original, { appleTeamId: 'TEAM654321' });
    await changeProvider(original);
    expect.soft(await sessionStatus(replacementSession)).toBe(200);
    expect((await signIn(replacement)).headers.location).toBe('/settings');
  },
);

it('drops a shared identity when only a disabled Services ID and a different team remain', async () => {
  const member = await server.addMember();
  const original = await provider('test.original');
  const disabled = await provider('test.disabled', { enabled: false });
  const otherTeam = await provider('test.other-team', { appleTeamId: 'TEAM654321' });
  expect(await sessionStatus(cookie(await signIn(original, member.email), 'rio_session'))).toBe(200);
  await changeProvider(original);
  await changeProvider(disabled, { enabled: true });
  for (const apple of [disabled, otherTeam]) {
    expect((await signIn(apple)).headers.location).toBe('/sign-in?error=sso.noAccount&next=%2Fsettings');
  }
});

async function requireMfa(userId: string) {
  await setOrganizationPolicy({}, ['requireMfa']);
  const unit = await server.app.inject({
    method: 'POST',
    url: '/api/org/units',
    headers: server.owner.headers,
    payload: { name: 'Engineering', parentId: null },
  });
  expect(unit.statusCode, unit.body).toBe(201);
  const unitId = unit.json<{ id: string }>().id;
  const policy = await server.app.inject({
    method: 'PUT',
    url: `/api/org/units/${unitId}/policy`,
    headers: server.owner.headers,
    payload: { requireMfa: true },
  });
  expect(policy.statusCode, policy.body).toBe(200);
  const assigned = await server.app.inject({
    method: 'PUT',
    url: `/api/org/members/${userId}/unit`,
    headers: server.owner.headers,
    payload: { unitId },
  });
  expect(assigned.statusCode, assigned.body).toBeLessThan(300);
}

async function pendingCookie(apple: SsoProvider, email?: string) {
  const pending = cookie(await signIn(apple, email), 'rio_second_step');
  expect(pending).toBeDefined();
  return pending!;
}

async function startAuthenticator(apple: SsoProvider, email: string) {
  const pending = await pendingCookie(apple, email);
  const setup = await server.app.inject({
    method: 'POST',
    url: '/api/auth/second-step/authenticator',
    headers: { cookie: pending },
  });
  expect(setup.statusCode, setup.body).toBe(200);
  return { pending, secret: setup.json<AuthenticatorSetup>().secret };
}

async function confirmAuthenticator(pending: string, secret: string) {
  return server.app.inject({
    method: 'POST',
    url: '/api/auth/second-step/authenticator/confirm',
    headers: { cookie: pending },
    payload: { code: await generate({ secret }) },
  });
}

function expectExpired(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(401);
  expect(response.json().error.messageKey).toBe('mfa.pending.expired');
  expect(cookie(response, 'rio_session')).toBeUndefined();
}

it.each([
  ['disabled', { enabled: false }],
  ['deleted', undefined],
  ['moved to a different team', { appleTeamId: 'TEAM654321' }],
])('refuses pending authenticator setup after its Apple provider is %s', async (_, change) => {
  const member = await server.addMember();
  const apple = await provider('test.original');
  await requireMfa(member.userId);
  const { pending, secret } = await startAuthenticator(apple, member.email);

  await changeProvider(apple, change);
  expectExpired(await confirmAuthenticator(pending, secret));
});

it('waits for an in-flight provider disable before completing the second step', async () => {
  const member = await server.addMember();
  const apple = await provider('test.original');
  await requireMfa(member.userId);
  const { pending, secret } = await startAuthenticator(apple, member.email);
  let confirmation: ReturnType<typeof confirmAuthenticator> | undefined;
  try {
    await withTransaction(server.pool, async (writer) => {
      const { pid } = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!;
      await writer.query(`UPDATE "${server.schemas.app}".sso_providers SET enabled = false WHERE id = $1`, [
        apple.id,
      ]);
      confirmation = confirmAuthenticator(pending, secret);
      await expect
        .poll(async () => {
          const blocked = await server.pool.query(
            `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))`,
            [pid],
          );
          return blocked.rowCount;
        })
        .toBe(1);
    });
    expectExpired(await confirmation!);
  } finally {
    await confirmation?.catch(() => undefined);
  }
});

it('allows setup after a provider rename and refuses verification after its Services ID changes', async () => {
  const member = await server.addMember();
  const apple = await provider('test.original');
  await requireMfa(member.userId);
  const { pending, secret } = await startAuthenticator(apple, member.email);

  await changeProvider(apple, { name: 'Renamed' });
  const confirmed = await confirmAuthenticator(pending, secret);
  expect(confirmed.statusCode, confirmed.body).toBe(200);
  expect(await sessionStatus(cookie(confirmed, 'rio_session'))).toBe(200);
  const [code] = confirmed.json<SecondStepSetupDone>().recoveryCodes;
  const verifying = await pendingCookie(apple);
  await changeProvider(apple, { clientId: 'test.new-services-id' });

  expectExpired(
    await server.app.inject({
      method: 'POST',
      url: '/api/auth/second-step',
      headers: { cookie: verifying },
      payload: { method: 'recovery', code },
    }),
  );
});
