import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

// A select and a combobox are drawn like a text field, so on phones all three frames take the same
// height: a fingertip plus a little room for the buttons that sit inside a text field's border, or
// plus the theme's top and bottom field borders when those are thicker than that room.
const phoneFrame =
  'calc(var(--rio-target-primary) + max(var(--rio-space-1), var(--rio-c-field-block-edges, 2px)))';

/** The rules inside a stylesheet's phone-width media block. */
function phoneRules(file: string): string {
  const source = readFileSync(join(import.meta.dirname, file), 'utf8');
  const start = source.indexOf('@media (max-width: 767px) {');
  expect(start).toBeGreaterThan(-1);
  let depth = 0;
  for (let index = source.indexOf('{', start); index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}' && --depth === 0) {
      // Prettier may break a long value across lines, so compare the rules with their spacing collapsed.
      return source
        .slice(start, index + 1)
        .replace(/\s+/g, ' ')
        .replace(/\(\s/g, '(')
        .replace(/\s\)/g, ')');
    }
  }
  return '';
}

function rule(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${escaped} \\{([^}]*)\\}`).exec(source)?.[1] ?? '';
}

it('gives a text field frame the phone height the other fields copy', () => {
  expect(rule(phoneRules('FieldShell.css'), '.rio-field[data-size] .rio-field__control')).toContain(
    `min-block-size: ${phoneFrame}`,
  );
});

it('makes a select on a phone exactly as tall as a text field at every size', () => {
  const select = phoneRules('Select.css');
  expect(rule(select, '.rio-select[data-size] .rio-select__trigger')).toContain(
    `min-block-size: max(var(--rio-control-height), ${phoneFrame})`,
  );
  expect(rule(select, ".rio-select[data-size='sm'] .rio-select__trigger")).toContain(
    `min-block-size: ${phoneFrame}`,
  );
  expect(rule(select, ".rio-select[data-size='lg'] .rio-select__trigger")).toContain(
    `min-block-size: max(var(--rio-control-height-lg), ${phoneFrame})`,
  );
});

it('makes a combobox frame on a phone as tall as a text field, with its button inside the border', () => {
  const combobox = phoneRules('ComboBox.css');
  expect(rule(combobox, '.rio-combobox[data-size] .rio-combobox__group')).toContain(
    `min-block-size: ${phoneFrame}`,
  );
  const trigger = rule(combobox, '.rio-combobox[data-size] .rio-combobox__trigger');
  expect(trigger).toContain('min-block-size: var(--rio-target-primary)');
  expect(trigger).toContain('min-inline-size: var(--rio-target-primary)');
});
