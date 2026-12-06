import { afterEach, expect, it, vi } from 'vitest';
import { guardedOAuthFetch } from './network.js';
import { pipedrive } from './pipedrive.js';

vi.mock('./network.js', () => ({ guardedOAuthFetch: vi.fn() }));
afterEach(() => vi.restoreAllMocks());

it('rejects identity lookup redirected off the validated Pipedrive origin', async () => {
  const outside = 'https://identity.example.test/users/me';
  const redirect = () =>
    new Response(null, {
      status: 302,
      headers: { location: outside },
    });
  vi.mocked(guardedOAuthFetch).mockImplementation(async () => redirect());
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, options) => {
    if (options?.redirect === 'error') throw new TypeError('redirect rejected');
    if (options?.redirect === 'manual') return redirect();
    const response = Response.json({ success: true, data: { id: 7, name: 'Example User', company_id: 42 } });
    return Object.defineProperties(response, {
      url: { value: outside },
      redirected: { value: true },
    });
  });

  const signal = new AbortController().signal;
  await expect(
    pipedrive.account('mock-token', signal, {
      apiDomain: 'https://acme.pipedrive.com',
    }),
  ).rejects.toBeDefined();
});
