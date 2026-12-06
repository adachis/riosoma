import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const root = join(import.meta.dirname, '..', '..', '..');
const tabs = readFileSync(join(import.meta.dirname, 'Tabs.css'), 'utf8');
const focusRule = /\.rio-tab\[data-focus-visible\] \{([^}]*)\}/.exec(tabs)?.[1] ?? '';

interface ThemeEntry {
  id: string;
}

const index = JSON.parse(readFileSync(join(root, 'themes', 'index.json'), 'utf8')) as {
  themes: ThemeEntry[];
};

function outlineWidth(outline: string): number {
  const match = /^([0-9.]+)px\b/.exec(outline.trim());
  return match ? Number(match[1]) : 2;
}

it('keeps the selected tab focus indicator separate from any solid tab fill across every theme', () => {
  const offsetMatch = /outline-offset:\s*(-?[0-9.]+)px/.exec(focusRule);
  const offset = offsetMatch ? Number(offsetMatch[1]) : 0;
  const hasGapHalo = /box-shadow:[^;]*0 0 0 [0-9.]+px var\(--rio-bg\)/.test(focusRule);

  for (const theme of index.themes) {
    const css = readFileSync(join(root, 'themes', theme.id, 'theme.css'), 'utf8');
    const fillMatch = /--rio-c-tab-selected-fill:([^;]+);/.exec(css);
    const fill = fillMatch?.[1]?.trim() ?? 'transparent';
    if (fill === 'transparent') continue;

    const themeOutline = /--rio-c-tab-focus-outline:([^;]+);/.exec(css)?.[1]?.trim() ?? '';
    const width = themeOutline ? outlineWidth(themeOutline) : 2;
    const sitsInsideFill = offset + width <= 0;

    expect(
      sitsInsideFill && !hasGapHalo,
      `${theme.id} sets opaque selected tab fill (${fill}) with focus inside the box`,
    ).toBe(false);
    expect(offset, `${theme.id} puts focus indicator outside opaque fill (${fill})`).toBeGreaterThan(0);
    expect(hasGapHalo, `${theme.id} separates focus outline from opaque fill (${fill})`).toBe(true);
  }
});
