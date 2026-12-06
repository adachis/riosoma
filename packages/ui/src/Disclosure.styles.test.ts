import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const css = readFileSync(join(import.meta.dirname, 'Disclosure.css'), 'utf8');
const skin = readFileSync(join(import.meta.dirname, 'mos-components.css'), 'utf8');

const trigger = '.rio-disclosure .rio-disclosure__heading .rio-disclosure__trigger.rio-button';
const openTrigger =
  '.rio-disclosure[data-expanded] .rio-disclosure__heading .rio-disclosure__trigger.rio-button';

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${escaped} \\{([^}]*)\\}`).exec(css)?.[1] ?? '';
}

// Counts the class, attribute, and pseudo-class parts of a selector without functional pseudo-classes.
function weight(selector: string): number {
  return selector.match(/\.[\w-]+|\[[^\]]+\]|:[\w-]+/g)?.length ?? 0;
}

it('rounds the panel with the card corner, not the pill control corner', () => {
  const panel = rule('.rio-disclosure');
  expect(panel).toContain('--rio-disclosure-radius: var(--rio-c-card-radius, var(--rio-radius))');
  expect(panel).toContain('border-radius: var(--rio-disclosure-radius)');
});

it('gives the trigger the panel corners, squared under it while open', () => {
  expect(rule(trigger)).toContain('border-radius: var(--rio-disclosure-radius)');
  const open = rule(openTrigger);
  expect(open).toContain('border-end-start-radius: 0');
  expect(open).toContain('border-end-end-radius: 0');
  expect(css).not.toMatch(/radius: var\(--rio-radius\);/);
});

it('outweighs the mOS skin button corner whatever order the stylesheets load in', () => {
  // The skin nests `& .rio-button { border-radius: ... }` inside `:root[data-theme-skin='mos']`.
  expect(skin).toMatch(/:root\[data-theme-skin='mos'\] \{/);
  expect(skin).toMatch(/& \.rio-button \{[^}]*border-radius:/);
  const skinButton = weight(":root[data-theme-skin='mos'] .rio-button");
  expect(weight(trigger)).toBeGreaterThan(skinButton);
  expect(weight(openTrigger)).toBeGreaterThan(weight(trigger));
});
