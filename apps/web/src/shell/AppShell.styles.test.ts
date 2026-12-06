import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const css = readFileSync(join(import.meta.dirname, 'AppShell.css'), 'utf8');

/** What the shell's own rule declares, before the rules for its parts. */
const shell = /\.rio-shell \{([^}]*)\}/.exec(css)?.[1] ?? '';

it('clips the page to the window, including what a control hides off to the side', () => {
  expect(shell).toContain('block-size: 100dvh');
  expect(shell).toContain('overflow: hidden');
  expect(shell).toContain('overflow: clip');
  expect(shell.lastIndexOf('overflow: clip')).toBeGreaterThan(shell.lastIndexOf('overflow: hidden'));
  // A switch's or checkbox's own input is absolutely positioned and invisible.  Without a placed
  // ancestor it takes the page as its containing block, escapes the clip, and stretches what the
  // window can scroll to, so the shell has to be that ancestor.
  expect(shell).toContain('position: relative');
});

it('reserves a square phone menu target even when the themed button is compact', () => {
  const button = /\.rio-shell__menu > \.rio-button \{([^}]*)\}/.exec(css)?.[1];
  expect(button).toContain('min-inline-size: var(--rio-target-primary)');
  expect(button).toContain('min-block-size: var(--rio-target-primary)');
});

it('scrolls the sidebar contents without moving the positioned resize handle or the main pane', () => {
  const controls = /\.rio-shell__sidebar-scroll \{([^}]*)\}/.exec(css)?.[1];
  const main = /\.rio-shell__main \{([^}]*)\}/.exec(css)?.[1];
  for (const pane of [controls, main]) {
    expect(pane).toContain('overflow: auto');
    expect(pane).toContain('overscroll-behavior: contain');
  }
  const sidebar = /\.rio-shell__sidebar \{([^}]*)\}/.exec(css)?.[1];
  expect(sidebar).toContain('grid-template-rows: minmax(0, 1fr)');
  expect(sidebar).not.toContain('overflow: auto');
});
