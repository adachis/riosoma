import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const field = readFileSync(join(import.meta.dirname, 'FieldShell.css'), 'utf8');
const select = readFileSync(join(import.meta.dirname, 'Select.css'), 'utf8');
const combobox = readFileSync(join(import.meta.dirname, 'ComboBox.css'), 'utf8');

it('keeps the house minimum of air between a label and its control', () => {
  const frame = /\.rio-field \{([^}]*)\}/.exec(field)?.[1] ?? '';
  expect(frame).toContain('gap: var(--rio-space-2)');
  const selectFrame = /\.rio-select \{([^}]*)\}/.exec(select)?.[1] ?? '';
  expect(selectFrame).toContain('gap: var(--rio-space-2)');
  const comboboxFrame = /\.rio-combobox \{([^}]*)\}/.exec(combobox)?.[1] ?? '';
  expect(comboboxFrame).toContain('gap: var(--rio-space-2)');
});
