import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from '../accessibility';
import { base } from '../base';
import { asOwner, captureOwnerTheme, signIn } from '../helpers';

const themes = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '../../../themes/index.json'), 'utf8'),
) as { themes: Array<{ id: string; defaultScheme: string }> };

test.use({ serviceWorkers: 'block' });

let restoreOwnerTheme: (() => Promise<void>) | undefined;
test.afterEach(async () => {
  const restore = restoreOwnerTheme;
  restoreOwnerTheme = undefined;
  await restore?.();
});

test('the picker previews only the chosen style and renamed gallery URLs still open', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  restoreOwnerTheme = await captureOwnerTheme(page);
  await asOwner(page, 'PATCH', '/api/me/preferences', { theme: 'nature', scheme: 'grove' });
  // A page starts in the theme its browser saw last, so let this one see the new theme first.
  await page.goto(`${base()}/settings/appearance`);
  await expect(page.locator('html')).toHaveAttribute('data-scheme', 'grove');
  const styles = new Set<string>();
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    const style = path.match(/^\/themes\/([^/]+)\/(?:theme\.css|.*\.woff2)$/)?.[1];
    if (style) styles.add(style);
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base()}/settings/appearance?lang=en-XB`);
  const preview = page.frameLocator('.rio-theme-preview');
  await expect(preview.locator('html')).toHaveAttribute('data-scheme', 'grove');
  await expect(preview.locator('.rio-heading')).toBeVisible();
  expect([...styles]).toEqual(['nature']);

  const combo = page.locator('[data-anchor="settings.appearance.theme"]').getByRole('combobox');
  await combo.focus();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('Bauhaus');
  await expect(page.getByRole('option', { name: 'Bauhaus', exact: true })).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  const specimen = preview.locator('html');
  await expect(specimen).toHaveAttribute('data-theme', 'bauhaus');
  await expect(specimen).toHaveAttribute('dir', 'rtl');
  await expect(preview.locator('.rio-button')).toBeVisible();
  await expect(preview.locator('.rio-button')).toHaveCSS('border-radius', '0px');
  expect([...styles].sort()).toEqual(['bauhaus', 'nature']);
  expect(await specimen.evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(
    Math.ceil((await page.locator('.rio-theme-preview').boundingBox())!.width),
  );

  for (const [query, id, scheme] of [
    ['theme=industrial-retrofuturism&scheme=red', 'industrial', 'red'],
    ['theme=retro-neo-future&mode=crt', 'retro-neon-future', 'phosphor-crt'],
  ] as const) {
    await page.goto(`${base()}/gallery?${query}`);
    await expect(page.locator('html')).toHaveAttribute('data-theme', id);
    await expect(page.locator('html')).toHaveAttribute('data-scheme', scheme);
    await expect(page.locator('.rio-gallery__controls select').first()).toHaveValue(id);
  }
});

for (const theme of themes.themes) {
  test(`${theme.id} loads its fonts and keeps phone headings within the screen`, async ({ page }) => {
    test.setTimeout(60_000);
    const failed: string[] = [];
    page.on('requestfailed', (request) => {
      if (request.resourceType() === 'font') failed.push(request.url());
    });
    page.on('response', (response) => {
      if (response.request().resourceType() === 'font' && !response.ok()) failed.push(response.url());
    });
    await signIn(page);
    restoreOwnerTheme = await captureOwnerTheme(page);
    await asOwner(page, 'PATCH', '/api/me/preferences', {
      theme: theme.id,
      scheme: theme.defaultScheme,
    });
    await page.goto(`${base()}/gallery?theme=${theme.id}&scheme=${theme.defaultScheme}`);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme.id);
    const fonts = await page.evaluate(async () => {
      await document.fonts.ready;
      const families = [...new Set([...document.fonts].map((font) => font.family))];
      const loaded = [];
      for (const family of families) {
        const quotedFamily = JSON.stringify(family.replace(/^['"]|['"]$/g, ''));
        const faces = await document.fonts.load(`400 24px ${quotedFamily}`, 'Riosoma Library Workspace');
        loaded.push({ family, loaded: faces.length > 0 && faces.every((font) => font.status === 'loaded') });
      }
      return loaded;
    });
    expect(fonts.filter((font) => !font.loaded)).toEqual([]);
    expect(failed).toEqual([]);

    await page.setViewportSize({ width: 375, height: 812 });
    for (const screen of ['/', '/settings/appearance']) {
      await page.goto(`${base()}${screen}`);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme.id);
      await page.evaluate(() => document.fonts.ready);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
      const heading = page.getByRole('heading', { level: 1 }).first();
      await expect(heading).toBeVisible();
      const dimensions = await heading.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const box = range.getBoundingClientRect();
        // A font's glyph box can exceed its line box. Client rectangles identify wrapped lines.
        return {
          left: box.left,
          right: box.right,
          lines: range.getClientRects().length,
        };
      });
      expect(dimensions.left).toBeGreaterThanOrEqual(0);
      expect(dimensions.right).toBeLessThanOrEqual(375);
      expect(dimensions.lines).toBe(1);
    }
  });
}
