import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { json, renderSharing } from '../database/share/testing';
import { SettingsScreen } from './SettingsScreen';
import { SettingsDraftProvider } from './SettingsDraft';
import { PHONE_QUERY } from '../../shell/useMediaQuery';

const pending = vi.hoisted(() => new Promise<never>(() => {}));
vi.mock('./LanguageSettings', () => ({
  LanguageSettings: () => {
    throw pending;
  },
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Stands the viewport at one side of the phone breakpoint. */
function width(phone: boolean) {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query) =>
      ({
        matches: phone && query === PHONE_QUERY,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }) as unknown as MediaQueryList,
  );
}

/** The settings addresses: the index lists sections, and a section opens its own page. */
function settingsRouter(initial: string, guarded = false) {
  const root = createRootRoute({ component: Outlet });
  const app = createRoute({
    getParentRoute: () => root,
    id: 'app',
    component: guarded
      ? () => (
          <SettingsDraftProvider>
            <Outlet />
          </SettingsDraftProvider>
        )
      : Outlet,
  });
  const index = createRoute({ getParentRoute: () => app, path: 'settings', component: SettingsScreen });
  const section = createRoute({
    getParentRoute: () => app,
    path: 'settings/$section',
    component: SettingsScreen,
  });
  const adminIndex = createRoute({ getParentRoute: () => app, path: 'admin', component: SettingsScreen });
  const adminSection = createRoute({ getParentRoute: () => app, path: 'admin/$', component: SettingsScreen });
  return createRouter({
    routeTree: root.addChildren([app.addChildren([index, section, adminIndex, adminSection])]),
    history: createMemoryHistory({ initialEntries: [initial] }),
  });
}

function filesFetch() {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/org/files') return json({ maxUploadBytes: null, revision: '0'.padStart(64, '0') });
    return json({ new: 0 });
  });
}

it('refreshes an unedited file limit after returning from a pending settings section', async () => {
  let limit: number | null = null;
  let reads = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/org/files') {
      reads++;
      return json({ maxUploadBytes: limit, revision: String(limit ?? 0).padStart(64, '0') });
    }
    return json({ new: 0 });
  });
  const root = createRootRoute({ component: Outlet });
  const app = createRoute({ getParentRoute: () => root, id: 'app', component: Outlet });
  const settings = createRoute({
    getParentRoute: () => app,
    path: 'settings/$section',
    component: SettingsScreen,
  });
  const router = createRouter({
    routeTree: root.addChildren([app.addChildren([settings])]),
    history: createMemoryHistory({ initialEntries: ['/settings/files'] }),
  });
  const rendered = renderSharing(<RouterProvider router={router} />);
  const input = await screen.findByRole('textbox', { name: 'Maximum upload size (bytes)' });
  expect((input as HTMLInputElement).value).toBe('');
  expect(reads).toBe(1);

  await act(async () => router.navigate({ to: '/settings/$section', params: { section: 'language' } }));
  await screen.findByRole('heading', { name: 'Language', level: 1 });
  limit = 1024;
  await act(async () => router.navigate({ to: '/settings/$section', params: { section: 'files' } }));
  await waitFor(() => {
    const refreshed = screen.getByRole('textbox', { name: 'Maximum upload size (bytes)' });
    expect((refreshed as HTMLInputElement).value).toBe('1024');
  });
  expect(reads).toBe(2);
  rendered.client.clear();
});

it('keeps the database return address while its screen waits to load', async () => {
  vi.stubGlobal('fetch', async () => json({ new: 0 }));
  let release!: () => void;
  const loading = new Promise<void>((resolve) => {
    release = resolve;
  });
  const root = createRootRoute({ component: Outlet });
  const app = createRoute({ getParentRoute: () => root, id: 'app', component: Outlet });
  const settings = createRoute({
    getParentRoute: () => app,
    path: 'settings/$section',
    component: SettingsScreen,
  });
  const database = createRoute({
    getParentRoute: () => app,
    path: '$databaseId/$tableId/$viewId',
    beforeLoad: () => loading,
    component: () => <div data-testid="returned-database" />,
  });
  const history = createMemoryHistory({ initialEntries: ['/settings/levels'] });
  const router = createRouter({
    routeTree: root.addChildren([app.addChildren([settings, database])]),
    history,
  });
  renderSharing(<RouterProvider router={router} />);
  await screen.findByRole('heading', { name: 'Experience level', level: 1 });
  await act(async () => {
    void router.navigate({
      to: '/$databaseId/$tableId/$viewId',
      params: { databaseId: 'database', tableId: 'table', viewId: 'view' },
    });
  });
  expect(history.location.pathname).toBe('/database/table/view');
  await act(async () => {
    release();
  });
  await screen.findByTestId('returned-database');
  expect(history.location.pathname).toBe('/database/table/view');
});

it('shows only the section list at the phone settings index', async () => {
  width(true);
  vi.stubGlobal('fetch', async () => json({ new: 0 }));
  const router = settingsRouter('/settings');
  const rendered = renderSharing(<RouterProvider router={router} />);
  expect(await screen.findByRole('combobox', { name: 'Search settings' })).toBeDefined();
  expect(screen.getByRole('navigation', { name: 'Settings sections' })).toBeDefined();
  expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
  rendered.client.clear();
});

it('opens one phone section with a way back that restores the list scroll', async () => {
  width(true);
  filesFetch();
  const router = settingsRouter('/settings');
  const main = document.createElement('div');
  main.className = 'rio-shell__main';
  document.body.appendChild(main);
  const rendered = renderSharing(<RouterProvider router={router} />);
  const user = userEvent.setup();
  await screen.findByRole('combobox', { name: 'Search settings' });
  main.scrollTop = 120;
  await user.click(screen.getByRole('link', { name: 'File uploads' }));
  await screen.findByRole('textbox', { name: 'Maximum upload size (bytes)' });
  expect(screen.queryByRole('navigation', { name: 'Settings sections' })).toBeNull();
  expect(screen.queryByRole('combobox', { name: 'Search settings' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'All settings' }));
  await screen.findByRole('navigation', { name: 'Settings sections' });
  expect(main.scrollTop).toBe(120);
  expect(screen.queryByRole('textbox', { name: 'Maximum upload size (bytes)' })).toBeNull();
  main.remove();
  rendered.client.clear();
});

it('keeps the list beside the section on desktop', async () => {
  width(false);
  filesFetch();
  const router = settingsRouter('/settings/files');
  const rendered = renderSharing(<RouterProvider router={router} />);
  await screen.findByRole('textbox', { name: 'Maximum upload size (bytes)' });
  expect(screen.getByRole('navigation', { name: 'Settings sections' })).toBeDefined();
  expect(screen.getByRole('combobox', { name: 'Search settings' })).toBeDefined();
  expect(screen.queryByRole('button', { name: 'All settings' })).toBeNull();
  rendered.client.clear();
});

it('guards the phone way back with the same unsaved-changes dialog as desktop', async () => {
  width(true);
  filesFetch();
  const router = settingsRouter('/settings/files', true);
  const rendered = renderSharing(<RouterProvider router={router} />);
  const user = userEvent.setup();
  const input = await screen.findByRole('textbox', { name: 'Maximum upload size (bytes)' });
  fireEvent.change(input, { target: { value: '2048' } });
  await user.click(screen.getByRole('button', { name: 'All settings' }));
  expect(await screen.findByText('You have unsaved changes on this page.')).toBeDefined();
  await user.click(screen.getByRole('button', { name: 'Keep editing' }));
  expect(screen.getByRole('textbox', { name: 'Maximum upload size (bytes)' })).toBeDefined();
  await user.click(screen.getByRole('button', { name: 'All settings' }));
  await user.click(await screen.findByRole('button', { name: 'Discard and continue' }));
  await screen.findByRole('navigation', { name: 'Settings sections' });
  rendered.client.clear();
});

it('keeps administration navigation in the administration area on a phone', async () => {
  width(true);
  filesFetch();
  const router = settingsRouter('/admin');
  const rendered = renderSharing(<RouterProvider router={router} />);
  const user = userEvent.setup();
  await screen.findByRole('navigation', { name: 'Settings sections' });
  const link = screen.getByRole('link', { name: 'File uploads' });
  // The administration section links into the administration area, not personal settings.
  expect(link.getAttribute('href')).toContain('/admin/');
  await user.click(link);
  await screen.findByRole('heading', { name: 'File uploads', level: 1 });
  expect(router.state.location.pathname).toMatch(/^\/admin\//);
  await user.click(screen.getByRole('button', { name: 'All settings' }));
  await screen.findByRole('navigation', { name: 'Settings sections' });
  expect(router.state.location.pathname).toBe('/admin');
  rendered.client.clear();
});

it('moves focus to the section heading when a phone opens a section from the list', async () => {
  width(true);
  filesFetch();
  const router = settingsRouter('/settings');
  const rendered = renderSharing(<RouterProvider router={router} />);
  const user = userEvent.setup();
  await screen.findByRole('combobox', { name: 'Search settings' });
  await user.click(screen.getByRole('link', { name: 'File uploads' }));
  await screen.findByRole('heading', { name: 'File uploads', level: 1 });
  await waitFor(() => {
    expect(document.activeElement?.id).toBe('settings-title');
  });
  rendered.client.clear();
});

it('returns focus to the section link when a phone goes back to the list', async () => {
  width(true);
  filesFetch();
  const router = settingsRouter('/settings');
  const rendered = renderSharing(<RouterProvider router={router} />);
  const user = userEvent.setup();
  await screen.findByRole('combobox', { name: 'Search settings' });
  await user.click(screen.getByRole('link', { name: 'File uploads' }));
  await screen.findByRole('textbox', { name: 'Maximum upload size (bytes)' });
  await user.click(screen.getByRole('button', { name: 'All settings' }));
  await screen.findByRole('navigation', { name: 'Settings sections' });
  await waitFor(() => {
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'File uploads' }));
  });
  rendered.client.clear();
});

it('marks the phone way back as a primary action so it keeps the full touch target', async () => {
  width(true);
  filesFetch();
  const router = settingsRouter('/settings/files');
  const rendered = renderSharing(<RouterProvider router={router} />);
  const back = await screen.findByRole('button', { name: 'All settings' });
  expect(back.hasAttribute('data-primary-action')).toBe(true);
  rendered.client.clear();
});
