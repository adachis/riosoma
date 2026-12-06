import { AppError } from '@riosoma/contracts';
import { z } from 'zod';
import type { FlowFailure } from './oidc.js';

/**
 * GitHub OAuth sign-in: authorization code flow with PKCE and state, exchanging the code at
 * GitHub's token endpoint and reading `/user` and `/user/emails` so only a verified primary email
 * can link or create an account, keyed by GitHub's stable numeric user ID.
 */

export const GITHUB_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
export const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';
export const GITHUB_USER_URL = 'https://api.github.com/user';
// GitHub pages emails 30 at a time by default.  Ask for the largest page so an account
// with many addresses cannot hide its primary email beyond the first page.
export const GITHUB_EMAILS_URL = 'https://api.github.com/user/emails?per_page=100';
export const GITHUB_SCOPE = 'read:user user:email';

const TIMEOUT_MS = 10_000;

const GITHUB_HEADERS = {
  accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'user-agent': 'Riosoma',
};

const TokenResponse = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  scope: z.string().optional(),
});

const GithubUser = z.object({
  id: z.number().int().positive(),
  login: z.string().min(1),
  name: z.string().nullable().optional(),
});

const GithubEmail = z.object({
  email: z.string().min(1),
  primary: z.boolean(),
  verified: z.boolean(),
  visibility: z.string().nullable().optional(),
});
const GithubEmails = z.array(GithubEmail);

export interface GithubIdentity {
  id: string;
  email: string | undefined;
  emailVerified: boolean;
  name: string;
}

type GithubFailure = { failure: FlowFailure; reason: string };

export function githubAuthorizeUrl(
  clientId: string,
  redirectUri: string,
  state: string,
  codeChallenge: string,
): string {
  const destination = new URL(GITHUB_AUTHORIZE_URL);
  destination.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GITHUB_SCOPE,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  }).toString();
  return destination.href;
}

/** GitHub signals rate limiting with 429, or 403 plus an exhausted budget or a Retry-After. */
function isRateLimited(response: Response): boolean {
  if (response.status === 429) return true;
  return (
    response.status === 403 &&
    (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after'))
  );
}

function isUnavailableError(error: unknown): boolean {
  return (
    error instanceof AppError ||
    error instanceof TypeError ||
    (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
  );
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // A disconnected or locked stream can reject cancellation.  Keep the original failure.
  }
}

/** Exchanges an authorization code and PKCE verifier for a GitHub access token. */
export async function exchangeGithubCode(
  transport: typeof fetch,
  input: {
    clientId: string;
    clientSecret: string;
    code: string;
    verifier: string;
    redirectUri: string;
  },
): Promise<{ accessToken: string } | GithubFailure> {
  let response: Response;
  try {
    response = await transport(GITHUB_TOKEN_URL, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': 'Riosoma',
      },
      body: new URLSearchParams({
        client_id: input.clientId,
        client_secret: input.clientSecret,
        code: input.code,
        redirect_uri: input.redirectUri,
        code_verifier: input.verifier,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    return isUnavailableError(error)
      ? { failure: 'sso.unavailable', reason: 'network' }
      : { failure: 'sso.token', reason: 'exchange' };
  }
  if (response.status >= 500) {
    await cancelBody(response);
    return { failure: 'sso.unavailable', reason: 'status' };
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok || body?.error) {
    const error = typeof body?.error === 'string' ? body.error : '';
    if (error === 'access_denied') return { failure: 'sso.denied', reason: error };
    return { failure: 'sso.token', reason: error || `status_${response.status}` };
  }
  const parsed = TokenResponse.safeParse(body);
  if (!parsed.success) return { failure: 'sso.token', reason: 'shape' };
  return { accessToken: parsed.data.access_token };
}

/** Reads the GitHub user profile and emails, accepting only a verified primary address. */
export async function readGithubIdentity(
  transport: typeof fetch,
  accessToken: string,
): Promise<{ identity: GithubIdentity; emailFailure?: GithubFailure } | GithubFailure> {
  const headers = { ...GITHUB_HEADERS, authorization: `Bearer ${accessToken}` };
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let userResponse: Response;
  let emailsResponse: Response;
  try {
    [userResponse, emailsResponse] = await Promise.all([
      transport(GITHUB_USER_URL, { headers, signal }),
      transport(GITHUB_EMAILS_URL, { headers, signal }),
    ]);
  } catch (error) {
    return isUnavailableError(error)
      ? { failure: 'sso.unavailable', reason: 'network' }
      : { failure: 'sso.token', reason: 'profile' };
  }
  // An early refusal never reads the JSON bodies, so cancel them to free the connection.
  const cancelBodies = () => Promise.all([cancelBody(userResponse), cancelBody(emailsResponse)]);
  if (userResponse.status >= 500 || emailsResponse.status >= 500) {
    await cancelBodies();
    return { failure: 'sso.unavailable', reason: 'status' };
  }
  if (isRateLimited(userResponse) || isRateLimited(emailsResponse)) {
    await cancelBodies();
    return { failure: 'sso.unavailable', reason: 'rate_limited' };
  }
  const emailDenied = emailsResponse.status === 403;
  const refused: GithubFailure = { failure: 'sso.token', reason: 'profile_refused' };
  if (!userResponse.ok || (!emailsResponse.ok && !emailDenied)) {
    await cancelBodies();
    return refused;
  }
  const [userBody, emailsBody] = await Promise.all([
    userResponse.json().catch(() => null),
    emailDenied ? cancelBody(emailsResponse) : emailsResponse.json().catch(() => null),
  ]);
  const profile = GithubUser.safeParse(userBody);
  const addresses = GithubEmails.safeParse(emailsBody);
  if (!profile.success || (!addresses.success && !emailDenied))
    return { failure: 'sso.token', reason: 'profile_shape' };
  // Only a verified primary email counts for linking, invitations, or new accounts.
  const primary = addresses.data?.find((entry) => entry.primary && entry.verified);
  return {
    identity: {
      id: String(profile.data.id),
      email: primary?.email,
      emailVerified: Boolean(primary),
      name: profile.data.name?.trim() || profile.data.login,
    },
    // A linked account can still sign in with its stable ID when GitHub denies email access.
    ...(emailDenied ? { emailFailure: refused } : {}),
  };
}
