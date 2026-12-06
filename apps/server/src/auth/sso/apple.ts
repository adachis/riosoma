import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';

export const APPLE_ISSUER = 'https://appleid.apple.com';
export const APPLE_CALLBACK_PATH = '/api/auth/apple/callback';
const TOKEN_ENDPOINT = `${APPLE_ISSUER}/auth/token`;
const JWKS_ENDPOINT = `${APPLE_ISSUER}/auth/keys`;
const TIMEOUT_MS = 10_000;
const JWKS_TTL_MS = 60 * 60 * 1000;
// Stay below Apple's six-month limit, allowing for clock differences.
const SECRET_SECONDS = 180 * 24 * 60 * 60;
const REFRESH_SECONDS = 24 * 60 * 60;

export interface AppleCredentials {
  teamId: string;
  servicesId: string;
  keyId: string;
  privateKey: string;
}

export function applePrivateKey(pem: string): KeyObject {
  const key = createPrivateKey(pem.replaceAll('\\n', '\n'));
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1')
    throw new Error('Apple requires a P-256 private key');
  return key;
}

function encode(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export function appleAuthorizationUrl(
  servicesId: string,
  redirectUri: string,
  state: string,
  nonce: string,
): URL {
  const url = new URL('/auth/authorize', APPLE_ISSUER);
  url.search = new URLSearchParams({
    client_id: servicesId,
    redirect_uri: redirectUri,
    response_type: 'code id_token',
    response_mode: 'form_post',
    scope: 'name email',
    state,
    nonce,
  }).toString();
  return url;
}

const JwtPart = z.string().regex(/^[A-Za-z0-9_-]+$/);
const Header = z.object({
  alg: z.literal('RS256'),
  kid: z.string().min(1).max(128),
  crit: z.never().optional(),
});
const Claims = z.object({
  iss: z.literal(APPLE_ISSUER),
  aud: z.string(),
  exp: z.number().int(),
  sub: z.string().min(1).max(255),
  nonce: z.string(),
  c_hash: z.string().optional(),
  email: z.string().optional(),
  email_verified: z.union([z.boolean(), z.string()]).optional(),
});
const Jwk = z.object({
  kty: z.literal('RSA'),
  alg: z.literal('RS256'),
  use: z.literal('sig'),
  kid: z.string(),
  n: JwtPart,
  e: JwtPart,
});
const KeySet = z.object({ keys: z.array(z.unknown()) });
const TokenResponse = z.object({ id_token: z.string().max(16_384) });

interface SigningKeys {
  keys: Map<string, KeyObject>;
  expires: number;
}

function jwtJson(part: string): unknown {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

export class AppleClient {
  readonly #secrets = new Map<string, { jwt: string; expires: number }>();
  #jwks: SigningKeys | undefined;
  #keyRefresh: Promise<SigningKeys> | undefined;

  constructor(private readonly transport: typeof fetch = fetch) {}

  clientSecret(credentials: AppleCredentials): string {
    const { teamId, servicesId, keyId, privateKey } = credentials;
    const now = Math.floor(Date.now() / 1000);
    const fingerprint = createHash('sha256')
      .update(encode({ teamId, servicesId, keyId, privateKey }))
      .digest('hex');
    for (const [key, cached] of this.#secrets) if (cached.expires <= now) this.#secrets.delete(key);
    const cached = this.#secrets.get(fingerprint);
    if (cached && cached.expires - now > REFRESH_SECONDS) return cached.jwt;
    const expires = now + SECRET_SECONDS;
    const body = `${encode({ alg: 'ES256', kid: keyId })}.${encode({
      iss: teamId,
      sub: servicesId,
      aud: APPLE_ISSUER,
      iat: now,
      exp: expires,
    })}`;
    const signature = sign('sha256', Buffer.from(body), {
      key: applePrivateKey(privateKey),
      dsaEncoding: 'ieee-p1363',
    });
    const jwt = `${body}.${signature.toString('base64url')}`;
    this.#secrets.set(fingerprint, { jwt, expires });
    return jwt;
  }

  exchangeCode(credentials: AppleCredentials, code: string, redirectUri?: string): Promise<Response> {
    return this.transport(TOKEN_ENDPOINT, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      body: new URLSearchParams({
        client_id: credentials.servicesId,
        client_secret: this.clientSecret(credentials),
        code,
        grant_type: 'authorization_code',
        ...(redirectUri ? { redirect_uri: redirectUri } : {}),
      }),
    });
  }

  async checkAuthorization(servicesId: string, nonce: string, code: string, idToken: string) {
    const front = await this.#claims(idToken, servicesId, nonce);
    // The front-channel ID token binds the code to this Apple authorization.
    const codeHash = createHash('sha256')
      .update(code, 'ascii')
      .digest()
      .subarray(0, 16)
      .toString('base64url');
    if (front.c_hash !== codeHash) throw new Error('Invalid Apple authorization code hash');
    return front;
  }

  async verifyExchange(
    credentials: AppleCredentials,
    redirectUri: string,
    code: string,
    front: z.infer<typeof Claims>,
  ): Promise<void> {
    const response = await this.exchangeCode(credentials, code, redirectUri);
    if (response.status >= 500) throw new TypeError('Apple token endpoint unavailable');
    if (!response.ok) throw new Error('Apple rejected the authorization code');
    const tokens = TokenResponse.parse(await response.json());
    const claims = await this.#claims(tokens.id_token, credentials.servicesId, front.nonce);
    if (claims.sub !== front.sub) throw new Error('Apple token subjects differ');
  }

  async #claims(token: string, servicesId: string, nonce: string) {
    const [header, payload, signature] = z.tuple([JwtPart, JwtPart, JwtPart]).parse(token.split('.'));
    const { kid } = Header.parse(jwtJson(header));
    const claims = Claims.parse(jwtJson(payload));
    if (claims.aud !== servicesId || claims.exp <= Date.now() / 1000 || claims.nonce !== nonce)
      throw new Error('Invalid Apple ID token claims');
    const entry = this.#jwks && this.#jwks.expires > Date.now() ? this.#jwks : await this.#refreshKeys();
    let key = entry.keys.get(kid);
    if (!key) {
      const latest = this.#jwks;
      const refreshed = latest && latest !== entry ? latest : await this.#refreshKeys();
      key = refreshed.keys.get(kid);
    }
    if (
      !key ||
      !verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), key, Buffer.from(signature, 'base64url'))
    )
      throw new Error('Invalid Apple ID token signature');
    return claims;
  }

  #refreshKeys(): Promise<SigningKeys> {
    // Keep serving unexpired keys while a refresh is in flight or fails.
    this.#keyRefresh ??= this.#loadKeys()
      .then((keys) => (this.#jwks = { keys, expires: Date.now() + JWKS_TTL_MS }))
      .finally(() => {
        this.#keyRefresh = undefined;
      });
    return this.#keyRefresh;
  }

  async #loadKeys(): Promise<Map<string, KeyObject>> {
    const response = await this.transport(JWKS_ENDPOINT, {
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new TypeError('Apple signing keys unavailable');
    const { keys } = KeySet.parse(await response.json());
    const result = new Map<string, KeyObject>();
    for (const value of keys) {
      const jwk = Jwk.safeParse(value);
      if (jwk.success) result.set(jwk.data.kid, createPublicKey({ key: jwk.data, format: 'jwk' }));
    }
    if (!result.size) throw new TypeError('Apple signing keys unavailable');
    return result;
  }
}

const User = z.object({
  name: z.object({ firstName: z.string().optional(), lastName: z.string().optional() }),
});

/** Apple shares the name once.  Only the signed ID token supplies the account email. */
export function appleName(user: string | undefined): string | undefined {
  if (!user) return undefined;
  try {
    const parsed = User.safeParse(JSON.parse(user));
    if (parsed.success)
      return [parsed.data.name.firstName?.trim(), parsed.data.name.lastName?.trim()]
        .filter(Boolean)
        .join(' ');
  } catch {
    // A malformed optional name does not stop an otherwise valid sign-in.
  }
  return undefined;
}
