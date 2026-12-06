import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const css = readFileSync(join(import.meta.dirname, 'ListPopover.css'), 'utf8');
const surface = /\.rio-list-popover \{([^}]*)\}/.exec(css)?.[1] ?? '';

it('sizes list surfaces from their contents and caps them inside the viewport', () => {
  expect(surface).toContain('inline-size: max-content');
  expect(surface).toMatch(/max-inline-size:\s*calc\(\s*100dvi - var\(--rio-space-4\)/);
  expect(surface).toContain('env(safe-area-inset-left) - env(safe-area-inset-right)');
});

it('caps a trigger wider than the viewport and leaves scrolling to the list', () => {
  expect(css).toMatch(/min-inline-size:\s*min\(\s*var\(--trigger-width, 0px\),\s*calc\(100dvi/);
  expect(surface).toContain('overflow: clip');
  expect(surface).toContain('100dvb');
  for (const file of ['Menu.css', 'ListBox.css']) {
    const list = readFileSync(join(import.meta.dirname, file), 'utf8');
    expect(list).toMatch(/overflow-y: auto;\s*overscroll-behavior: contain;/);
  }
});
