import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const css = readFileSync(join(import.meta.dirname, 'shell.css'), 'utf8');
/** The phone block, whose inner rules close deeper than the block itself. */
const phone = /@media \(max-width: 767px\) \{([\s\S]*?)\n {2}\}/.exec(css)?.[1] ?? '';

it('steps the phone page title down one size and lets it take two lines before truncating', () => {
  expect(phone).toContain('font-size: var(--rio-text-2xl)');
  expect(phone).toContain('-webkit-line-clamp: 2');
  expect(phone).toContain('white-space: normal');
  // The header grows with the title instead of clipping it, and the actions keep their room.
  expect(phone).toContain('min-block-size: 4rem');
  expect(phone).toContain('block-size: auto');
});

it('lets one unbroken title token wrap to fill both lines before the clamp applies', () => {
  // Without a break opportunity a single long token stays on one line and truncates; anywhere
  // gives the clamp a second line to use.
  expect(phone).toContain('overflow-wrap: anywhere');
});
