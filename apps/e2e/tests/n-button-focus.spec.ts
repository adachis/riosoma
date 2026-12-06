import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '../accessibility';
import { base } from '../base';
import { signIn } from '../helpers';

test('primary buttons retain keyboard focus while hovered and pressed', async ({ page }) => {
  await signIn(page);
  await page.goto(`${base()}/sign-in`);
  const button = page.getByRole('button', { name: 'Sign in', exact: true });
  await page.getByLabel('Password', { exact: true }).focus();
  await page.keyboard.press('Tab');
  await button.focus();
  await expect(button).toBeFocused();
  await expect(button).toHaveAttribute('data-focus-visible');
  const focusRing = await button.evaluate((element) =>
    getComputedStyle(element).getPropertyValue('--rio-focus-ring').trim(),
  );
  expect(focusRing).not.toBe('');
  // The pointer may still sit where the previous sign-in button was before navigation.
  // Enter the hydrated button so Firefox delivers the hover event as a new interaction.
  await page.mouse.move(0, 0);
  await button.hover();
  await expect(button).toHaveAttribute('data-hovered');
  const hasFocusRing = () =>
    button.evaluate((element) => {
      const style = getComputedStyle(element);
      return (
        style.outlineStyle !== 'none' ||
        style.boxShadow.replace(/rgba?\([^)]*\)/g, 'color').split(',').length > 1
      );
    });
  expect(await hasFocusRing()).toBe(true);
  // Keyboard pressing retains focus visibility, without submitting the form until key release.
  await page.keyboard.down('Space');
  try {
    await expect(button).toHaveAttribute('data-pressed');
    expect(await hasFocusRing()).toBe(true);
  } finally {
    await page.keyboard.up('Space');
  }
});

test.describe('phone header controls', () => {
  test.use({ serviceWorkers: 'block' });

  test('keeps every control in reach with a long usage summary', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.route('**/api/ai/footprint/mine', (route) =>
      route.fulfill({
        json: {
          used: true,
          month: `${new Date().toISOString().slice(0, 7)}-01`,
          calls: 12,
          estimatedCalls: 12,
          pricedCalls: 12,
          costUsd: 0.42,
          energyWh: { min: 5.3, max: 12.6 },
          gwpG: { min: 2.5, max: 6 },
          byFeature: [],
        },
      }),
    );
    await signIn(page);
    const header = page.getByRole('banner');
    // AI spending is shown in Rio's panel, so the app's header carries no usage control.
    await expect(header.getByRole('button', { name: /^Your AI use this month:/ })).toHaveCount(0);
    for (const button of await header.getByRole('button').all()) {
      await expect(button).toBeInViewport({ ratio: 1 });
    }
    await expect(page.locator('body')).toHaveJSProperty('scrollWidth', 375);
    await header.getByRole('button', { name: 'AI: Ask Rio', exact: true }).click();
    const panel = page.locator('.rio-assistant__panel');
    await expect(panel.getByRole('textbox', { name: 'Ask Rio anything about your data' })).toBeVisible();
    const usage = panel.getByRole('button', { name: /^Your AI use this month:/ });
    await expect(usage).toBeVisible();
    for (const button of await panel.locator('.rio-assistant__header').getByRole('button').all()) {
      await expect(button).toBeInViewport({ ratio: 1 });
    }
    await expect(page.locator('body')).toHaveJSProperty('scrollWidth', 375);
    await usage.click();
    const details = page.getByRole('dialog', { name: 'Your AI use this month', exact: true });
    await expect(details).toBeVisible();
    await expect(details).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Escape');
    await expect(details).toHaveCount(0);
    await panel.getByRole('button', { name: 'Close Rio', exact: true }).click();
  });
});

test('selected tabs keep a visible high-contrast focus indicator across all themes', async ({ page }) => {
  const root = path.resolve(import.meta.dirname, '../../..');
  const index = JSON.parse(fs.readFileSync(path.join(root, 'themes/index.json'), 'utf8')) as {
    themes: Array<{ id: string }>;
  };
  const baseCss = fs.readFileSync(path.join(root, 'packages/tokens/src/base.css'), 'utf8');
  const tabsCss = fs.readFileSync(path.join(root, 'packages/ui/src/Tabs.css'), 'utf8');

  type Rgba = [number, number, number, number];
  const luminance = ([r, g, b]: Rgba) => {
    const channel = (value: number) => {
      const normalized = value / 255;
      return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  };
  const parseRgb = (cssColor: string): Rgba => {
    const match = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(cssColor);
    if (!match) throw new Error(`Unparsed CSS color: ${cssColor}`);
    return [
      Number(match[1]),
      Number(match[2]),
      Number(match[3]),
      match[4] !== undefined ? Number(match[4]) : 1,
    ];
  };
  const contrast = (a: Rgba, b: Rgba) => {
    const l1 = luminance(a);
    const l2 = luminance(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };

  for (const theme of index.themes) {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(root, `themes/${theme.id}/theme.json`), 'utf8'),
    ) as { schemes: Array<{ id: string }> };
    const themeCss = fs
      .readFileSync(path.join(root, `themes/${theme.id}/theme.css`), 'utf8')
      .replace(/@font-face\s*\{[^}]*\}/g, '');

    await page.setContent(`<!doctype html><html><style>${baseCss}\n${themeCss}\n${tabsCss}</style>
      <body>
        <div id="bg-probe" style="background:var(--rio-bg)"></div>
        <div id="surface-probe" style="background:var(--rio-surface)"></div>
        <div class="rio-tab-list" data-orientation="horizontal" role="tablist"></div>
        <template id="selected-tab">
          <div class="rio-tab" role="tab" aria-selected="true" data-selected tabindex="0">
            Details <span class="rio-tab__indicator"></span>
          </div>
        </template>
      </body></html>`);

    const measurements = await page.evaluate(
      ({ themeId, schemes }) => {
        const rootEl = document.documentElement;
        rootEl.dataset.theme = themeId;
        rootEl.dataset.themeSkin = 'mos';
        const list = document.querySelector('.rio-tab-list')!;
        const template = document.querySelector<HTMLTemplateElement>('#selected-tab')!;
        const background = document.getElementById('bg-probe')!;
        const surface = document.getElementById('surface-probe')!;
        return schemes.map(({ id: schemeId }) => {
          rootEl.dataset.scheme = schemeId;
          // A fresh tab starts in this scheme without transitioning from the previous palette.
          const tab = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
          list.replaceChildren(tab);
          const beforeShadow = getComputedStyle(tab).boxShadow;
          tab.focus();
          tab.setAttribute('data-focus-visible', '');
          const after = getComputedStyle(tab);
          return {
            schemeId,
            bg: getComputedStyle(background).backgroundColor,
            surface: getComputedStyle(surface).backgroundColor,
            fill: after.backgroundColor,
            outlineColor: after.outlineColor,
            outlineWidth: parseFloat(after.outlineWidth),
            outlineOffset: parseFloat(after.outlineOffset),
            sameShadow: beforeShadow === after.boxShadow,
            afterShadow: after.boxShadow,
          };
        });
      },
      { themeId: theme.id, schemes: manifest.schemes },
    );

    for (const measurement of measurements) {
      const bg = parseRgb(measurement.bg);
      const surface = parseRgb(measurement.surface);
      const fill = parseRgb(measurement.fill);
      const outline = parseRgb(measurement.outlineColor);

      const scheme = `${theme.id}/${measurement.schemeId}`;
      expect(contrast(outline, bg), `${scheme} focus outline vs bg`).toBeGreaterThanOrEqual(3);
      expect(contrast(outline, surface), `${scheme} focus outline vs surface`).toBeGreaterThanOrEqual(3);

      if (fill[3] > 0) {
        if (measurement.outlineOffset <= 0) {
          expect(
            contrast(outline, fill),
            `${scheme} inset focus outline vs opaque fill`,
          ).toBeGreaterThanOrEqual(3);
        } else {
          expect(measurement.sameShadow, `${scheme} should pair outward outline with gap halo`).toBe(false);
          expect(contrast(bg, fill), `${scheme} halo vs opaque fill`).toBeGreaterThanOrEqual(3);
        }
      }
    }
  }
});
