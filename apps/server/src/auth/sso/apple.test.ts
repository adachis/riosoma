import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { APPLE_ISSUER, AppleClient } from './apple.js';

afterEach(() => vi.useRealTimers());

it('signs and caches an ES256 client secret, refreshing it shortly before expiry', () => {
  vi.useFakeTimers();
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const credentials = {
    teamId: 'TEAM123456',
    keyId: 'TEST123456',
    servicesId: 'test.riosoma.signin',
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString().replaceAll('\n', '\\n'),
  };
  const client = new AppleClient();
  const issued = Math.floor(Date.now() / 1000);
  const jwt = client.clientSecret(credentials);
  const [head, body, signature] = jwt.split('.') as [string, string, string];
  expect(JSON.parse(Buffer.from(head, 'base64url').toString())).toEqual({
    alg: 'ES256',
    kid: credentials.keyId,
  });
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
  expect(payload).toMatchObject({
    iss: credentials.teamId,
    sub: credentials.servicesId,
    aud: APPLE_ISSUER,
    iat: issued,
  });
  expect(payload.exp).toBeGreaterThan(issued);
  expect(payload.exp).toBeLessThanOrEqual(issued + 15_777_000);
  expect(
    verify(
      'sha256',
      Buffer.from(`${head}.${body}`),
      {
        key: createPublicKey(privateKey),
        dsaEncoding: 'ieee-p1363',
      },
      Buffer.from(signature, 'base64url'),
    ),
  ).toBe(true);
  expect(client.clientSecret(credentials)).toBe(jwt);
  expect(client.clientSecret({ ...credentials, keyId: 'NEXT123456' })).not.toBe(jwt);
  vi.setSystemTime((payload.exp - 60) * 1000);
  expect(client.clientSecret(credentials)).not.toBe(jwt);
});
