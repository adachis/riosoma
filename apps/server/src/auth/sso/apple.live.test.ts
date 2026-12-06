import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AppleClient } from './apple.js';
import { oidcFetch } from './oidc.js';

const teamId = process.env.RIOSOMA_TEST_APPLE_TEAM_ID;
const servicesId = process.env.RIOSOMA_TEST_APPLE_SERVICES_ID;
const keyId = process.env.RIOSOMA_TEST_APPLE_KEY_ID;
const privateKey = process.env.RIOSOMA_TEST_APPLE_PRIVATE_KEY;

// Without a browser and Apple account this checks only whether Apple accepts the generated secret.
describe.skipIf(!teamId || !servicesId || !keyId || !privateKey)('Sign in with Apple token endpoint', () => {
  it('accepts the client secret and rejects a bogus authorization code', async () => {
    const response = await new AppleClient(oidcFetch()).exchangeCode(
      { teamId: teamId!, servicesId: servicesId!, keyId: keyId!, privateKey: privateKey! },
      randomUUID(),
    );
    expect(response.ok).toBe(false);
    const { error } = (await response.json()) as { error?: string };
    expect(error).toBe('invalid_grant');
  });
});
