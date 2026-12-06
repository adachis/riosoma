import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { base } from '../base';
import { asOwner, captureOwnerTheme, OWNER, signIn, visit } from '../helpers';

const { themes } = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '../../../themes/index.json'), 'utf8'),
) as { themes: Array<{ id: string; defaultScheme: string }> };
const viewports = [
  { width: 390, height: 844 },
  { width: 1440, height: 1000 },
] as const;
const errorMessage = '1 address isn’t valid.';
const logo = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 50"><path d="M0 5 H195 V45 H0 Z"/></svg>',
);

let restoreOwnerTheme: (() => Promise<void>) | undefined;

test.use({ serviceWorkers: 'block', reducedMotion: 'reduce' });

test.beforeEach(async ({ page }) => {
  await page.setViewportSize(viewports[0]);
  await page.emulateMedia({ forcedColors: 'active' });
  await signIn(page);
  restoreOwnerTheme = await captureOwnerTheme(page);
  expect(await page.evaluate(() => matchMedia('(forced-colors: active)').matches)).toBe(true);
});

test.afterEach(async () => {
  await restoreOwnerTheme?.();
  restoreOwnerTheme = undefined;
});

async function checkThemes(page: Page, verify: (check: typeof expect, label: string) => Promise<void>) {
  // Every theme at two sizes takes 19 seconds in Firefox and more than 30 in WebKit, past the default timeout.
  test.setTimeout(90_000);
  const { csrfToken } = await asOwner<{ csrfToken: string }>(page, 'GET', '/api/auth/session');
  for (const { id, defaultScheme } of themes) {
    const check = expect.configure({ soft: true });
    const response = await page.request.patch(`${base()}/api/me/preferences`, {
      headers: { 'x-csrf-token': csrfToken },
      data: { theme: id, scheme: defaultScheme, mode: 'default' },
    });
    expect(response.ok(), `Change the theme to ${id}`).toBe(true);
    await page.evaluate(() => window.dispatchEvent(new Event('organizationChanged')));
    await page
      .locator(`html[data-theme="${id}"][data-scheme="${defaultScheme}"]`)
      .waitFor({ state: 'attached' });

    const atPhone = page.viewportSize()?.width === viewports[0].width;
    for (const viewport of atPhone ? viewports : viewports.toReversed()) {
      if (page.viewportSize()?.width !== viewport.width) await page.setViewportSize(viewport);
      await verify(check, `${id} / ${defaultScheme} at ${viewport.width}px`);
    }
  }
}

test('field validation errors use CanvasText in every theme', async ({ page }) => {
  await visit(page, `${base()}/settings/people?lang=en-US`);
  const input = page.getByRole('textbox', { name: 'Email addresses', exact: true });
  await input.fill('invalid-address');
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await expect(input).toHaveAccessibleDescription(errorMessage);
  const error = page.locator('.rio-field-error').filter({ hasText: errorMessage });
  await expect(error).toBeVisible();

  await checkThemes(page, async (check, label) => {
    const { color, canvasText } = await error.evaluate((element) => {
      const probe = document.createElement('span');
      probe.style.color = 'CanvasText';
      probe.hidden = true;
      element.append(probe);
      const canvasText = getComputedStyle(probe).color;
      probe.remove();
      return { color: getComputedStyle(element).color, canvasText };
    });
    check(color, `${label}, field error`).toBe(canvasText);
  });
});

test('both organization logo previews use system colors in every theme', async ({ page }) => {
  await visit(page, `${base()}/admin/organization/organization-appearance/logo?lang=en-US`);
  await page.getByLabel('Upload a logo', { exact: true }).setInputFiles({
    name: 'logo.svg',
    mimeType: 'image/svg+xml',
    buffer: logo,
  });
  const previews = page.locator('.rio-logo-preview');
  const logos = previews.getByRole('img', { name: OWNER.org, exact: true });
  await expect(logos).toHaveCount(2);
  const logoUrl = `data:image/svg+xml;base64,${logo.toString('base64')}`;

  await checkThemes(page, async (check, label) => {
    const readings = await previews.evaluateAll(
      (elements, logoUrl) =>
        elements.map((element) => {
          const caption = element.querySelector('p')!;
          const mask = element.querySelector('.rio-org-logo__mask');
          const size = mask?.getBoundingClientRect();
          const probe = document.createElement('span');
          probe.style.color = 'CanvasText';
          probe.style.backgroundColor = 'Canvas';
          probe.hidden = true;
          element.append(probe);
          const canvasText = getComputedStyle(probe).color;
          const canvas = getComputedStyle(probe).backgroundColor;
          probe.remove();
          return {
            caption: caption.textContent,
            inverted: element.hasAttribute('data-inverted'),
            color: getComputedStyle(caption).color,
            background: getComputedStyle(element).backgroundColor,
            canvasText,
            canvas,
            maskColor: mask && getComputedStyle(mask).backgroundColor,
            uploadedLogo: mask && getComputedStyle(mask).maskImage.includes(logoUrl),
            logoHasSize: !!size && size.width > 0 && size.height > 0,
          };
        }),
      logoUrl,
    );
    check(
      readings.map(({ caption }) => caption),
      label,
    ).toEqual(['Light surface', 'Dark surface']);
    for (const preview of readings) {
      const name = `${label}, ${preview.caption}${preview.inverted ? ' (inverted)' : ''}`;
      const { color, background, maskColor, uploadedLogo, logoHasSize } = preview;
      check({ color, background, maskColor, uploadedLogo, logoHasSize }, name).toEqual({
        color: preview.canvasText,
        background: preview.canvas,
        maskColor: preview.canvasText,
        uploadedLogo: true,
        logoHasSize: true,
      });
    }
  });
  await expect(logos.first()).toBeVisible();
  await expect(logos.last()).toBeVisible();
});
