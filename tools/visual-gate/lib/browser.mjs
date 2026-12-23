import { chromium } from 'playwright';

// P4_CHROMIUM points at a specific Chromium binary.  Use it when the installed
// Playwright version and the cached browser revision do not match.
export async function launch() {
  const executablePath = process.env.P4_CHROMIUM || undefined;
  return chromium.launch({ executablePath, args: ['--force-color-profile=srgb', '--font-render-hinting=none'] });
}
