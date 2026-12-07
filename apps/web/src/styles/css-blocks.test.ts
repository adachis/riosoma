import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '../../../..');
const FOLDERS = ['packages/ui/src', 'apps/web/src', 'packages/grid-core/src'];

/** Blocks that one folder styles on purpose for another's elements. */
const SHARED = new Set([
  // Attachment editors build on the cell editors' popover.
  'rio-cell-editor',
  // Attachment previews and the editors draw inside the grid's cells.
  'rio-cell-value',
  // The app's cell styles extend the grid engine's.
  'rio-grid',
]);

function cssFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return cssFiles(path);
    return name.endsWith('.css') ? [path] : [];
  });
}

describe('styles', () => {
  it('take every type size from the tokens', () => {
    const literal: string[] = [];
    for (const folder of FOLDERS) {
      for (const file of cssFiles(join(ROOT, folder))) {
        const text = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
        for (const match of text.matchAll(/font-size:\s*([^;}]+)/g)) {
          const value = match[1]!.trim();
          // A fluid size may still be built from tokens, so only a literal size is a finding.
          if (!/[0-9](px|pt|pc|rem|em)\b/.test(value)) continue;
          literal.push(`${relative(ROOT, file)}: ${value}`);
        }
      }
    }
    expect(literal).toEqual([]);
  });

  it('give every class block one home, so two parts never style each other by accident', () => {
    const owners = new Map<string, Set<string>>();
    for (const folder of FOLDERS) {
      for (const file of cssFiles(join(ROOT, folder))) {
        const text = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
        for (const rule of text.matchAll(/([^{}]+)\{/g)) {
          for (const selector of rule[1]!.split(',')) {
            const block = /^\s*\.(rio-[a-z0-9-]+?)(?:__|--|[\s:.[>+~]|$)/.exec(selector)?.[1];
            if (!block || SHARED.has(block)) continue;
            const set = owners.get(block) ?? new Set<string>();
            set.add(relative(ROOT, dirname(file)));
            owners.set(block, set);
          }
        }
      }
    }
    const shared = [...owners]
      .filter(([, folders]) => folders.size > 1)
      .map(([block, folders]) => `${block}: ${[...folders].join(', ')}`);
    expect(shared).toEqual([]);
  });

  it('use only tokens that a theme or a style defines, so no property silently falls back to nothing', () => {
    // A var() with no fallback whose token nothing defines makes the whole declaration invalid:
    // a corner turns square, a shadow or a border disappears, and nothing reports it.
    const defined = new Set<string>();
    const themes = join(ROOT, 'themes');
    const sources = readdirSync(themes)
      .map((name) => join(themes, name, 'theme.css'))
      .filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
    // The base tokens hold the spacing, type, and motion scales that every theme shares.
    sources.push(...cssFiles(join(ROOT, 'packages/tokens/src')));
    for (const folder of FOLDERS) sources.push(...cssFiles(join(ROOT, folder)));
    for (const file of sources) {
      for (const match of readFileSync(file, 'utf8').matchAll(/(--rio-[\w-]+)\s*:/g)) defined.add(match[1]!);
    }
    // Some tokens are set from script, on an element's style.
    for (const folder of FOLDERS) {
      for (const file of scriptFiles(join(ROOT, folder))) {
        for (const match of readFileSync(file, 'utf8').matchAll(/['"`](--rio-[\w-]+)['"`]/g)) {
          defined.add(match[1]!);
        }
      }
    }
    const missing: string[] = [];
    for (const folder of FOLDERS) {
      for (const file of cssFiles(join(ROOT, folder))) {
        const text = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
        // Custom properties may pass along a theme's optional hook, which leaves them unset on
        // purpose for a later var() with its own fallback.  Only ordinary properties count.
        for (const declaration of text.matchAll(/(?<![\w-])([a-z][a-z-]*)\s*:\s*([^;{}]+)/g)) {
          for (const reference of declaration[2]!.matchAll(/var\(\s*(--rio-[\w-]+)\s*\)/g)) {
            if (!defined.has(reference[1]!)) missing.push(`${relative(ROOT, file)}: ${reference[1]}`);
          }
        }
      }
    }
    expect(missing).toEqual([]);
  });
});

function scriptFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return scriptFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}
