import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const css = readFileSync(join(import.meta.dirname, 'NumberField.css'), 'utf8');

it('makes the phone stepper column wide enough for two fingertip buttons and its own border', () => {
  const steps = /\.rio-number-field__steps \{([^}]*)\}/.exec(css)?.[1] ?? '';
  expect(steps).toContain('border-inline-start: 1px solid');
  const phone =
    /@media \(max-width: 767px\) \{[^@]*?\.rio-number-field__steps \{([^}]*)\}/.exec(css)?.[1] ?? '';
  expect(phone).toContain('grid-template-columns: 1fr 1fr');
  expect(phone).toContain('inline-size: calc(2 * var(--rio-target-primary) + 1px)');
});
