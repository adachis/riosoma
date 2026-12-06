import { describe, expect, it } from 'vitest';
import { AppleClient } from './apple.js';
import { oidcFetch } from './oidc.js';

const servicesId = process.env.RIOSOMA_TEST_APPLE_SERVICES_ID;
const nonce = process.env.RIOSOMA_TEST_APPLE_NONCE;
const code = process.env.RIOSOMA_TEST_APPLE_AUTHORIZATION_CODE;
const token = process.env.RIOSOMA_TEST_APPLE_ID_TOKEN;

// Use a fresh front-channel authorization response.  The client checks the code locally.
describe.skipIf(!servicesId || !nonce || !code || !token)('Sign in with Apple signing key cache', () => {
  it('keeps a live Apple signing key when a subsequent refresh fails', async () => {
    const transport = oidcFetch();
    let requests = 0;
    const client = new AppleClient((input, init) => {
      if (++requests === 1) return transport(input, init);
      return Promise.resolve(new Response(null, { status: 503 }));
    });
    const verify = (idToken: string) => client.checkAuthorization(servicesId!, nonce!, code!, idToken);
    await verify(token!);

    const [, payload, signature] = token!.split('.');
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'fixture-unknown-key' })).toString(
      'base64url',
    );
    await expect(verify(`${header}.${payload}.${signature}`)).rejects.toThrow(
      'Apple signing keys unavailable',
    );
    await expect(verify(token!)).resolves.toBeDefined();
    expect(requests).toBe(2);
  });
});
