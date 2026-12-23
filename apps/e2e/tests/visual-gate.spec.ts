import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from '../accessibility';
import { base } from '../base';
import { signIn, visit } from '../helpers';
import { freezePage, shoot } from '../../../tools/visual-gate/lib/capture.mjs';

/**
 * Screens for the visual gate.  Runs only when P4_SHOTS_DIR is set: CI runs it once on the base
 * branch and once on the pull request, then `tools/visual-gate/p4-gate.mjs compare` reviews the
 * difference.  The screens and the noise table live in tools/visual-gate/visual-gate.config.json.
 */
const out = process.env.P4_SHOTS_DIR;
const config = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '../../../tools/visual-gate/visual-gate.config.json'), 'utf8'),
) as {
  fixedTime: string;
  noise: { maskSelectors: string[] };
  screens: { id: string; path: string; signedIn?: boolean }[];
};

test.use({
  viewport: { width: 1280, height: 720 },
  serviceWorkers: 'block',
  reducedMotion: 'reduce',
  timezoneId: 'UTC',
  locale: 'en-US',
  colorScheme: 'light',
});

test.describe('visual gate screens', () => {
  test.skip(!out, 'P4_SHOTS_DIR is not set');

  for (const screen of config.screens) {
    test(`capture ${screen.id}`, async ({ page }) => {
      await page.clock.setFixedTime(new Date(config.fixedTime));
      // A fresh browser's first render can use different fallback fonts than later ones.  Render
      // the page once and throw it away so before and after runs start from the same state.
      await visit(page, `${base()}/sign-in`);
      await freezePage(page, config.noise.maskSelectors);
      await shoot(page);
      if (screen.signedIn) await signIn(page);
      await visit(page, `${base()}${screen.path}`);
      await freezePage(page, config.noise.maskSelectors);
      mkdirSync(out!, { recursive: true });
      writeFileSync(join(out!, `${screen.id}.png`), await shoot(page));
      expect(page.viewportSize()).toEqual({ width: 1280, height: 720 });
    });
  }
});
