import { afterEach, expect, it, vi } from 'vitest';
import type { DriveAccess } from './connections.js';
import { createMicrosoftOnedriveDrive, encodeDriveId, microsoftOnedrive } from './microsoft-onedrive.js';
import { guardedOAuthFetch } from './network.js';

vi.mock('./network.js', () => ({ guardedOAuthFetch: vi.fn() }));

const access: DriveAccess = {
  provider: microsoftOnedrive,
  app: { clientId: 'client', clientSecret: 'unused', apiKey: '' },
  accessToken: 'unused',
  refused: () => Promise.reject(new Error('Unexpected credential refusal')),
  renew: () => Promise.reject(new Error('Unexpected credential renewal')),
};

function list(drive = createMicrosoftOnedriveDrive()) {
  return drive.list(access, {
    folder: encodeDriveId('b!test-drive'),
    query: '',
    cursor: '',
    signal: new AbortController().signal,
  });
}

function throttled(retryAfter: string) {
  return Response.json(
    { error: { code: 'activityLimitReached' } },
    {
      status: 429,
      headers: { 'retry-after': retryAfter },
    },
  );
}

const FILE = { id: 'f1', name: 'Report.txt', size: 3, file: {} };

function page() {
  return Response.json({ value: [FILE] });
}

afterEach(() => {
  vi.mocked(guardedOAuthFetch).mockReset();
  vi.restoreAllMocks();
});

it('reports a Graph Retry-After that outlasts the provider deadline as an upstream failure', async () => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementationOnce(() => timeout(25));
  vi.mocked(guardedOAuthFetch).mockResolvedValueOnce(
    new Response(null, { status: 429, headers: { 'retry-after': '30' } }),
  );

  await expect(list()).rejects.toMatchObject({ code: 'unavailable', messageKey: 'drives.providerFailed' });
});

it('fails fast instead of waiting out a Retry-After longer than the Graph deadline', async () => {
  vi.mocked(guardedOAuthFetch).mockResolvedValueOnce(throttled('30'));
  const started = Date.now();

  await expect(list()).rejects.toMatchObject({ code: 'unavailable', messageKey: 'drives.providerFailed' });
  // The 30-second wait must never start; only the request itself takes time.
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(guardedOAuthFetch).toHaveBeenCalledTimes(1);
});

it('reports a deadline that expires during a retry wait as an upstream failure', async () => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementationOnce(() => timeout(25));
  vi.mocked(guardedOAuthFetch).mockResolvedValueOnce(throttled('1'));

  await expect(list()).rejects.toMatchObject({ code: 'unavailable', messageKey: 'drives.providerFailed' });
});

it('still retries and succeeds when Retry-After fits inside the deadline', async () => {
  vi.mocked(guardedOAuthFetch).mockResolvedValueOnce(throttled('1')).mockResolvedValueOnce(page());

  const listing = await list();
  expect(listing.entries.map((entry) => entry.name)).toEqual(['Report.txt']);
  expect(guardedOAuthFetch).toHaveBeenCalledTimes(2);
});

it('retries immediately on a Retry-After of 0', async () => {
  vi.mocked(guardedOAuthFetch).mockResolvedValueOnce(throttled('0')).mockResolvedValueOnce(page());

  const listing = await list();
  expect(listing.entries.map((entry) => entry.name)).toEqual(['Report.txt']);
  expect(guardedOAuthFetch).toHaveBeenCalledTimes(2);
});

it.each(['-5', 'soon'])('falls back to backoff for a %s Retry-After and still retries', async (header) => {
  vi.mocked(guardedOAuthFetch).mockResolvedValueOnce(throttled(header)).mockResolvedValueOnce(page());

  const listing = await list();
  expect(listing.entries.map((entry) => entry.name)).toEqual(['Report.txt']);
  expect(guardedOAuthFetch).toHaveBeenCalledTimes(2);
});

it('honors an HTTP-date Retry-After inside the deadline', async () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const drive = createMicrosoftOnedriveDrive({ now: () => now });
  vi.mocked(guardedOAuthFetch)
    .mockResolvedValueOnce(throttled('Thu, 01 Jan 2026 00:00:01 GMT'))
    .mockResolvedValueOnce(page());

  const listing = await list(drive);
  expect(listing.entries.map((entry) => entry.name)).toEqual(['Report.txt']);
  expect(guardedOAuthFetch).toHaveBeenCalledTimes(2);
});

it('reports an HTTP-date Retry-After beyond the deadline as an upstream failure', async () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const drive = createMicrosoftOnedriveDrive({ now: () => now });
  vi.mocked(guardedOAuthFetch).mockResolvedValueOnce(throttled('Thu, 01 Jan 2026 00:00:30 GMT'));

  await expect(list(drive)).rejects.toMatchObject({
    code: 'unavailable',
    messageKey: 'drives.providerFailed',
  });
  expect(guardedOAuthFetch).toHaveBeenCalledTimes(1);
});

it('propagates a caller cancellation during a retry wait as an abort', async () => {
  const controller = new AbortController();
  vi.mocked(guardedOAuthFetch).mockImplementationOnce(async () => {
    setTimeout(() => controller.abort(), 10);
    return throttled('5');
  });

  await expect(
    createMicrosoftOnedriveDrive().list(access, {
      folder: encodeDriveId('b!test-drive'),
      query: '',
      cursor: '',
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
});
it.each([null, undefined, { item: 'not-an-array' }])(
  'reports a children collection whose value is %j as an upstream failure',
  async (value) => {
    vi.mocked(guardedOAuthFetch).mockResolvedValueOnce(Response.json({ value }));

    await expect(list()).rejects.toMatchObject({ code: 'unavailable', messageKey: 'drives.providerFailed' });
  },
);

it('keeps a genuinely empty children collection an empty folder', async () => {
  vi.mocked(guardedOAuthFetch).mockResolvedValueOnce(Response.json({ value: [] }));

  await expect(list()).resolves.toEqual({ entries: [], cursor: null });
});

it.each([null, undefined, { item: 'not-an-array' }])(
  'reports a sites collection whose value is %j as an upstream failure',
  async (value) => {
    vi.mocked(guardedOAuthFetch)
      .mockResolvedValueOnce(Response.json({ id: 'b!my-drive', name: 'OneDrive', driveType: 'personal' }))
      .mockResolvedValueOnce(Response.json({ value }));

    await expect(
      createMicrosoftOnedriveDrive().list(access, {
        folder: '',
        query: '',
        cursor: '',
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'unavailable', messageKey: 'drives.providerFailed' });
  },
);

it.each([null, undefined, { item: 'not-an-array' }])(
  'reports a libraries collection whose value is %j as an upstream failure',
  async (value) => {
    vi.mocked(guardedOAuthFetch).mockResolvedValueOnce(Response.json({ value }));

    await expect(
      createMicrosoftOnedriveDrive().list(access, {
        folder: 'site:s1',
        query: '',
        cursor: '',
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'unavailable', messageKey: 'drives.providerFailed' });
  },
);

it.each([null, undefined, { item: 'not-an-array' }])(
  'reports a drive search collection whose value is %j as an upstream failure',
  async (value) => {
    vi.mocked(guardedOAuthFetch).mockResolvedValueOnce(Response.json({ value }));

    await expect(
      createMicrosoftOnedriveDrive().list(access, {
        folder: encodeDriveId('b!test-drive'),
        query: 'report',
        cursor: '',
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'unavailable', messageKey: 'drives.providerFailed' });
  },
);

it.each([null, undefined, { item: 'not-an-array' }])(
  'reports a SharePoint search collection whose value is %j as an upstream failure',
  async (value) => {
    vi.mocked(guardedOAuthFetch)
      // The personal OneDrive search is unavailable, so the search falls through to SharePoint.
      .mockResolvedValueOnce(Response.json({ error: { code: 'itemNotFound' } }, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ value }));

    await expect(
      createMicrosoftOnedriveDrive().list(access, {
        folder: '',
        query: 'report',
        cursor: '',
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'unavailable', messageKey: 'drives.providerFailed' });
  },
);

it('reports a malformed next page of an otherwise healthy search as an upstream failure', async () => {
  vi.mocked(guardedOAuthFetch)
    .mockResolvedValueOnce(
      Response.json({
        value: [FILE],
        '@odata.nextLink':
          "https://graph.microsoft.com/v1.0/drives/b!test-drive/root/search(q='report')?$skiptoken=1",
      }),
    )
    .mockResolvedValueOnce(Response.json({ value: null }));

  await expect(
    createMicrosoftOnedriveDrive().list(access, {
      folder: encodeDriveId('b!test-drive'),
      query: 'report',
      cursor: '',
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({ code: 'unavailable', messageKey: 'drives.providerFailed' });
});

it('keeps a genuinely empty search an empty result', async () => {
  vi.mocked(guardedOAuthFetch).mockResolvedValueOnce(Response.json({ value: [] }));

  await expect(
    createMicrosoftOnedriveDrive().list(access, {
      folder: encodeDriveId('b!test-drive'),
      query: 'report',
      cursor: '',
      signal: new AbortController().signal,
    }),
  ).resolves.toEqual({ entries: [], cursor: null });
});
