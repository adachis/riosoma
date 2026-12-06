import { randomBytes } from 'node:crypto';
import { expect, test, type Locator, type Page } from '../accessibility';
import { base } from '../base';
import {
  DASHBOARD_NAME,
  DATABASE_NAME,
  ensureDashboard,
  ensureDatabase,
  ensureJoinedTable,
  ensureSource,
  ensureViews,
  nameTablesAndFields,
  schemaOf,
  syncTables,
  type DemoSchema,
} from '../demo/seed';
import { STAND_IN_SCHEMA, standInSql } from '../demo/stand-in';
import { asOwner, captureOwnerTheme, createDatabase, labelName, newId, signIn, visit } from '../helpers';
import { connection, sql } from '../sql';

const themes = [
  { theme: 'nature', scheme: 'grove', mode: 'light' },
  { theme: 'bauhaus', scheme: 'midnight', mode: 'dark' },
  { theme: 'kawaii', scheme: 'peachy', mode: 'light' },
  { theme: 'mos', scheme: 'light', mode: 'light' },
  { theme: 'mos', scheme: 'dark', mode: 'dark' },
] as const;
const midnight = themes.filter(({ scheme }) => scheme === 'midnight');
const widths = [1440, 390];
const questions = '.rio-form-view__question';
let formPath: string;
let sortPath: string;

test.use({ serviceWorkers: 'block', reducedMotion: 'reduce' });

test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  try {
    await signIn(page);
    const hiringName = 'Hiring pipeline spacing review';
    const databases = await asOwner<Array<{ id: string; name: string }>>(page, 'GET', '/api/databases');
    const existingHiring = databases.find(({ name }) => name === hiringName);
    const session = { baseURL: base(), request: page.request };
    const hiring = existingHiring
      ? await schemaOf(session, existingHiring.id)
      : await asOwner<DemoSchema>(page, 'POST', '/api/databases/from-template', {
          id: newId('db'),
          templateId: 'hiring-pipeline',
          name: hiringName,
        });
    const form = hiring.views.find(({ name }) => name === 'Application form')!;
    const allRecords = hiring.views.find(({ tableId, type }) => tableId === form.tableId && type === 'grid')!;
    formPath = `/${hiring.database.id}/${form.tableId}/${form.id}`;
    sortPath = `/${hiring.database.id}/${allRecords.tableId}/${allRecords.id}`;
  } finally {
    await page.close();
  }
});

async function demoPaths(page: Page) {
  const session = { baseURL: base(), request: page.request };
  const databaseId = await ensureDatabase(session);
  let schema = await schemaOf(session, databaseId);
  let dashboardId = schema.dashboards?.find(({ name }) => name === DASHBOARD_NAME)?.id;
  if (!dashboardId) {
    await sql(standInSql(STAND_IN_SCHEMA, 1));
    const { host, port, database, user } = connection();
    const sourceId = await ensureSource(session, {
      connection: { kind: 'postgres', host, port, database, user, tls: { mode: 'disable' } },
      secrets: { password: randomBytes(24).toString('hex') },
      schema: STAND_IN_SCHEMA,
    });
    await syncTables(session, databaseId, sourceId, { schema: STAND_IN_SCHEMA });
    await nameTablesAndFields(session, databaseId);
    await ensureJoinedTable(session, databaseId);
    await ensureViews(session, databaseId);
    dashboardId = await ensureDashboard(session, databaseId);
    schema = await schemaOf(session, databaseId);
  }
  const titles = schema.tables.find(({ name }) => name === 'Titles')!;
  const grid = schema.views.find(({ tableId, type }) => tableId === titles.id && type === 'grid')!;
  return [
    ['grid', `/${databaseId}/${titles.id}/${grid.id}`],
    ['dashboard', `/${databaseId}/dashboards/${dashboardId}`],
  ] as const;
}

async function withAppearance(
  owner: Page,
  appearances: ReadonlyArray<(typeof themes)[number]>,
  sizes: number[],
  check: (page: Page, width: number, name: string) => Promise<void>,
) {
  const restoreOwnerTheme = await captureOwnerTheme(owner);
  try {
    for (const width of sizes) {
      const phone = width === 390;
      const context = await owner
        .context()
        .browser()!
        .newContext({
          viewport: { width, height: phone ? 844 : 900 },
          isMobile: phone,
          hasTouch: phone,
          serviceWorkers: 'block',
          reducedMotion: 'reduce',
          storageState: await owner.context().storageState(),
        });
      try {
        const page = await context.newPage();
        for (const { theme, scheme, mode } of appearances) {
          const name = `${theme}/${scheme} at ${width}`;
          await test.step(name, async () => {
            await asOwner(page, 'PATCH', '/api/me/preferences', { theme, scheme, mode });
            await check(page, width, name);
          });
        }
      } finally {
        await context.close();
      }
    }
  } finally {
    await restoreOwnerTheme();
  }
}

async function open(page: Page, path: string, themeCase: string) {
  await visit(page, `${base()}${path}`);
  const [theme, scheme] = themeCase.split(' ')[0]!.split('/');
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme!);
  await expect(page.locator('html')).toHaveAttribute('data-scheme', scheme!);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

async function report(name: string, measurement: unknown) {
  await test.info().attach(name, { body: JSON.stringify(measurement), contentType: 'application/json' });
}

const box = async (locator: Locator) => {
  await expect(locator).toBeVisible();
  return (await locator.boundingBox())!;
};

const horizontalFit = (locator: Locator) =>
  locator.evaluate(({ scrollWidth, clientWidth }) => ({ scrollWidth, clientWidth }));

test('the application form has a section gap above Submit', async ({ page: owner }) => {
  await signIn(owner);
  await withAppearance(owner, themes, widths, async (page, _width, name) => {
    await open(page, formPath, name);
    const last = await box(page.locator(questions).last());
    const submit = await box(page.getByRole('button', { name: 'Send application', exact: true }));
    // Boxes sit on fractional pixels, and subtracting them can land a hair under the real gap: Firefox
    // measured an exact 16-pixel gap as 15.99988.  Rounding to a 64th of a pixel removes that error and
    // still fails a gap that is short by one layout unit (a 60th of a pixel in Firefox).
    const gap = Math.round((submit.y - (last.y + last.height)) * 64) / 64;
    await report(name, { gap });
    expect.soft(gap, name).toBeGreaterThanOrEqual(16);
  });
});

test('application form labels and controls share a left edge', async ({ page: owner }) => {
  await signIn(owner);
  await withAppearance(owner, themes, widths, async (page, _width, name) => {
    await open(page, formPath, name);
    await expect(
      page.locator(questions).getByText('Role you are applying for', { exact: true }),
    ).toBeVisible();
    const edges = await page.locator(questions).evaluateAll((fields) =>
      fields.map((field) => ({
        label: field.querySelector('.rio-form-view__question-heading > span')!.getBoundingClientRect().left,
        control: field
          .querySelector('.rio-field__control, .rio-link-picker button, .rio-form-view__editor textarea')!
          .getBoundingClientRect().left,
      })),
    );
    await report(name, edges);
    for (const edge of edges) {
      expect.soft(edge.label, name).toBeCloseTo(edges[0]!.label, 1);
      expect.soft(edge.control, name).toBeCloseTo(edges[0]!.label, 1);
    }
  });
});

test('the Sort count pill keeps inline padding', async ({ page: owner }) => {
  await signIn(owner);
  await visit(owner, `${base()}${sortPath}`);
  await owner.getByRole('button', { name: 'Sort', exact: true }).click();
  const editor = owner.getByRole('dialog', { name: /^Sort/ });
  await editor.getByRole('button', { name: 'Add sort', exact: true }).click();
  await owner.getByRole('menuitem', { name: labelName('Name'), exact: true }).click();
  await editor.press('Escape');
  await expect(owner.getByRole('button', { name: /^Sorted by Name/ })).toBeVisible();
  await withAppearance(owner, themes, [390, 1440], async (page, width, name) => {
    await open(page, sortPath, name);
    const sort = page.getByRole('button', { name: /^Sorted by Name/ });
    await expect(sort).toBeVisible();
    const badge = sort.locator('.rio-responsive-toolbar__badge');
    if (width === 1440 && !(await badge.isVisible())) {
      await expect(sort.locator('.rio-responsive-toolbar__label')).toBeVisible();
      return;
    }
    await expect(badge).toHaveText('1');
    const padding = await badge.evaluate((element) => {
      const style = getComputedStyle(element);
      const buttonFill = getComputedStyle(element.closest('button')!).backgroundColor;
      const pill = element.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(element);
      const digit = text.getBoundingClientRect();
      const hasVisibleEdges = style.backgroundColor !== buttonFill;
      // A text range can sit a fraction of a layout unit inside the pill's box: WebKit measured
      // 4.0058 pixels beside the digit for exact 4-pixel padding.  Rounding to a 64th of a pixel
      // removes that error and still fails padding that is short by one layout unit.
      const roundToLayoutUnit = (distance: number) => Math.round(distance * 64) / 64;
      return {
        computed: [style.paddingInlineStart, style.paddingInlineEnd],
        visible: hasVisibleEdges
          ? [roundToLayoutUnit(digit.left - pill.left), roundToLayoutUnit(pill.right - digit.right)]
          : [0, 0],
      };
    });
    await report(name, padding);
    expect.soft(padding, name).toEqual({ computed: ['4px', '4px'], visible: [4, 4] });
  });
});

test('Home uses named toolbar icons on phones and keeps labels on desktop', async ({ page: owner }) => {
  await signIn(owner);
  await withAppearance(owner, themes, widths, async (page, width, name) => {
    await open(page, '/', name);
    const actions = page.locator('.rio-database-list__header-actions');
    const measurements = [];
    for (const label of ['Trash', 'Import from Airtable', 'Import from another tool']) {
      const button = actions.getByRole('button', { name: label, exact: true });
      await expect(button.locator('svg')).toBeVisible();
      const labelWidth = await button.evaluate((element) => {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        let width = 0;
        while (walker.nextNode()) {
          const range = document.createRange();
          range.selectNodeContents(walker.currentNode);
          width += range.getBoundingClientRect().width;
        }
        return Math.round(width);
      });
      measurements.push({ label, labelWidth, tooltip: await button.getAttribute('data-tooltip') });
    }
    await report(name, measurements);
    for (const { label, labelWidth, tooltip } of measurements) {
      if (width === 390) {
        expect.soft(labelWidth, `${name}, ${label}`).toBe(0);
        expect.soft(tooltip, `${name}, ${label}`).toBe(label);
      } else {
        expect.soft(labelWidth, `${name}, ${label}`).toBeGreaterThan(0);
      }
    }
  });
});

test('Home cards fit ordinary names and dates and disclose a truncated long name', async ({
  page: owner,
}) => {
  await signIn(owner);
  const demo = await ensureDatabase({ baseURL: base(), request: owner.request });
  const longName = 'Home Entertainment Planning, Sales, and Distribution Across Every Market and Region';
  const longDatabase = await createDatabase(owner, longName, [
    { name: 'Records', fields: [{ name: 'Name', type: 'text' }] },
  ]);
  const home = `${base()}/api/home`;
  const listing = await asOwner<{ databases: Array<{ id: string }> }>(owner, 'GET', '/api/home');
  // Keep the measured cards mounted even when earlier specs have filled Home's virtual list.
  const fixture = {
    ...listing,
    folders: [],
    shortcuts: [],
    databases: listing.databases.filter(({ id }) => id === demo || id === longDatabase.id),
  };
  await withAppearance(owner, themes, widths, async (page, _width, name) => {
    await page.route(home, (route) => route.fulfill({ json: fixture }));
    try {
      await open(page, '/', name);
      const cards = page.locator('.rio-database-list__grid');
      const card = cards.getByRole('link', { name: new RegExp(`^${DATABASE_NAME} Updated`) });
      const longCard = cards.getByRole('link', { name: new RegExp(`^${longName} Updated`) });
      await expect(card).toBeVisible();
      const title = await horizontalFit(card.locator('.rio-database-card__name'));
      const date = await horizontalFit(card.locator('time').locator('..'));
      const truncated = longCard.locator('.rio-database-card__name');
      const long = await horizontalFit(truncated);
      const ellipsis = await truncated.evaluate((element) => getComputedStyle(element).textOverflow);
      const tooltip = await truncated.getAttribute('title');
      await report(name, { title, date, long, ellipsis, tooltip });
      expect.soft(title.scrollWidth, `${name}, name`).toBeLessThanOrEqual(title.clientWidth);
      expect.soft(date.scrollWidth, `${name}, date`).toBeLessThanOrEqual(date.clientWidth);
      expect.soft(long.scrollWidth, `${name}, long name`).toBeGreaterThan(long.clientWidth);
      expect.soft(ellipsis, name).toBe('ellipsis');
      expect.soft(tooltip, name).toBe(longName);
    } finally {
      await page.unroute(home);
    }
  });
});

test('the phone database title fits its button in grid and dashboard headers', async ({ page: owner }) => {
  await signIn(owner);
  const paths = await demoPaths(owner);
  await withAppearance(owner, midnight, [390], async (page, _width, name) => {
    for (const [screen, path] of paths) {
      await open(page, path, name);
      const title = page.locator('.rio-db-header').getByRole('button', { name: /^Home Entertainment$/i });
      await expect(title).toBeVisible();
      const button = await horizontalFit(title);
      const label = await horizontalFit(title.locator('.rio-button__content'));
      await report(`${name}, ${screen}`, { button, label });
      expect.soft(button.scrollWidth, `${name}, ${screen} button`).toBeLessThanOrEqual(button.clientWidth);
      expect.soft(label.scrollWidth, `${name}, ${screen} label`).toBeLessThanOrEqual(label.clientWidth);
    }
  });
});
