import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SessionInfo } from '@riosoma/contracts';
import { toastQueue } from '@riosoma/ui';
import { afterEach, expect, it, vi } from 'vitest';
import { celebrations } from '../../features/celebrations/engine';
import { sessionQuery } from '../../session';
import { HomeScreen } from '../HomeScreen';
import { databaseSummary, renderHome } from './test-support';

const navigate = vi.hoisted(() => vi.fn());
vi.mock('@tanstack/react-router', () => ({
  useLocation: () => ({ pathname: '/' }),
  useNavigate: () => navigate,
  useSearch: () => ({}),
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

it('creates and opens a first database when recording the celebration fails', async () => {
  const observe = vi.spyOn(celebrations, 'observe').mockImplementation(() => {
    throw new Error('Celebrations are unavailable');
  });
  const person = { user: { id: 'user-one' }, preferences: {} } as SessionInfo;
  let list = [] as ReturnType<typeof databaseSummary>[];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, options: RequestInit) => {
      if (path === '/api/auth/session') return json(person);
      if (options.method === 'POST' && path === '/api/databases') {
        const { id } = JSON.parse(String(options.body)) as { id: string };
        list = [...list, databaseSummary({ id, name: 'Garden' })];
        return json({ database: { id }, tables: [{ id: 'tbl00000000000001' }] });
      }
      return json(list);
    }),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  client.setQueryData(sessionQuery.queryKey, person);
  renderHome(
    <QueryClientProvider client={client}>
      <HomeScreen />
    </QueryClientProvider>,
  );
  await screen.findByRole('heading', { name: 'No databases yet' });
  await userEvent.click(screen.getByRole('button', { name: 'New database' }));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox')));
  await userEvent.clear(screen.getByRole('textbox'));
  await userEvent.keyboard('Garden{Enter}');
  await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: `/${list[0]!.id}` }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(observe).toHaveBeenCalledWith('firstTable', expect.objectContaining({ reached: true }));
  expect(toastQueue.visibleToasts).toEqual([]);
  expect(screen.queryByRole('alert')).toBeNull();
});
