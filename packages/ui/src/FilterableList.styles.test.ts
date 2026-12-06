import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const css = readFileSync(join(import.meta.dirname, 'FilterableList.css'), 'utf8');

it('keeps the house minimum of air between group buttons, across rows as well', () => {
  const groups = /\.rio-filterable-list__groups \{([^}]*)\}/.exec(css)?.[1] ?? '';
  expect(groups).toContain('flex-wrap: wrap');
  expect(groups).toContain('gap: var(--rio-space-2)');
  expect(groups).not.toMatch(/(?:row-|column-)gap/);
});

it('scrolls a long group strip a whole row at a time, with its height left to the measured rows', () => {
  const groups = /\.rio-filterable-list__groups \{([^}]*)\}/.exec(css)?.[1] ?? '';
  const buttons = /\.rio-filterable-list__groups > \.rio-button \{([^}]*)\}/.exec(css)?.[1] ?? '';
  expect(groups).toContain('overflow: auto');
  expect(groups).toContain('scroll-snap-type: block mandatory');
  expect(groups).not.toContain('max-block-size');
  expect(buttons).toContain('scroll-snap-align: start');
});
