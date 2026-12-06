import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DestinationPlaces, SyncOutAction } from '@riosoma/contracts';
import { renderSharing } from '../../screens/database/share/testing';
import { SyncOutDialog } from './SyncOutDialog';
import { DATABASE_ID, VIEW_ID, mockSyncOut, previewFixture, type MockOptions } from './testing';

function start(options: MockOptions = {}) {
  const server = mockSyncOut(options);
  vi.stubGlobal('fetch', vi.fn(server.handle));
  const onClose = vi.fn();
  renderSharing(
    <SyncOutDialog viewId={VIEW_ID} viewName="Launches" databaseId={DATABASE_ID} onClose={onClose} />,
  );
  return { ...server, onClose };
}

async function openSetup(options: MockOptions = {}) {
  const server = start(options);
  await userEvent.click(await screen.findByRole('button', { name: 'Set up a sync' }));
  return server;
}

const token = () => screen.getByLabelText('Airtable personal access token');
const continueButton = () => screen.getByRole('button', { name: 'Continue' });

/** Step 1 to a base chosen on step 2, the shared start of most setup paths. */
async function toTablePicked() {
  await userEvent.click(continueButton());
  await userEvent.type(token(), 'patTESTTESTTEST');
  await userEvent.click(screen.getByRole('button', { name: 'Find bases' }));
  await userEvent.click(await screen.findByRole('option', { name: /Product/ }));
}

function actions(sent: { url: string; body: unknown }[]): SyncOutAction[] {
  return sent
    .filter((request) => request.url.endsWith('/sync-out/commands'))
    .map((request) => (request.body as { action: SyncOutAction }).action);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('SyncOutSetup', () => {
  it('walks the four steps and creates a sync', async () => {
    const { sent } = await openSetup();
    expect(screen.getByText('Step 1 of 4')).toBeDefined();
    expect(screen.getByRole('radio', { name: /Airtable/ })).toHaveProperty('checked', true);

    await toTablePicked();
    expect((screen.getByRole('textbox', { name: 'Table name' }) as HTMLInputElement).value).toBe('Launches');
    await userEvent.click(continueButton());

    // Step 3 checks the columns, with a skipped field showing why it isn't sent.
    expect(await screen.findByText('Riosoma will create these columns, in the view’s order.')).toBeDefined();
    const columns = screen.getByRole('list');
    expect(columns.textContent).toContain('Name');
    expect(columns.textContent).toContain('Single select');
    expect(columns.textContent).toContain('That column can’t be written');
    await userEvent.click(continueButton());

    // Step 4 starts the sync with the default name.
    expect((screen.getByRole('textbox', { name: 'Name' }) as HTMLInputElement).value).toBe(
      'Launches to Airtable',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Start syncing' }));

    await waitFor(() => expect(actions(sent).some((action) => action.kind === 'create')).toBe(true));
    const create = actions(sent).find((action) => action.kind === 'create')!;
    expect(create.kind === 'create' && create.input.name).toBe('Launches to Airtable');
    expect(create.kind === 'create' && create.input.destination.table).toMatchObject({
      mode: 'new',
      name: 'Launches',
    });
    expect(await screen.findByText('Waiting to start…')).toBeDefined();
  });

  it('connects to Smartsheet in the chosen region and creates a sheet in the selected folder', async () => {
    const { sent } = await openSetup({
      kinds: ['airtable', 'smartsheet'],
      smartsheetPlaces: {
        level: 'table',
        places: [],
        containers: [
          { kind: 'folder', id: '123', name: 'Releases', group: 'Product', canWrite: true, canCreate: true },
        ],
      },
    });
    await userEvent.click(screen.getByRole('radio', { name: /Smartsheet/ }));
    await userEvent.click(continueButton());
    await userEvent.click(screen.getByRole('button', { name: /Smartsheet region/ }));
    await userEvent.click(await screen.findByRole('option', { name: 'Europe' }));
    await userEvent.type(screen.getByLabelText('Smartsheet API token'), 'smartsheet-test-token');
    await userEvent.click(screen.getByRole('button', { name: 'Find destinations' }));
    expect(((await screen.findByRole('textbox', { name: 'Sheet name' })) as HTMLInputElement).value).toBe(
      'Launches',
    );
    await userEvent.click(continueButton());
    await screen.findByText('Riosoma will create these columns, in the view’s order.');
    await userEvent.click(continueButton());
    await userEvent.click(screen.getByRole('button', { name: 'Start syncing' }));
    await waitFor(() =>
      expect(actions(sent)).toContainEqual(
        expect.objectContaining({
          kind: 'create',
          input: expect.objectContaining({
            destination: {
              kind: 'smartsheet',
              region: 'eu',
              container: { kind: 'folder', id: '123' },
              table: { mode: 'new', name: 'Launches' },
            },
          }),
        }),
      ),
    );
    expect(sent.find((request) => request.url.endsWith('/places'))?.body).toMatchObject({
      kind: 'smartsheet',
      region: 'eu',
    });
  });

  it('blocks sheet creation when the token has no writable location', async () => {
    const { sent } = await openSetup({
      kinds: ['airtable', 'smartsheet'],
      smartsheetPlaces: {
        level: 'table',
        places: [],
        containers: [
          { kind: 'workspace', id: '123', name: 'Read only', group: null, canWrite: false, canCreate: false },
        ],
      },
    });
    await userEvent.click(screen.getByRole('radio', { name: /Smartsheet/ }));
    await userEvent.click(continueButton());
    await userEvent.type(screen.getByLabelText('Smartsheet API token'), 'smartsheet-test-token');
    await userEvent.click(screen.getByRole('button', { name: 'Find destinations' }));

    expect(
      await screen.findByText('This token can’t create sheets in any Smartsheet workspace or folder.'),
    ).toBeDefined();
    expect(screen.queryByText('Personal Sheets folder')).toBeNull();
    await userEvent.click(continueButton());
    expect(screen.getByText('Step 2 of 4')).toBeDefined();
    expect(sent.some(({ url }) => url.endsWith('/preview'))).toBe(false);
  });

  it('asks for a token, a lookup, a base, and a name before it continues', async () => {
    await openSetup();
    await userEvent.click(continueButton());
    // No token.
    await userEvent.click(continueButton());
    expect(screen.getByText('Paste a token.')).toBeDefined();
    // A token, but Find bases hasn't run.
    await userEvent.type(token(), 'patTESTTESTTEST');
    await userEvent.click(continueButton());
    expect(screen.getByText('Choose Find bases first.')).toBeDefined();
    // Bases found, none chosen.
    await userEvent.click(screen.getByRole('button', { name: 'Find bases' }));
    await screen.findByRole('option', { name: /Product/ });
    await userEvent.click(continueButton());
    expect(screen.getByText('Choose a base.')).toBeDefined();
    // A base chosen, but the name is cleared.
    await userEvent.click(screen.getByRole('option', { name: /Product/ }));
    await userEvent.clear(screen.getByRole('textbox', { name: 'Table name' }));
    await userEvent.click(continueButton());
    expect(screen.getByText('Name the new table.')).toBeDefined();
  });

  it('shows the token field’s own error when Airtable refuses it', async () => {
    await openSetup({
      placesError: {
        status: 400,
        messageKey: 'syncOut.airtable.tokenRefused',
        fields: { token: 'syncOut.airtable.tokenRefused' },
      },
    });
    await userEvent.click(continueButton());
    await userEvent.type(token(), 'patBADTOKENBADTO');
    await userEvent.click(screen.getByRole('button', { name: 'Find bases' }));
    expect(await screen.findByText(/Airtable didn.t accept this token/)).toBeDefined();
  });

  it('shows a Try again banner when finding bases fails another way', async () => {
    await openSetup({
      placesError: { status: 503, code: 'unavailable', messageKey: 'syncOut.destination.unavailable' },
    });
    await userEvent.click(continueButton());
    await userEvent.type(token(), 'patTESTTESTTEST');
    await userEvent.click(screen.getByRole('button', { name: 'Find bases' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The destination isn’t answering right now.');
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeDefined();
  });

  it('shows a Try again banner and blocks Continue when the preview fails', async () => {
    await openSetup({ previewError: { status: 500, code: 'internal', messageKey: 'errors.internal' } });
    await toTablePicked();
    await userEvent.click(continueButton());
    expect(await screen.findByRole('alert')).toBeDefined();
    expect(continueButton()).toHaveProperty('disabled', true);
  });

  it('blocks Continue and lists a preview problem', async () => {
    await openSetup({
      preview: previewFixture({
        problems: [{ messageKey: 'syncOut.airtable.rows', params: { count: 90000, limit: 50000 } }],
      }),
    });
    await toTablePicked();
    await userEvent.click(continueButton());
    expect(await screen.findByText(/This view shows 90,?000 rows\./)).toBeDefined();
    expect(continueButton()).toHaveProperty('disabled', true);
  });

  it('keeps setup open on an outside press, so a pasted token is never lost', async () => {
    const { onClose } = await openSetup();
    await userEvent.click(continueButton());
    await userEvent.type(token(), 'patTESTTESTTEST');
    const overlay = document.querySelector('.rio-modal-overlay');
    if (overlay) await userEvent.click(overlay);
    expect(screen.getByText('Step 2 of 4')).toBeDefined();
    expect((token() as HTMLInputElement).value).toBe('patTESTTESTTEST');
    expect(onClose).not.toHaveBeenCalled();
  });
});

/** The top-level listing and two drill-down levels for the folder tests below. */
const drillTop: DestinationPlaces = {
  level: 'table',
  places: [],
  containers: [
    { kind: 'workspace', id: '90', name: 'Product', group: null, canWrite: true, canCreate: true },
    { kind: 'folder', id: '123', name: 'Releases', group: 'Product', canWrite: true, canCreate: true },
  ],
};
const drillLevel1: DestinationPlaces = {
  level: 'table',
  places: [{ id: '7', name: 'Existing plan', group: 'Releases', canWrite: true, canCreate: true }],
  containers: [{ kind: 'folder', id: '456', name: 'Q1', group: 'Releases', canWrite: true, canCreate: true }],
};
const drillLevel2: DestinationPlaces = {
  level: 'table',
  places: [],
  containers: [
    { kind: 'folder', id: '789', name: 'Launch week', group: 'Q1', canWrite: true, canCreate: true },
  ],
};

async function toSmartsheetPlaces(options: Parameters<typeof openSetup>[0] = {}) {
  const server = await openSetup({
    kinds: ['airtable', 'smartsheet'],
    smartsheetPlaces: drillTop,
    ...options,
  });
  await userEvent.click(screen.getByRole('radio', { name: /Smartsheet/ }));
  await userEvent.click(continueButton());
  await userEvent.type(screen.getByLabelText('Smartsheet API token'), 'smartsheet-test-token');
  await userEvent.click(screen.getByRole('button', { name: 'Find destinations' }));
  await screen.findByRole('textbox', { name: 'Sheet name' });
  return server;
}

const placeLookups = (sent: { url: string; body: unknown }[]) =>
  sent
    .filter((request) => request.url.endsWith('/places'))
    .map((request) => (request.body as { container?: { kind: string; id: string } }).container ?? null);

async function chooseOption(name: string) {
  await userEvent.click(screen.getByRole('button', { name: /Sheet location/ }));
  await userEvent.click(await screen.findByRole('option', { name }));
}

describe('SyncOutSetup folder drill-down', () => {
  it('opens folders one level at a time and creates the sheet in a nested folder', async () => {
    const { sent } = await toSmartsheetPlaces({
      smartsheetScoped: { 'folder:123': drillLevel1, 'folder:456': drillLevel2 },
    });
    await chooseOption('Product / Releases');
    await userEvent.click(screen.getByRole('button', { name: 'Open folder' }));

    // One level down: the path shows, and the picker holds the folder itself and its subfolder.
    expect(await screen.findByRole('button', { name: 'All locations' })).toBeDefined();
    await userEvent.click(screen.getByRole('button', { name: /Sheet location/ }));
    expect(await screen.findByRole('option', { name: 'Releases / Q1' })).toBeDefined();
    expect(screen.getByRole('option', { name: 'Product / Releases' })).toBeDefined();
    await userEvent.click(screen.getByRole('option', { name: 'Releases / Q1' }));

    // The second level opens from the keyboard, as any button here does.
    const open = screen.getByRole('button', { name: 'Open folder' });
    open.focus();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByRole('button', { name: 'Releases' })).toBeDefined();
    await chooseOption('Q1 / Launch week');

    await userEvent.click(continueButton());
    await screen.findByText('Riosoma will create these columns, in the view’s order.');
    await userEvent.click(continueButton());
    await userEvent.click(screen.getByRole('button', { name: 'Start syncing' }));
    await waitFor(() => expect(actions(sent).some((action) => action.kind === 'create')).toBe(true));
    const create = actions(sent).find((action) => action.kind === 'create')!;
    expect(create.kind === 'create' && create.input.destination).toMatchObject({
      kind: 'smartsheet',
      container: { kind: 'folder', id: '789' },
      table: { mode: 'new', name: 'Launches' },
    });
    // Each call names one container; the whole tree is never asked for.
    expect(placeLookups(sent)).toEqual([null, { kind: 'folder', id: '123' }, { kind: 'folder', id: '456' }]);
  });

  it('goes back up the path without asking again', async () => {
    const { sent } = await toSmartsheetPlaces({
      smartsheetScoped: { 'folder:123': drillLevel1, 'folder:456': drillLevel2 },
    });
    await chooseOption('Product / Releases');
    await userEvent.click(screen.getByRole('button', { name: 'Open folder' }));
    await screen.findByRole('button', { name: 'All locations' });
    await chooseOption('Releases / Q1');
    await userEvent.click(screen.getByRole('button', { name: 'Open folder' }));
    await screen.findByRole('button', { name: 'Releases' });
    expect(placeLookups(sent)).toHaveLength(3);

    // The middle crumb returns to the first level from its kept listing.
    await userEvent.click(screen.getByRole('button', { name: 'Releases' }));
    await chooseOption('Releases / Q1');
    expect(placeLookups(sent)).toHaveLength(3);

    // The root crumb returns to the top-level listing, still without a new call.
    await userEvent.click(screen.getByRole('button', { name: 'All locations' }));
    await userEvent.click(screen.getByRole('button', { name: /Sheet location/ }));
    expect(await screen.findByRole('option', { name: 'Product / Releases' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'All locations' })).toBeNull();
    expect(placeLookups(sent)).toHaveLength(3);
  });

  it('keeps a subfolder the token can’t write to out of the choices', async () => {
    await toSmartsheetPlaces({
      smartsheetScoped: {
        'folder:123': {
          level: 'table',
          places: [],
          containers: [
            ...drillLevel1.containers!,
            {
              kind: 'folder',
              id: '555',
              name: 'Locked',
              group: 'Releases',
              canWrite: false,
              canCreate: false,
            },
          ],
        },
      },
    });
    await chooseOption('Product / Releases');
    await userEvent.click(screen.getByRole('button', { name: 'Open folder' }));
    await screen.findByRole('button', { name: 'All locations' });
    await userEvent.click(screen.getByRole('button', { name: /Sheet location/ }));
    expect(await screen.findByRole('option', { name: 'Releases / Q1' })).toBeDefined();
    expect(screen.queryByRole('option', { name: 'Releases / Locked' })).toBeNull();
  });

  it('shows Looking… and blocks Continue while a folder loads', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await toSmartsheetPlaces({ smartsheetScoped: { 'folder:123': drillLevel1 }, smartsheetScopedGate: gate });
    await chooseOption('Product / Releases');
    await userEvent.click(screen.getByRole('button', { name: 'Open folder' }));

    expect(await screen.findByRole('progressbar', { name: 'Looking…' })).toBeDefined();
    expect(continueButton()).toHaveProperty('disabled', true);
    release();
    expect(await screen.findByRole('button', { name: 'All locations' })).toBeDefined();
    expect(continueButton()).toHaveProperty('disabled', false);
  });

  it('shows Try again when a folder can’t be read, and recovers on retry', async () => {
    const { sent } = await toSmartsheetPlaces({
      smartsheetScoped: { 'folder:123': drillLevel1 },
      smartsheetScopedError: {
        status: 503,
        code: 'unavailable',
        messageKey: 'syncOut.destination.unavailable',
      },
    });
    await chooseOption('Product / Releases');
    await userEvent.click(screen.getByRole('button', { name: 'Open folder' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The destination isn’t answering right now.');

    await userEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'All locations' })).toBeDefined();
    await userEvent.click(screen.getByRole('button', { name: /Sheet location/ }));
    expect(await screen.findByRole('option', { name: 'Releases / Q1' })).toBeDefined();
    expect(placeLookups(sent)).toEqual([null, { kind: 'folder', id: '123' }, { kind: 'folder', id: '123' }]);
  });
});
