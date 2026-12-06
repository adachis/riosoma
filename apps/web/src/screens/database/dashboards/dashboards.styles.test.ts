import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const css = readFileSync(join(import.meta.dirname, 'dashboards.css'), 'utf8');
const phone = /@media \(max-width: 767px\) \{([\s\S]*?)\n {2}\}/.exec(css)?.[1] ?? '';

it('steps the phone dashboard name down one size and lets it take two lines before truncating', () => {
  expect(phone).toContain('font-size: var(--rio-text-md)');
  expect(phone).toContain('-webkit-line-clamp: 2');
  expect(phone).toContain('white-space: normal');
});

it('lets one unbroken dashboard name token wrap to fill both lines before the clamp applies', () => {
  expect(phone).toContain('overflow-wrap: anywhere');
});
