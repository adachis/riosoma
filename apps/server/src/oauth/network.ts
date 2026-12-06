import { Readable } from 'node:stream';
import { systemResolve } from '../automations/outbound.js';
import { download } from '../data/imports/download.js';
import { closedNetworkPolicy } from '../mcp-client/fetch.js';
import { checkedUrl } from '../webhooks/url.js';

interface OAuthRequest {
  signal: AbortSignal;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string | URLSearchParams;
  stream?: boolean;
}

/** Sends one HTTPS request to a checked public address and leaves redirects to the caller. */
export async function guardedOAuthFetch(url: string, init: OAuthRequest): Promise<Response> {
  const answer = await download(checkedUrl(url, closedNetworkPolicy), {
    resolve: systemResolve,
    allowPrivate: () => false,
    anyStatus: true,
    redirect: 'manual',
    signal: init.signal,
    method: init.method,
    headers: init.headers,
    body: init.body?.toString(),
    maxBytes: init.stream ? Infinity : 10 * 1024 * 1024,
  });
  const headers = new Headers();
  for (const [key, value] of Object.entries(answer.headers)) {
    if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
  }
  const empty = [204, 205, 304].includes(answer.status);
  if (empty) answer.body.destroy();
  return new Response(empty ? null : Readable.toWeb(answer.body), { status: answer.status, headers });
}
