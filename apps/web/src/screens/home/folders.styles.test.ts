import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const css = readFileSync(join(import.meta.dirname, 'folders.css'), 'utf8');

it('wraps the file links on a phone instead of scrolling the page sideways', () => {
  const phone = css.slice(css.lastIndexOf('.rio-home-files__sidebar {'));
  expect(phone).toContain('flex-wrap: wrap');
  expect(phone).not.toContain('overflow-x: auto');
});

it('keeps the translated level labels wrappable and their base paint in the app layer', () => {
  const layerStart = css.indexOf('@layer rio.app');
  const layerEnd = css.indexOf('@layer rio.components');
  const link = /\.rio-home-files__sidebar a \{([^}]*)\}/.exec(css);
  expect(link?.index).toBeGreaterThan(layerStart);
  expect(link?.index).toBeLessThan(layerEnd);
  expect(link?.[1]).toContain('overflow-wrap: anywhere');
  expect(link?.[1]).not.toContain('white-space: nowrap');
});

it('uses the reduced-motion-aware duration on the card paint layer', () => {
  const frame = readFileSync(join(import.meta.dirname, '../../mos.css'), 'utf8');
  expect(/\.rio-card-frame\)::before \{([^}]*)\}/.exec(frame)?.[1]).toContain(
    'transition-duration: var(--rio-duration-fast)',
  );
});
