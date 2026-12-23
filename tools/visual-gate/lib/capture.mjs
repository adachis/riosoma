import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const VIEWPORT = { width: 1280, height: 720 };

const FREEZE_CSS =
  '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important;scroll-behavior:auto!important}';

// Web fonts that nothing has asked for yet are loaded late, and a screenshot
// taken in between shows fallback glyphs in one run and the real font in the
// next.  Load every declared face, wait for layout to catch up, then wait for
// the network again.
export async function settle(page) {
  // Content can render after the first load and ask for new font faces, so repeat until the page
  // reports the same face states and the same size on two checks in a row.
  let previous = '';
  let stable = 0;
  for (let round = 0; round < 20 && stable < 2; round++) {
    const signature = await page.evaluate(async () => {
      const faces = document.fonts ? [...document.fonts] : [];
      await Promise.race([
        Promise.all(faces.map((f) => f.load().catch(() => {}))),
        new Promise((r) => setTimeout(r, 8000)),
      ]);
      if (document.fonts) await document.fonts.ready;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const states = {};
      for (const f of faces) states[f.status] = (states[f.status] || 0) + 1;
      const e = document.documentElement;
      return JSON.stringify([states, e.scrollWidth, e.scrollHeight, document.body.innerText.length]);
    });
    stable = signature === previous ? stable + 1 : 0;
    previous = signature;
    if (stable < 2) await page.waitForTimeout(250);
  }
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
}

/** Make the page repeatable: no animation, noise hidden (layout kept), fonts and network settled. */
export async function freezePage(page, maskSelectors = [], settleMs = 250) {
  // A constructable stylesheet is not blocked by a strict style-src policy, unlike an injected <style>.
  const css = FREEZE_CSS + maskSelectors.map((s) => `${s}{visibility:hidden!important}`).join('\n');
  await page.evaluate((text) => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(text);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  }, css);
  await settle(page);
  await page.waitForTimeout(settleMs ?? 250);
}

/** Take the gate's screenshot of the current page. */
export function shoot(page) {
  return page.screenshot({ type: 'png', animations: 'disabled', fullPage: false });
}

/**
 * Capture every screen in the config at 1280x720 and write <outDir>/<id>.png.
 * Noise handling here is mechanical: the clock is fixed, animation is off,
 * and `noise.maskSelectors` (plus per-screen `mask`) are hidden but keep their
 * layout, so masked text never moves anything.
 */
export async function captureScreens(browser, config, baseUrl, outDir) {
  const viewport = config.viewport || VIEWPORT;
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
    reducedMotion: 'reduce',
    colorScheme: 'light',
    locale: 'en-US',
    timezoneId: 'UTC',
    ...(config.contextOptions || {}),
  });
  try {
    let setup = null;
    if (config.setupModule) {
      const mod = await import(pathToFileURL(resolve(config.configDir || '.', config.setupModule)).href);
      setup = mod.default || mod.setup;
    }
    await mkdir(outDir, { recursive: true });
    const files = {};
    for (const screen of config.screens) {
      const page = await context.newPage();
      try {
        await page.clock.setFixedTime(new Date(config.fixedTime || '2026-01-15T12:00:00Z'));
        if (setup) await setup({ page, context, baseUrl, screen, config });
        const target = /^https?:/.test(screen.path) ? screen.path : new URL(screen.path, baseUrl).href;
        await page.goto(target, { waitUntil: 'load' });
        for (const step of screen.steps || []) {
          if (step.click) await page.click(step.click);
          else if (step.fill) await page.fill(step.fill[0], step.fill[1]);
          else if (step.press) await page.keyboard.press(step.press);
          else if (step.wait) await page.waitForSelector(step.wait);
        }
        if (screen.waitFor) await page.waitForSelector(screen.waitFor, { timeout: 15000 });
        await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
        await freezePage(page, [...(config.noise?.maskSelectors || []), ...(screen.mask || [])], config.settleMs);
        const file = join(outDir, `${screen.id}.png`);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, await shoot(page));
        files[screen.id] = file;
      } finally {
        await page.close();
      }
    }
    return files;
  } finally {
    await context.close();
  }
}
