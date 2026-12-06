import { AppError, appAddressProblem } from '@riosoma/contracts';
import { z } from 'zod';
import type { OAuthProvider, OAuthTokens } from './providers.js';

/**
 * Pipedrive answers with the company's own API host, `api_domain`, alongside its tokens.  The
 * host is untrusted input: only an https origin on a real pipedrive.com subdomain, with no port,
 * path, query, or credentials, is kept with the connection, and every later request goes to it
 * through the source's guarded network.  Scopes are fixed on the app at Pipedrive, not asked
 * for in the authorization address.
 */

/** The validated origin a token answer names, or a refusal the person can act on. */
function apiOrigin(body: Readonly<Record<string, unknown>>, previous?: OAuthTokens): string {
  const domain = body.api_domain;
  if (domain === undefined && previous?.accountValues?.apiDomain) return previous.accountValues.apiDomain;
  if (typeof domain !== 'string' || appAddressProblem(domain, 'pipedrive.com', true) !== null)
    throw new AppError('unavailable', 'drives.connect.domain');
  return new URL(domain).origin;
}

export const pipedrive: OAuthProvider = {
  id: 'pipedrive',
  authorizeUrl: 'https://oauth.pipedrive.com/oauth/authorize',
  tokenUrl: 'https://oauth.pipedrive.com/oauth/token',
  tokenAuth: 'basic',
  scope: '',
  tokenValues(body, previous) {
    return { ...previous?.accountValues, apiDomain: apiOrigin(body, previous) };
  },
  async account(accessToken, signal, accountValues) {
    const origin = apiOrigin({ api_domain: accountValues?.apiDomain });
    const response = await fetch(`${origin}/api/v1/users/me`, {
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
      signal,
      redirect: 'error',
    });
    const parsed = z
      .object({
        data: z.object({
          id: z.number().int().positive(),
          company_id: z.number().int().positive(),
          name: z.string().min(1),
          email: z.string().nullable().optional(),
          company_name: z.string().nullable().optional(),
        }),
      })
      .safeParse(response.ok ? await response.json() : null);
    if (!parsed.success) throw new AppError('unavailable', 'drives.providerFailed');
    const person = parsed.data.data;
    return {
      // Another company gets a new reference so saved sources cannot switch companies silently.
      id: JSON.stringify([person.id, person.company_id]),
      name: person.company_name ? `${person.name} (${person.company_name})` : person.name,
      email: person.email ?? null,
    };
  },
  async revoke(tokens, app, signal) {
    await fetch('https://oauth.pipedrive.com/oauth/revoke', {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        token: tokens.refreshToken ?? tokens.accessToken,
        token_type_hint: 'refresh_token',
      }),
      signal,
    });
  },
};
