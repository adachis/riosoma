import { setupI18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import {
  APP_CATALOG,
  type ConnectionsView,
  type ReportSetupResult,
  type SourceCreate,
} from '@riosoma/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../../api';
import type * as ApiModule from '../../../api';
import { CONNECTIONS_CHANNEL, connectionStore } from '../../../files/pickers/api';
import { patchTreeWalkerPreviousNode } from '../../../../../../packages/ui/src/test/tree-walker';
import { TEST_APP_MESSAGES } from './app-catalog.test-support';
import { SourceDialog } from './SourceDialog';
import type { EditableSource } from './SourceForm';
import { sourceMeta } from './testing';

vi.mock('../../../api', async (original) => ({ ...(await original<typeof ApiModule>()), api: vi.fn() }));
patchTreeWalkerPreviousNode();
let view: ConnectionsView;
beforeEach(() => {
  connectionStore.reset();
  view = {
    providers: [
      {
        provider: 'github',
        available: true,
        account: {
          id: 'own-account',
          name: 'Example account',
          email: null,
          connectedAt: '2026-01-01T00:00:00.000Z',
          needsReconnect: false,
        },
      },
    ],
  };
  vi.mocked(api).mockImplementation(async (url) => {
    if (url === '/api/connections') return view as never;
    if (url.endsWith('/test')) return { ok: true, steps: [] } as never;
    return sourceMeta({
      kind: 'app',
      connection: { kind: 'app', app: 'github', settings: { connectionId: 'own-account' } },
      secrets: [],
    }) as never;
  });
});
afterEach(() => {
  cleanup();
  connectionStore.reset();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  localStorage.clear();
});

function start(
  source?: Parameters<typeof SourceDialog>[0]['source'],
  appCatalog = APP_CATALOG.filter((app) => app.id === 'github'),
) {
  const onSaved = vi.fn();
  const i18n = setupI18n({
    locale: 'en-US',
    messages: {
      'en-US': {
        ...TEST_APP_MESSAGES,
        'sources.app.xero.organization': 'Organization',
        'sources.app.xero.organizationHelp': 'Choose an organization shared by your account.',
        'sources.app.account': 'Connected account',
        'sources.app.chooseAccount': 'Choose an account',
        'sources.app.connectAccount': 'Connect',
        'sources.app.connectAnother': 'Connect another account',
        'sources.app.providerUnavailable':
          'Unavailable.  Ask an admin to set up or enable this provider under Settings, Integrations, using the callback address shown there.',
        'sources.app.accountReconnect': 'Connect this account again before testing or syncing.',
        'sources.report.ga4.propertyId': 'Property ID',
        'sources.report.googleAds.customerId': 'Customer ID',
        'sources.report.googleAds.developerToken': 'Developer token',
      },
    },
  });
  render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}>
        <SourceDialog source={source} appCatalog={appCatalog} onSaved={onSaved} onClose={vi.fn()} />
      </QueryClientProvider>
    </I18nProvider>,
  );
  return { user: userEvent.setup(), onSaved };
}
async function choose(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('option', { name: 'GitHub' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Project data' } });
}

describe('app source connected accounts', () => {
  it.each([
    ['ga4', 'google-analytics', 'propertyId', 'Property ID', 'eventName', 'sessions'],
    ['google-ads', 'google-ads', 'customerId', 'Customer ID', 'segments.device', 'metrics.clicks'],
  ] as const)(
    'discards pending %s report fields when the account changes',
    async (app, provider, accountKey, accountLabel, dimension, metric) => {
      view.providers[0]!.provider = provider;
      const source: EditableSource = {
        ...sourceMeta({ kind: 'app', secrets: [], tables: 0 }),
        connection: {
          kind: 'app',
          app,
          settings: {
            [accountKey]: '204',
            connectionId: 'own-account',
            ...(app === 'ga4' ? { auth: 'google' } : {}),
          },
        },
      };
      const { user } = start(
        source,
        APP_CATALOG.filter(({ id }) => id === app),
      );
      const load = screen.getByRole('button', { name: 'Load report fields' });
      await waitFor(() => expect(load.hasAttribute('disabled')).toBe(false));
      let finishFields!: (result: ReportSetupResult) => void;
      const fields = new Promise<ReportSetupResult>((resolve) => {
        finishFields = resolve;
      });
      vi.mocked(api).mockReturnValueOnce(fields);
      await user.click(load);
      const firstLoad = vi.mocked(api).mock.calls.at(-1)?.[1];
      expect(firstLoad?.body).toMatchObject({
        connection: { settings: { [accountKey]: '204' } },
        action: { kind: 'fields' },
      });

      fireEvent.change(screen.getByRole('textbox', { name: accountLabel }), { target: { value: '205' } });
      await act(async () => {
        finishFields({
          kind: 'fields',
          dimensions: [{ name: dimension, label: 'Previous breakdown' }],
          metrics: [{ name: metric, label: 'Previous total' }],
        });
      });
      expect(screen.queryByRole('option', { name: 'Previous breakdown' })).toBeNull();
      expect(screen.queryByRole('option', { name: 'Previous total' })).toBeNull();

      vi.mocked(api).mockResolvedValueOnce({
        kind: 'fields',
        dimensions: [{ name: dimension, label: 'Current breakdown' }],
        metrics: [{ name: metric, label: 'Current total' }],
      });
      await user.click(load);
      expect(vi.mocked(api).mock.calls.at(-1)?.[1]?.body).toMatchObject({
        connection: { settings: { [accountKey]: '205' } },
        action: { kind: 'fields' },
      });
      expect(await screen.findByRole('option', { name: 'Current breakdown' })).toBeDefined();
      expect(screen.getByRole('option', { name: 'Current total' })).toBeDefined();
    },
  );

  // A property's custom dimensions belong to it.  Google Ads fields are the same for every
  // customer, so they stay (see the customer test below).
  it.each([['ga4', 'google-analytics', 'propertyId', 'Property ID', 'eventName', 'sessions']] as const)(
    'clears %s report fields loaded for the previous account',
    async (app, provider, accountKey, accountLabel, dimension, metric) => {
      view.providers[0]!.provider = provider;
      const source: EditableSource = {
        ...sourceMeta({ kind: 'app', secrets: [], tables: 0 }),
        connection: {
          kind: 'app',
          app,
          settings: {
            [accountKey]: '204',
            connectionId: 'own-account',
            ...(app === 'ga4' ? { auth: 'google' } : {}),
          },
        },
      };
      const { user } = start(
        source,
        APP_CATALOG.filter(({ id }) => id === app),
      );
      const load = screen.getByRole('button', { name: 'Load report fields' });
      await waitFor(() => expect(load.hasAttribute('disabled')).toBe(false));
      vi.mocked(api).mockResolvedValueOnce({
        kind: 'fields',
        dimensions: [{ name: dimension, label: 'Previous breakdown' }],
        metrics: [{ name: metric, label: 'Previous total' }],
      });
      await user.click(load);
      await user.click(await screen.findByRole('option', { name: 'Previous breakdown' }));
      expect(screen.getByRole('option', { name: 'Previous breakdown' }).getAttribute('aria-selected')).toBe(
        'true',
      );

      fireEvent.change(screen.getByRole('textbox', { name: accountLabel }), { target: { value: '205' } });
      expect(screen.queryByRole('option', { name: 'Previous breakdown' })).toBeNull();
      expect(screen.queryByRole('option', { name: 'Previous total' })).toBeNull();

      // The same field names for the new account start unselected.
      vi.mocked(api).mockResolvedValueOnce({
        kind: 'fields',
        dimensions: [{ name: dimension, label: 'Current breakdown' }],
        metrics: [{ name: metric, label: 'Current total' }],
      });
      await user.click(load);
      const current = await screen.findByRole('option', { name: 'Current breakdown' });
      expect(current.getAttribute('aria-selected')).toBe('false');
    },
  );

  it.each([
    ['ga4', 'google-analytics', 'propertyId', 'Property ID', 'eventName', 'sessions'],
    ['google-ads', 'google-ads', 'customerId', 'Customer ID', 'segments.device', 'metrics.clicks'],
  ] as const)(
    'discards a pending %s report validation when the account changes',
    async (app, provider, accountKey, accountLabel, dimension, metric) => {
      view.providers[0]!.provider = provider;
      const source: EditableSource = {
        ...sourceMeta({ kind: 'app', secrets: [], tables: 0 }),
        connection: {
          kind: 'app',
          app,
          settings: {
            [accountKey]: '204',
            connectionId: 'own-account',
            ...(app === 'ga4' ? { auth: 'google' } : {}),
          },
        },
      };
      const { user } = start(
        source,
        APP_CATALOG.filter(({ id }) => id === app),
      );
      const load = screen.getByRole('button', { name: 'Load report fields' });
      await waitFor(() => expect(load.hasAttribute('disabled')).toBe(false));
      vi.mocked(api).mockResolvedValueOnce({
        kind: 'fields',
        dimensions: [{ name: dimension, label: 'Breakdown' }],
        metrics: [{ name: metric, label: 'Total' }],
      });
      await user.click(load);
      fireEvent.change(await screen.findByRole('textbox', { name: 'Report name' }), {
        target: { value: 'Daily totals' },
      });
      await user.click(screen.getByRole('option', { name: 'Breakdown' }));
      await user.click(screen.getByRole('option', { name: 'Total' }));

      let finishValidation!: (result: ReportSetupResult) => void;
      const validation = new Promise<ReportSetupResult>((resolve) => {
        finishValidation = resolve;
      });
      vi.mocked(api).mockReturnValueOnce(validation);
      await user.click(screen.getByRole('button', { name: 'Add report' }));
      const firstValidation = vi.mocked(api).mock.calls.at(-1)?.[1];
      expect(firstValidation?.body).toMatchObject({
        connection: { settings: { [accountKey]: '204' } },
        action: { kind: 'validate' },
      });
      fireEvent.change(screen.getByRole('textbox', { name: accountLabel }), { target: { value: '205' } });
      await act(async () => {
        finishValidation({ kind: 'validate' });
      });
      expect(screen.queryByRole('button', { name: 'Remove Daily totals' })).toBeNull();
      expect(firstValidation?.signal?.aborted).toBe(true);

      if (app === 'ga4') {
        // A new property starts its fields over, so they are loaded and chosen again for it.
        expect(screen.queryByRole('option', { name: 'Breakdown' })).toBeNull();
        vi.mocked(api).mockResolvedValueOnce({
          kind: 'fields',
          dimensions: [{ name: dimension, label: 'Breakdown' }],
          metrics: [{ name: metric, label: 'Total' }],
        });
        await user.click(load);
        await user.click(await screen.findByRole('option', { name: 'Breakdown' }));
        await user.click(screen.getByRole('option', { name: 'Total' }));
      }
      vi.mocked(api).mockResolvedValueOnce({ kind: 'validate' });
      await user.click(screen.getByRole('button', { name: 'Add report' }));
      expect(vi.mocked(api).mock.calls.at(-1)?.[1]?.body).toMatchObject({
        connection: { settings: { [accountKey]: '205' } },
        action: { kind: 'validate' },
      });
      expect(await screen.findByRole('button', { name: 'Remove Daily totals' })).toBeDefined();
    },
  );

  it('uses a connected Google Ads account to list customers without a legacy developer token', async () => {
    view.providers[0]!.provider = 'google-ads';
    const { user } = start(
      undefined,
      APP_CATALOG.filter(({ id }) => id === 'google-ads'),
    );
    await user.click(screen.getByRole('option', { name: 'Google Ads' }));
    await user.click(await screen.findByRole('button', { name: /Connected account/ }));
    await user.click(screen.getByRole('option', { name: 'Example account' }));
    const token = screen.getByLabelText('Developer token', { selector: 'input' });
    expect(token.hasAttribute('required')).toBe(false);
    vi.mocked(api).mockResolvedValueOnce({ kind: 'accounts', accounts: [{ value: '204', label: 'Shop' }] });
    await user.click(screen.getByRole('button', { name: 'List Google Ads accounts' }));
    await user.click(await screen.findByRole('button', { name: /Choose a Google Ads account/ }));
    await user.click(screen.getByRole('option', { name: 'Shop' }));
    expect((screen.getByRole('textbox', { name: 'Customer ID' }) as HTMLInputElement).value).toBe('204');
    expect(vi.mocked(api)).toHaveBeenCalledWith(
      '/api/sources/report-setup',
      expect.objectContaining({
        body: expect.objectContaining({ secrets: {}, action: { kind: 'accounts' } }),
      }),
    );
  });

  it('keeps the listed accounts and loaded fields while the customer changes', async () => {
    view.providers[0]!.provider = 'google-ads';
    const { user } = start(
      undefined,
      APP_CATALOG.filter(({ id }) => id === 'google-ads'),
    );
    await user.click(screen.getByRole('option', { name: 'Google Ads' }));
    await user.click(await screen.findByRole('button', { name: /Connected account/ }));
    await user.click(screen.getByRole('option', { name: 'Example account' }));
    vi.mocked(api).mockResolvedValueOnce({
      kind: 'accounts',
      accounts: [
        { value: '204', label: 'Shop (204)' },
        { value: '205', label: 'Blog (205)' },
      ],
    });
    await user.click(screen.getByRole('button', { name: 'List Google Ads accounts' }));
    await user.click(await screen.findByRole('button', { name: /Choose a Google Ads account/ }));
    await user.click(screen.getByRole('option', { name: 'Shop (204)' }));
    expect((screen.getByRole('textbox', { name: 'Customer ID' }) as HTMLInputElement).value).toBe('204');
    // Picking a customer keeps the account list on screen instead of starting the panel over.
    expect(screen.queryByRole('button', { name: /Choose a Google Ads account/ })).not.toBeNull();
    vi.mocked(api).mockResolvedValueOnce({
      kind: 'fields',
      dimensions: [{ name: 'segments.device' }],
      metrics: [{ name: 'metrics.clicks' }],
    });
    await user.click(screen.getByRole('button', { name: 'Load report fields' }));
    await screen.findByRole('textbox', { name: 'Report name' });
    // Editing the customer keeps the loaded fields and the custom report draft too.
    fireEvent.change(screen.getByRole('textbox', { name: 'Customer ID' }), { target: { value: '205' } });
    expect(screen.queryByRole('textbox', { name: 'Report name' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: /Choose a Google Ads account/ })).not.toBeNull();
    await user.click(screen.getByRole('button', { name: /Choose a Google Ads account/ }));
    await user.click(screen.getByRole('option', { name: 'Blog (205)' }));
    expect((screen.getByRole('textbox', { name: 'Customer ID' }) as HTMLInputElement).value).toBe('205');
    expect(screen.queryByRole('textbox', { name: 'Report name' })).not.toBeNull();
  });

  it('lists the person’s account by name and sends only its ID when testing and saving', async () => {
    const { user, onSaved } = start();
    await choose(user);
    await user.click(await screen.findByRole('button', { name: /Connected account/ }));
    await user.click(screen.getByRole('option', { name: 'Example account' }));
    expect(screen.queryByLabelText('Key', { selector: 'input' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Test connection' }));
    const tested = vi.mocked(api).mock.calls.find(([url]) => url === '/api/sources/test')?.[1]
      ?.body as SourceCreate;
    expect(tested.connection).toEqual({
      kind: 'app',
      app: 'github',
      settings: { connectionId: 'own-account' },
    });
    expect(tested.secrets).toEqual({});
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const saved = vi.mocked(api).mock.calls.find(([url]) => url === '/api/sources')?.[1]
      ?.body as SourceCreate;
    expect(saved.secrets).toEqual({});
    expect(saved.connection).toEqual(tested.connection);
  });

  it('connects through the Files popup flow, refreshes accounts, and selects the newly connected account', async () => {
    view.providers[0]!.account = null;
    const open = vi.spyOn(window, 'open').mockReturnValue({} as Window);
    const { user } = start();
    await choose(user);
    await user.click(await screen.findByRole('button', { name: 'Connect' }));
    expect(open.mock.calls[0]?.[0]).toBe('/api/oauth/start/github?next=%2Fconnected%2Fgithub');
    view.providers[0]!.account = {
      id: 'new-account',
      name: 'New account',
      email: null,
      connectedAt: '2026-01-01T00:00:00.000Z',
      needsReconnect: false,
    };
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: CONNECTIONS_CHANNEL,
        newValue: JSON.stringify({ id: 'connected-event', provider: 'github', ok: true }),
      }),
    );
    expect(await screen.findByText('New account')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Connect another account' })).toBeDefined();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(vi.mocked(api).mock.calls.some(([url]) => url === '/api/sources')).toBe(true));
    const saved = vi.mocked(api).mock.calls.find(([url]) => url === '/api/sources')?.[1]
      ?.body as SourceCreate;
    expect(saved.connection).toMatchObject({ settings: { connectionId: 'new-account' } });
  });

  it('tests a saved source connected by another person while requiring an owned account to save', async () => {
    const connection = {
      kind: 'app' as const,
      app: 'github',
      settings: { connectionId: 'other-account', connectedBy: 'Other person' },
    };
    const source = sourceMeta({ kind: 'app', connection, secrets: [] });
    const { user } = start({ ...source, connection });
    const test = screen.getByRole('button', { name: 'Test connection' });
    await waitFor(() => expect(test.hasAttribute('disabled')).toBe(false));
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true);
    await user.click(test);
    await waitFor(() =>
      expect(vi.mocked(api)).toHaveBeenCalledWith(`/api/sources/${source.id}/test`, { method: 'POST' }),
    );
    expect(vi.mocked(api).mock.calls.some(([url]) => url === '/api/sources/test')).toBe(false);
    await user.click(screen.getByRole('button', { name: /Connected account/ }));
    await user.click(screen.getByRole('option', { name: 'Example account' }));
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(false);
  });

  it('keeps a keyed app ready to save when an earlier account refresh finishes', async () => {
    const { user, onSaved } = start(
      undefined,
      APP_CATALOG.filter((app) => ['github', 'hubspot'].includes(app.id)),
    );
    await choose(user);
    await screen.findByRole('button', { name: /Connected account/ });
    let finishRefresh!: (view: ConnectionsView) => void;
    const refresh = new Promise<ConnectionsView>((resolve) => {
      finishRefresh = resolve;
    });
    vi.mocked(api).mockReturnValueOnce(refresh as never);
    fireEvent(
      window,
      new StorageEvent('storage', {
        key: CONNECTIONS_CHANNEL,
        newValue: JSON.stringify({ id: 'delayed-account', provider: 'github', ok: true }),
      }),
    );
    await user.click(screen.getByRole('option', { name: 'HubSpot' }));
    fireEvent.change(screen.getByLabelText('Key', { selector: 'input' }), {
      target: { value: ['stand', 'in', 'key'].join('-') },
    });
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save.hasAttribute('disabled')).toBe(false);
    await act(async () => {
      finishRefresh(view);
      await connectionStore.load();
    });
    expect(save.hasAttribute('disabled')).toBe(false);
    await user.click(save);
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const saved = vi.mocked(api).mock.calls.find(([url]) => url === '/api/sources')?.[1]
      ?.body as SourceCreate;
    expect(saved.connection).toEqual({ kind: 'app', app: 'hubspot', settings: {} });
  });

  it.each(['github', 'box'])(
    'discards an earlier account selection after switching to another app using %s',
    async (provider) => {
      const github = APP_CATALOG.find((app) => app.id === 'github')!;
      if (!github.connect || github.secret) throw new Error('Expected a connecting app');
      const { user } = start(undefined, [
        github,
        { ...github, id: 'account-fixture', name: 'Account fixture', connect: { provider } },
      ]);
      view.providers.push({ ...view.providers[0]!, provider: 'box' });
      await choose(user);
      await screen.findByRole('button', { name: /Connected account/ });
      let finishRefresh!: (view: ConnectionsView) => void;
      const refresh = new Promise<ConnectionsView>((resolve) => {
        finishRefresh = resolve;
      });
      vi.mocked(api).mockReturnValueOnce(refresh as never);
      fireEvent(
        window,
        new StorageEvent('storage', {
          key: CONNECTIONS_CHANNEL,
          newValue: JSON.stringify({ id: 'delayed-account', provider: 'github', ok: true }),
        }),
      );
      await user.click(screen.getByRole('option', { name: 'Account fixture' }));
      const save = screen.getByRole('button', { name: 'Save' });
      expect(save.hasAttribute('disabled')).toBe(true);
      await act(async () => {
        finishRefresh(view);
        await connectionStore.load();
      });
      expect(save.hasAttribute('disabled')).toBe(true);
      expect(screen.getByRole('button', { name: /Connected account/ }).textContent).toContain(
        'Choose an account',
      );
    },
  );

  it.each(['unconfigured', 'disabled'])(
    'explains admin setup and blocks saving when the provider is %s',
    async () => {
      view.providers[0]!.available = false;
      const { user } = start();
      await choose(user);
      expect(await screen.findByText(/Unavailable.*Settings, Integrations/)).toBeDefined();
      expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true);
      expect(screen.queryByRole('button', { name: 'Connect' })).toBeNull();
      expect(screen.queryByLabelText('Key', { selector: 'input' })).toBeNull();
    },
  );
});

describe('accounting source setup', () => {
  it.each([1, 3])(
    'offers %i Xero organizations and selects the only organization automatically',
    async (count) => {
      view.providers = [
        {
          provider: 'xero',
          available: true,
          account: {
            id: 'xero-account',
            name: 'Accounting account',
            email: null,
            connectedAt: '2026-01-01T00:00:00.000Z',
            needsReconnect: false,
            settingChoices: {
              tenantId: Array.from({ length: count }, (_, i) => ({
                value: `organization-${i + 1}`,
                label: `Company ${i + 1}`,
              })),
            },
          },
        },
      ];
      const { user } = start(
        undefined,
        APP_CATALOG.filter((app) => app.id === 'xero'),
      );
      await user.click(screen.getByRole('option', { name: 'Xero' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
        target: { value: 'Accounting data' },
      });
      await user.click(await screen.findByRole('button', { name: /Connected account/ }));
      await user.click(screen.getByRole('option', { name: 'Accounting account' }));
      const organization = await screen.findByRole('button', { name: /Organization/ });
      if (count === 1) await waitFor(() => expect(organization.textContent).toContain('Company 1'));
      else {
        expect(organization.textContent).not.toContain('Company 1');
        await user.click(organization);
        for (let i = 1; i <= count; i++)
          expect(screen.getByRole('option', { name: `Company ${i}` })).toBeTruthy();
        await user.click(screen.getByRole('option', { name: 'Company 3' }));
      }
      await user.click(screen.getByRole('button', { name: 'Test connection' }));
      const tested = vi.mocked(api).mock.calls.find(([url]) => url === '/api/sources/test')?.[1]
        ?.body as SourceCreate;
      expect(tested.connection).toEqual({
        kind: 'app',
        app: 'xero',
        settings: { connectionId: 'xero-account', tenantId: `organization-${count}` },
      });
      expect(tested.secrets).toEqual({});
    },
  );

  it('preserves a saved Xero organization while the account list loads', async () => {
    view.providers = [
      {
        provider: 'xero',
        available: true,
        account: {
          id: 'xero-account',
          name: 'Accounting account',
          email: null,
          connectedAt: '2026-01-01T00:00:00.000Z',
          needsReconnect: false,
          settingChoices: {
            tenantId: [
              { value: 'organization-1', label: 'Company 1' },
              { value: 'organization-2', label: 'Company 2' },
            ],
          },
        },
      },
    ];
    const connection = {
      kind: 'app' as const,
      app: 'xero',
      settings: { connectionId: 'xero-account', tenantId: 'organization-2' },
    };
    start(
      { ...sourceMeta({ kind: 'app', secrets: [], connection }), connection },
      APP_CATALOG.filter((app) => app.id === 'xero'),
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Organization/ }).textContent).toContain('Company 2'),
    );
  });
});
