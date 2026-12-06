/**
 * GitHub sign-in against the real GitHub API.  It runs only when `RIOSOMA_TEST_GITHUB_TOKEN` is
 * set (a user token with `read:user` and `user:email`), and skips otherwise.
 * `RIOSOMA_TEST_GITHUB_PROFILE_TOKEN` independently checks a user token with `read:user` alone.
 *
 * Optionally, when `RIOSOMA_TEST_GITHUB_CLIENT_ID` and `RIOSOMA_TEST_GITHUB_CLIENT_SECRET` are
 * also set, it checks that GitHub's token endpoint refuses a bogus verification code without
 * leaking credentials.
 */
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { exchangeGithubCode, readGithubIdentity } from './github.js';
import { oidcFetch } from './oidc.js';

const token = process.env.RIOSOMA_TEST_GITHUB_TOKEN?.trim();
const profileToken = process.env.RIOSOMA_TEST_GITHUB_PROFILE_TOKEN?.trim();
const clientId = process.env.RIOSOMA_TEST_GITHUB_CLIENT_ID?.trim();
const clientSecret = process.env.RIOSOMA_TEST_GITHUB_CLIENT_SECRET?.trim();

describe.skipIf(!token)('GitHub sign-in against the real GitHub API', () => {
  it('reads the user id, display name, and verified primary email from /user and /user/emails', async () => {
    const result = await readGithubIdentity(oidcFetch(), token!);
    expect('identity' in result, JSON.stringify(result)).toBe(true);
    if (!('identity' in result)) return;
    expect(result.identity.id).toMatch(/^\d+$/);
    expect(result.identity.name.length).toBeGreaterThan(0);
    expect(result.identity.emailVerified).toBe(true);
    expect(result.identity.email).toMatch(/@/);
  });

  it.skipIf(!clientId || !clientSecret)(
    'rejects a bogus authorization code at GitHub without leaking the client secret',
    async () => {
      const result = await exchangeGithubCode(oidcFetch(), {
        clientId: clientId!,
        clientSecret: clientSecret!,
        code: `riosoma-live-test-${randomBytes(8).toString('hex')}`,
        verifier: randomBytes(32).toString('base64url'),
        redirectUri: 'https://riosoma.example.test/api/auth/sso/callback',
      });
      expect(result).toEqual({ failure: 'sso.token', reason: 'bad_verification_code' });
    },
  );
});

it.skipIf(!profileToken)('reads the GitHub ID when the token lacks email permission', async () => {
  const result = await readGithubIdentity(oidcFetch(), profileToken!);
  expect(result).toMatchObject({
    identity: { id: expect.stringMatching(/^\d+$/), email: undefined, emailVerified: false },
    emailFailure: { failure: 'sso.token', reason: 'profile_refused' },
  });
});
