import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { APPLE_ISSUER, AppleClient } from './apple.js';

const servicesId = 'test.riosoma.signin';
const nonce = 'fixture-nonce';
const code = 'fixture-code';

afterEach(() => vi.useRealTimers());

function fixture(kid: string) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'RS256', kid });
  const payload = encode({
    iss: APPLE_ISSUER,
    aud: servicesId,
    sub: 'fixture-subject',
    nonce,
    exp: Math.floor(Date.now() / 1000) + 2 * 60 * 60,
    c_hash: createHash('sha256').update(code).digest().subarray(0, 16).toString('base64url'),
  });
  const body = `${header}.${payload}`;
  return {
    token: `${body}.${sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url')}`,
    jwk: { ...publicKey.export({ format: 'jwk' }), alg: 'RS256', use: 'sig', kid },
  };
}

const original = fixture('original');
const rotated = fixture('rotated');

it.each([
  ['unavailable', () => new Response(null, { status: 503 })],
  ['malformed', () => Response.json({ keys: null })],
  ['empty', () => Response.json({ keys: [] })],
])('keeps fresh Apple signing keys when the refresh response is %s', async (_, failedResponse) => {
  const fetchKeys = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ keys: [original.jwk] }))
    .mockImplementation(async () => failedResponse());
  const client = new AppleClient(fetchKeys);

  await expect(client.checkAuthorization(servicesId, nonce, code, original.token)).resolves.toBeDefined();
  await expect(client.checkAuthorization(servicesId, nonce, code, rotated.token)).rejects.toThrow();
  await expect(client.checkAuthorization(servicesId, nonce, code, original.token)).resolves.toBeDefined();
  expect(fetchKeys).toHaveBeenCalledTimes(2);
});

it('serves a cached key while concurrent requests for a rotated key share a refresh', async () => {
  let respond!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    respond = resolve;
  });
  const fetchKeys = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ keys: [original.jwk] }))
    .mockReturnValueOnce(pending);
  const client = new AppleClient(fetchKeys);
  await client.checkAuthorization(servicesId, nonce, code, original.token);

  const first = client.checkAuthorization(servicesId, nonce, code, rotated.token);
  const second = client.checkAuthorization(servicesId, nonce, code, rotated.token);
  const cached = client.checkAuthorization(servicesId, nonce, code, original.token);
  try {
    await expect(Promise.race([cached, setImmediate('refresh pending')])).resolves.toMatchObject({
      sub: 'fixture-subject',
    });
  } finally {
    respond(Response.json({ keys: [rotated.jwk] }));
    await Promise.all([first, second, cached]);
  }
  expect(fetchKeys).toHaveBeenCalledTimes(2);
});

it('requires a successful refresh after the cached keys expire', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const fetchKeys = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ keys: [original.jwk] }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ keys: [original.jwk] }));
  const client = new AppleClient(fetchKeys);
  await client.checkAuthorization(servicesId, nonce, code, original.token);
  vi.setSystemTime(Date.now() + 60 * 60 * 1000);

  await expect(client.checkAuthorization(servicesId, nonce, code, original.token)).rejects.toThrow(
    'Apple signing keys unavailable',
  );
  await expect(client.checkAuthorization(servicesId, nonce, code, original.token)).resolves.toBeDefined();
  expect(fetchKeys).toHaveBeenCalledTimes(3);
});
