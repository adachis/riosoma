import { expect, test, type Page } from '../accessibility';
import { randomBytes } from 'node:crypto';
import { base } from '../base';
import { createDatabase, runCommands, signIn, visit } from '../helpers';

/**
 * The phone's settings are two levels: the section list, then one section with a way back that
 * restores the list's scroll.  The same screens at desktop width keep the list beside the content.
 */
test.use({ serviceWorkers: 'block' });

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const dashboardId = () =>
  `dsh${[...randomBytes(14)].map((byte) => ALPHABET[byte % ALPHABET.length]).join('')}`;

async function useTheme(page: Page, theme: string, scheme: string) {
  await page.evaluate(
    async ({ theme, scheme }) => {
      const session = await (await fetch('/api/auth/session')).json();
      await fetch('/api/me/preferences', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'x-csrf-token': session.csrfToken },
        body: JSON.stringify({ theme, scheme }),
      });
    },
    { theme, scheme },
  );
}

test('phone settings open on the section list and a section opens alone with a way back', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize(PHONE);
  await signIn(page);
  await visit(page, `${base()}/settings`);
  const search = page.getByRole('combobox', { name: 'Search settings' });
  const list = page.getByRole('navigation', { name: 'Settings sections' });
  await expect(search).toBeVisible();
  await expect(list).toBeVisible();
  // No section content waits below the list: the body is not on this level at all.
  await expect(page.locator('.rio-settings__body')).toHaveCount(0);

  // The list's scroll position waits while a section is open.
  await page.evaluate(() => {
    document.querySelector<HTMLElement>('.rio-shell__main')!.scrollTop = 300;
  });
  await page.getByRole('link', { name: 'Appearance', exact: true }).click();
  const back = page.getByRole('button', { name: 'All settings' });
  await expect(back).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Appearance', level: 1 })).toBeVisible();
  await expect(list).toHaveCount(0);
  await expect(search).toHaveCount(0);
  // The chosen section's content starts on the first screen, not screens below the list.
  const contentTop = await page.evaluate(() => {
    const body = document.querySelector('.rio-settings__body')!;
    const main = document.querySelector('.rio-shell__main')!;
    return body.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop;
  });
  expect(contentTop).toBeLessThan(200);

  await back.click();
  await expect(list).toBeVisible();
  await expect(page.locator('.rio-settings__body')).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => document.querySelector<HTMLElement>('.rio-shell__main')!.scrollTop))
    .toBe(300);

  // A section address opens its content directly, with the same way back.
  await visit(page, `${base()}/settings/security`);
  await expect(back).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Sign-in and security', level: 1 })).toBeVisible();
  await expect(list).toHaveCount(0);

  // A search result opens its section on the content level too.
  await back.click();
  await search.fill('theme');
  await search.press('Enter');
  await expect(back).toBeVisible();
  await expect(list).toHaveCount(0);

  // The administration area keeps its own list and way back.
  await visit(page, `${base()}/admin/security/files`);
  await expect(page.getByRole('button', { name: 'All settings' })).toBeVisible();
  await page.getByRole('button', { name: 'All settings' }).click();
  await expect(list).toBeVisible();
  await expect(page).toHaveURL(/\/admin$/);
});

test('leaving a phone section with unsaved changes asks first, exactly as desktop does', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize(PHONE);
  await signIn(page);
  await visit(page, `${base()}/settings/files`);
  const input = page.getByRole('textbox', { name: 'Maximum upload size (bytes)' });
  await expect(input).toBeVisible();
  await input.fill('2048');
  await expect(page.getByRole('status').filter({ hasText: 'Unsaved changes' })).toBeVisible();
  await page.getByRole('button', { name: 'All settings' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('You have unsaved changes on this page.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Keep editing' }).click();
  await expect(input).toHaveValue('2048');
  await page.getByRole('button', { name: 'All settings' }).click();
  await dialog.getByRole('button', { name: 'Discard and continue' }).click();
  await expect(page.getByRole('navigation', { name: 'Settings sections' })).toBeVisible();
  await expect(page.locator('.rio-settings__body')).toHaveCount(0);
});

test('desktop settings keep the list beside the content', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize(DESKTOP);
  await signIn(page);
  await visit(page, `${base()}/settings`);
  await expect(page.getByRole('navigation', { name: 'Settings sections' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Appearance', level: 1 })).toBeVisible();
  await expect(page.getByRole('button', { name: 'All settings' })).toHaveCount(0);
});

test('phone titles, search placeholder, Rio history, and label spacing fit their boxes', async ({ page }) => {
  test.setTimeout(180_000);
  await signIn(page);
  const database = await createDatabase(page, 'A million records', [
    { name: 'Records', fields: [{ name: 'Name', type: 'text' }], records: [{ Name: 'One' }] },
  ]);
  const longName = 'An exceptionally long database name that keeps going well past two lines of display text';
  const long = await createDatabase(page, longName, [
    { name: 'Records', fields: [{ name: 'Name', type: 'text' }] },
  ]);
  const dashboard = dashboardId();
  await runCommands(page, database.id, [
    {
      kind: 'dashboard.create',
      dashboard: {
        id: dashboard,
        name: 'Quarterly performance overview',
        config: {
          tiles: [
            {
              id: 'tileCount00001',
              kind: 'number',
              title: 'Records',
              place: { x: 0, y: 0, w: 4, h: 2 },
              source: { tableId: database.tables.Records!.id },
              value: { fn: 'count' },
            },
          ],
        },
      },
    },
  ]);
  const conversations = Array.from({ length: 11 }, (_, index) => ({
    id: `conversation-${index}`,
    title: index === 0 ? '' : `Planning reference material ${index}`,
    createdAt: '2026-10-01T12:00:00Z',
    updatedAt: '2026-10-01T12:00:00Z',
  }));
  await page.route('**/api/rio/status', (route) =>
    route.fulfill({
      json: {
        enabled: true,
        paused: false,
        tiers: ['everyday', 'power'],
        autonomy: 'previewBig',
        diagnose: true,
        routines: true,
        routineRunLimitUsd: 1,
      },
    }),
  );
  await page.route('**/api/rio/conversations', (route) => route.fulfill({ json: conversations }));
  await page.route('**/api/rio/active-conversation', (route) =>
    route.fulfill({ json: { conversation: conversations[0], messages: [] } }),
  );
  await page.route('**/api/ai/footprint/mine', (route) =>
    route.fulfill({
      json: {
        used: true,
        month: '2026-10-01',
        calls: 1,
        estimatedCalls: 0,
        pricedCalls: 1,
        costUsd: 12.34,
        energyWh: { min: 0.1, max: 0.1 },
        gwpG: { min: 0.06, max: 0.06 },
        byFeature: [],
      },
    }),
  );

  for (const scheme of ['grove', 'night-grove']) {
    await useTheme(page, 'nature', scheme);
    await page.setViewportSize(PHONE);

    // The page title steps down one size and reads whole; a longer name takes two lines, no more.
    const table = database.tables.Records!;
    await visit(page, `${base()}/${database.id}/${table.id}/${table.viewId}`);
    const title = page.locator('.rio-db-header__name h1');
    await expect(title).toBeVisible();
    const short = await page.evaluate(() => {
      const element = document.querySelector('.rio-db-header__name .rio-button__content')!;
      const style = getComputedStyle(element);
      return { fontSize: style.fontSize, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth };
    });
    expect(short.fontSize).toBe('24px');
    expect(short.scrollWidth).toBeLessThanOrEqual(short.clientWidth + 1);
    // The header's icon buttons keep their size and spacing beside the title.
    const action = page.locator('.rio-db-header__actions button:visible').first();
    const actionBox = (await action.boundingBox())!;
    expect(actionBox.width).toBeGreaterThanOrEqual(44);
    const longTable = long.tables.Records!;
    await visit(page, `${base()}/${long.id}/${longTable.id}/${longTable.viewId}`);
    const longLines = await page.evaluate(() => {
      const element = document.querySelector('.rio-db-header__name .rio-button__content')!;
      const style = getComputedStyle(element);
      const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2;
      // A clamped box hides its extra lines; the visible height says how many remain.
      return Math.round(element.clientHeight / lineHeight);
    });
    expect(longLines).toBe(2);

    // The dashboard name gets the same treatment one step further down the scale.
    await visit(page, `${base()}/${database.id}/dashboards/${dashboard}`);
    const dashboardTitle = await page.evaluate(() => {
      const element = document.querySelector('.rio-dashboard__title')!;
      const style = getComputedStyle(element);
      return {
        fontSize: style.fontSize,
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      };
    });
    expect(dashboardTitle.fontSize).toBe('14px');
    expect(dashboardTitle.scrollWidth).toBeLessThanOrEqual(dashboardTitle.clientWidth + 1);

    // The search placeholder fits the field; the full text is its accessible name, not a description.
    await page.keyboard.press('ControlOrMeta+k');
    const paletteInput = page.locator('.rio-palette input');
    await expect(paletteInput).toBeVisible();
    const palette = await page.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>('.rio-palette input')!;
      const style = getComputedStyle(input);
      const context = document.createElement('canvas').getContext('2d')!;
      context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const describedBy = input.getAttribute('aria-describedby');
      return {
        inputWidth: input.clientWidth,
        placeholderWidth: context.measureText(input.placeholder).width,
        name: input.getAttribute('aria-label'),
        description: describedBy ? document.getElementById(describedBy)?.textContent : null,
      };
    });
    expect(palette.placeholderWidth).toBeLessThanOrEqual(palette.inputWidth);
    expect(palette.name).toBe('Search databases, tables, views, and commands');
    // A description repeating the name would be announced twice; there is none.
    expect(palette.description).toBeNull();
    await page.keyboard.press('Escape');

    // Rio's history stays an icon-only button in the tight header, named and tooltipped.
    await page.locator('.rio-assistant__trigger button').click();
    const panel = page.locator('.rio-assistant__panel');
    await expect(panel).toBeVisible();
    const history = panel.getByRole('button', { name: 'Past conversations', exact: true });
    await expect(history).toBeVisible();
    expect(await history.textContent()).toBe('');
    await expect(history).toHaveAttribute('data-tooltip', 'Past conversations');
    await history.click();
    await expect(page.getByRole('menuitem', { name: 'New conversation', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await panel.getByRole('button', { name: 'Close Rio' }).click();

    // Labels keep the house minimum of air above their controls.  Boxes sit on fractional pixels, and
    // subtracting them can land a hair under the real gap: Firefox measured an exact 8-pixel gap as
    // 7.99998.  Rounding to a 64th of a pixel removes that error and still fails a gap that is short by
    // one layout unit (a 60th of a pixel in Firefox).
    const roundToLayoutUnit = (distance: number) => Math.round(distance * 64) / 64;
    await visit(page, `${base()}/settings/appearance`);
    // The page shows a spinner while it loads the theme list, which visit() does not wait for.
    await expect(page.getByRole('combobox', { name: 'Theme', exact: true })).toBeVisible();
    const themeGap = await page.evaluate(() => {
      const combobox = [...document.querySelectorAll('.rio-combobox')].find((node) =>
        node.querySelector('.rio-label')?.textContent?.includes('Theme'),
      )!;
      const label = combobox.querySelector('.rio-label')!;
      const group = combobox.querySelector('.rio-combobox__group')!;
      return group.getBoundingClientRect().top - label.getBoundingClientRect().bottom;
    });
    expect(roundToLayoutUnit(themeGap)).toBeGreaterThanOrEqual(8);
    await visit(page, `${base()}/settings/sources?source=new`);
    await expect(page.locator('.rio-filterable-list .rio-field__control').first()).toBeVisible();
    const filterGap = await page.evaluate(() => {
      const field = document.querySelector('.rio-filterable-list .rio-field')!;
      const label = field.querySelector('.rio-field__label')!;
      const control = field.querySelector('.rio-field__control')!;
      return control.getBoundingClientRect().top - label.getBoundingClientRect().bottom;
    });
    expect(roundToLayoutUnit(filterGap)).toBeGreaterThanOrEqual(8);
  }

  // Desktop keeps the display-size title and the full placeholder.
  await page.setViewportSize(DESKTOP);
  const table = database.tables.Records!;
  await visit(page, `${base()}/${database.id}/${table.id}/${table.viewId}`);
  expect(
    await page.evaluate(() => getComputedStyle(document.querySelector('.rio-db-header__name h1')!).fontSize),
  ).toBe('32px');
  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.locator('.rio-palette input')).toHaveAttribute(
    'placeholder',
    'Search databases, tables, views, and commands',
  );
});

test('opening an administration list item and going back stays in administration', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize(PHONE);
  await signIn(page);
  await visit(page, `${base()}/admin`);
  await page.getByRole('link', { name: 'File uploads', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'File uploads', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'All settings' }).click();
  await expect(page).toHaveURL(/\/admin$/);
});

test('keyboard navigation transfers focus into the opened section', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize(PHONE);
  await signIn(page);
  await visit(page, `${base()}/settings`);
  const link = page.getByRole('link', { name: 'Appearance', exact: true });
  await link.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Appearance', level: 1 })).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() =>
        Boolean(document.activeElement?.closest('.rio-settings__back, .rio-settings__body')),
      ),
    )
    .toBe(true);
});

test('keyboard navigation restores focus to the section link on return', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize(PHONE);
  await signIn(page);
  await visit(page, `${base()}/settings`);
  const link = page.getByRole('link', { name: 'Appearance', exact: true });
  await link.focus();
  await page.keyboard.press('Enter');
  const back = page.getByRole('button', { name: 'All settings' });
  await back.focus();
  await page.keyboard.press('Enter');
  await expect(link).toBeFocused();
});

test('the only way back to the settings list has a full touch target', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize(PHONE);
  await signIn(page);
  await visit(page, `${base()}/settings/appearance`);
  const back = page.getByRole('button', { name: 'All settings' });
  await expect(back).toBeVisible();
  const bounds = (await back.boundingBox())!;
  expect(Math.min(bounds.width, bounds.height)).toBeGreaterThanOrEqual(44);
});

test('an unbroken database name can use both lines on a phone', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize(PHONE);
  await signIn(page);
  const name = 'QuarterlyOperations'.repeat(4);
  const database = await createDatabase(page, name, [
    { name: 'Records', fields: [{ name: 'Name', type: 'text' }] },
  ]);
  const table = database.tables.Records!;
  await visit(page, `${base()}/${database.id}/${table.id}/${table.viewId}`);
  const title = page.locator('.rio-db-header__name .rio-button__content');
  await expect(title).toHaveText(name);
  const lines = await title.evaluate((element) => {
    const style = getComputedStyle(element);
    const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2;
    return Math.round(element.clientHeight / lineHeight);
  });
  expect(lines).toBe(2);
});

test('help under a setting keeps its own line spacing and a gap above and below', async ({ page }) => {
  await signIn(page);
  await visit(page, `${base()}/settings/files`);
  const original = await page.evaluate(() => ({
    theme: document.documentElement.dataset.theme ?? '',
    scheme: document.documentElement.dataset.scheme ?? '',
  }));
  // Boho's body lines are 1.55 times its type, which made the small help under a setting read
  // double-spaced while it took its line height from the setting.
  await useTheme(page, 'boho', 'eucalyptus');
  try {
    // Boxes sit on fractional pixels, so distances are rounded to a 64th of a pixel before comparing.
    const roundToLayoutUnit = (distance: number) => Math.round(distance * 64) / 64;
    for (const viewport of [PHONE, DESKTOP]) {
      await page.setViewportSize(viewport);
      await visit(page, `${base()}/settings/files`);
      await expect(page.locator('html[data-theme="boho"]')).toHaveCount(1);
      await expect(page.getByRole('button', { name: 'Files from outside the organization' })).toBeVisible();
      const help = await page.locator('#file-checks .rio-setting > .rio-text').evaluateAll((elements) =>
        elements.map((element) => {
          const box = element.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(element);
          const tops = [
            ...new Set([...range.getClientRects()].map((rect) => Math.round(rect.top * 64) / 64)),
          ].sort((a, b) => a - b);
          const next = element.closest('.rio-setting')!.nextElementSibling?.getBoundingClientRect();
          return {
            text: element.textContent!.slice(0, 24),
            lineHeight: parseFloat(getComputedStyle(element).lineHeight),
            pitch: tops.length > 1 ? tops[1]! - tops[0]! : null,
            above: box.top - element.previousElementSibling!.getBoundingClientRect().bottom,
            below: next ? next.top - box.bottom : null,
          };
        }),
      );
      expect(help).toHaveLength(2);
      if (viewport === PHONE) expect(help.some((line) => line.pitch !== null)).toBe(true);
      for (const line of help) {
        const where = `${line.text} at ${viewport.width}`;
        if (line.pitch !== null) expect(line.pitch, where).toBeLessThanOrEqual(line.lineHeight + 0.5);
        expect(roundToLayoutUnit(line.above), where).toBeGreaterThanOrEqual(8);
        if (line.below !== null) expect(roundToLayoutUnit(line.below), where).toBeGreaterThanOrEqual(8);
      }
      await expect(page.locator('body')).toHaveJSProperty('scrollWidth', viewport.width);
    }
  } finally {
    if (original.theme) await useTheme(page, original.theme, original.scheme);
  }
});

test('file checks end a section gap above virus scanning', async ({ page }) => {
  await signIn(page);
  for (const viewport of [PHONE, DESKTOP]) {
    await page.setViewportSize(viewport);
    await visit(page, `${base()}/settings/files`);
    await expect(page.getByRole('button', { name: 'Files from outside the organization' })).toBeVisible();
    // File checks sit inside the virus scanning section, whose own gap is meant for a heading and its text.
    const gap = await page.locator('#file-checks').evaluate((element) => {
      const next = element.nextElementSibling!;
      return {
        next: next.textContent!.slice(0, 24),
        distance:
          Math.round((next.getBoundingClientRect().top - element.getBoundingClientRect().bottom) * 64) / 64,
      };
    });
    expect(gap.next).toBe('Virus scanning');
    expect(gap.distance, `at ${viewport.width}`).toBeGreaterThanOrEqual(16);
  }
});
