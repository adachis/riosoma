import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const css = readFileSync(join(import.meta.dirname, 'Select.css'), 'utf8');
const skin = readFileSync(join(import.meta.dirname, 'mos-components.css'), 'utf8');

function rule(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${escaped} \\{([^}]*)\\}`).exec(source)?.[1] ?? '';
}

it('wraps a long value at the default and large sizes, growing the trigger to hold it', () => {
  const trigger = rule(css, '.rio-select__trigger');
  expect(trigger).toContain('min-block-size: var(--rio-control-height)');
  expect(trigger).not.toMatch(/(^|[^-])block-size:/m);
  const value = rule(css, '.rio-select__value');
  expect(value).toContain('overflow-wrap: anywhere');
  expect(value).not.toMatch(/white-space|text-overflow/);
  expect(rule(css, ".rio-select[data-size='lg'] .rio-select__trigger")).toContain(
    'min-block-size: var(--rio-control-height-lg)',
  );
  expect(rule(css, '.rio-select__trigger[data-multiline]')).toContain('padding-block: var(--rio-space-2)');
});

it('keeps a small select on one line with an ellipsis', () => {
  const trigger = rule(css, ".rio-select[data-size='sm'] .rio-select__trigger");
  expect(trigger).toContain('block-size: var(--rio-control-height-sm)');
  const value = rule(css, ".rio-select[data-size='sm'] .rio-select__value");
  expect(value).toContain('white-space: nowrap');
  expect(value).toContain('text-overflow: ellipsis');
});

it('never lets a phone-width trigger shrink below its own size', () => {
  // Prettier may break a long value across lines, so compare the rules with their spacing collapsed.
  const flat = css.replace(/\s+/g, ' ').replace(/\(\s/g, '(').replace(/\s\)/g, ')');
  expect(flat).toContain('min-block-size: max(var(--rio-control-height), calc(var(--rio-target-primary) + ');
  expect(flat).toContain(
    'min-block-size: max(var(--rio-control-height-lg), calc(var(--rio-target-primary) + ',
  );
});

it('gives a wrapped select the text area corners in the mOS skin', () => {
  expect(rule(skin, '& .rio-select__trigger[data-multiline]')).toContain(
    '--rio-field-radius: var(--rio-c-field-area-radius, var(--rio-c-field-select-radius))',
  );
});

it('trims an option without a text value to its label in the trigger', () => {
  // Prettier may break the selector across lines, so compare with the spacing collapsed.
  const flat = css.replace(/\s+/g, ' ');
  expect(flat).toContain(
    '.rio-select__value :is(.rio-listbox-item__indicator, .rio-listbox-item__icon, .rio-listbox-item__description) { display: none; }',
  );
  expect(rule(css, '.rio-select__value .rio-listbox-item__text')).toContain('display: contents');
});
