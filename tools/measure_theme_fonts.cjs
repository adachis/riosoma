// Compare the same heading text before and after a font substitution to find width changes.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { gzipSync } = require('node:zlib');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const themes = path.join(root, 'themes');
const index = JSON.parse(fs.readFileSync(path.join(themes, 'index.json'), 'utf8'));

async function measureBudget(browser, fixture, theme) {
  const page = await browser.newPage();
  const fonts = new Set();
  const stylesheet = path.join(themes, theme.css);
  const manifest = JSON.parse(fs.readFileSync(path.join(themes, theme.manifest), 'utf8'));
  page.on('request', (request) => {
    if (request.resourceType() === 'font') fonts.add(fileURLToPath(request.url()));
  });
  try {
    await page.goto(`file://${fixture}`);
    await page.addStyleTag({ url: `file://${stylesheet}` });
    await page.evaluate(async () => {
      const style = getComputedStyle(document.documentElement);
      const families = new Set(['body', 'display', 'mono'].map((role) =>
        style.getPropertyValue(`--rio-font-${role}`).trim()).filter(Boolean));
      // Match the English app's firstPaintTheme() weight and family requests.
      await Promise.all([...families].flatMap((family) =>
        [400, 500, 700].map((weight) => document.fonts.load(`${weight} 1rem ${family}`))));
    });
    const css = gzipSync(fs.readFileSync(stylesheet)).length;
    const referenced = manifest.remoteFonts.reduce((sum, file) =>
      sum + fs.statSync(path.join(path.dirname(stylesheet), file.path)).size, 0);
    const coldFonts = [...fonts].reduce((sum, file) => sum + fs.statSync(file).size, 0);
    return { css, referenced, coldFonts, cold: css + coldFonts };
  } finally {
    await page.close();
  }
}

async function main() {
  const browser = await chromium.launch();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-font-measure-'));
  const fixture = path.join(tmp, 'index.html');
  fs.writeFileSync(fixture, '<!doctype html><html><head></head><body></body></html>');
  const metrics = {};
  try {
    if (process.argv.includes('--budgets')) {
      for (const theme of index.themes) metrics[theme.id] = await measureBudget(browser, fixture, theme);
      const adapters = process.argv.find((arg) => arg.startsWith('--adapters='));
      if (adapters) {
        metrics.sharedAdapters = gzipSync(fs.readFileSync(adapters.slice('--adapters='.length))).length;
      }
      process.stdout.write(JSON.stringify(metrics, null, 2) + '\n');
      return;
    }
    const page = await browser.newPage();
    for (const theme of index.themes) {
      await page.goto(`file://${fixture}`);
      await page.addStyleTag({ url: `file://${path.join(themes, theme.css)}` });
      metrics[theme.id] = await page.evaluate(async () => {
        const fonts = [...new Set([...document.fonts].map((font) => font.family.replace(/["']/g, '')))];
        const canvas = document.createElement('canvas').getContext('2d');
        const result = {};
        for (const family of fonts) {
          const descriptor = `400 32px "${family}"`;
          await document.fonts.load(descriptor, 'Riosoma Library Workspace');
          canvas.font = descriptor;
          const measure = canvas.measureText('Riosoma Library Workspace');
          result[family] = {
            width: measure.width,
            ascent: measure.actualBoundingBoxAscent,
            descent: measure.actualBoundingBoxDescent,
          };
        }
        return result;
      });
    }
    process.stdout.write(JSON.stringify(metrics, null, 2) + '\n');
  } finally {
    await browser.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
