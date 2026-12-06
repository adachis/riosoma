import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { base } from '../base';
import { asOwner, captureOwnerTheme, signIn, visit } from '../helpers';

const { themes } = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '../../../themes/index.json'), 'utf8'),
) as { themes: Array<{ id: string; defaultScheme: string }> };
const viewports = [
  { width: 390, height: 844 },
  { width: 1440, height: 1000 },
] as const;

let restoreOwnerTheme: (() => Promise<void>) | undefined;

test.use({ serviceWorkers: 'block', reducedMotion: 'reduce' });

test.afterEach(async () => {
  await restoreOwnerTheme?.();
  restoreOwnerTheme = undefined;
});

test('the settings save bar uses system button text in every theme', async ({ page }) => {
  await page.setViewportSize(viewports[0]);
  await page.emulateMedia({ forcedColors: 'active' });
  await signIn(page);
  restoreOwnerTheme = await captureOwnerTheme(page);
  await visit(page, `${base()}/settings/language?lang=en-US`);
  expect(await page.evaluate(() => matchMedia('(forced-colors: active)').matches)).toBe(true);

  const bar = page.getByRole('region', { name: 'Save changes', exact: true });
  const save = bar.getByRole('button', { name: 'Save', exact: true });
  const discard = bar.getByRole('button', { name: 'Discard', exact: true });
  const spanish = page.getByRole('radio', { name: 'Español', exact: true });
  const otherLanguage = (await spanish.isChecked())
    ? page.getByRole('radio', { name: 'English (US)', exact: true })
    : spanish;
  const { csrfToken } = await asOwner<{ csrfToken: string }>(page, 'GET', '/api/auth/session');

  for (const { id, defaultScheme } of themes) {
    const check = expect.configure({ soft: true });
    const response = await page.request.patch(`${base()}/api/me/preferences`, {
      headers: { 'x-csrf-token': csrfToken },
      data: { theme: id, scheme: defaultScheme, mode: 'default' },
    });
    expect(response.ok(), `Change the theme to ${id}`).toBe(true);
    // Refresh the session in place so the settings page applies the stored theme.
    await page.evaluate(() => window.dispatchEvent(new Event('organizationChanged')));
    await page
      .locator(`html[data-theme="${id}"][data-scheme="${defaultScheme}"]`)
      .waitFor({ state: 'attached' });
    await otherLanguage.press('Space');
    await expect(save).toBeEnabled();

    const startAtPhone = page.viewportSize()?.width === viewports[0].width;
    for (const viewport of startAtPhone ? viewports : [viewports[1], viewports[0]]) {
      if (page.viewportSize()?.width !== viewport.width) await page.setViewportSize(viewport);
      const { buttonText, labels } = await bar.evaluate(async (element) => {
        await document.fonts.ready;
        const probe = document.createElement('span');
        probe.style.color = 'ButtonText';
        probe.hidden = true;
        element.append(probe);
        const buttonText = getComputedStyle(probe).color;
        probe.remove();
        const labels = Object.fromEntries(
          Array.from(element.querySelectorAll('.rio-button__content'), (label) => [
            label.textContent?.trim() ?? '',
            { color: getComputedStyle(label).color, disabled: label.closest('button')?.disabled },
          ]),
        );
        return { buttonText, labels };
      });
      for (const label of ['Save', 'Discard']) {
        check(labels[label], `${id} / ${defaultScheme} at ${viewport.width}px, ${label}`).toEqual({
          color: buttonText,
          disabled: false,
        });
      }
    }
    await discard.press('Enter');
  }
});
