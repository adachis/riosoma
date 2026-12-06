import type { AnchorInfo, AnchorProps } from './anchors';

export const SHELL_ANCHORS = {
  'shell.home': { external: true },
  'shell.settings': { external: true },
  'notifications.open': {},
  'palette.open': {},
  'rio.open': {},
} as const satisfies Record<string, AnchorInfo>;

export function anchorAttributes(id: string, info: AnchorInfo): AnchorProps {
  return {
    'data-anchor': id,
    ...(info.persists ? { 'data-persists': '' as const } : {}),
    ...(info.external ? { 'data-external': '' as const } : {}),
  };
}

export function shellAnchor(id: keyof typeof SHELL_ANCHORS): AnchorProps {
  return anchorAttributes(id, SHELL_ANCHORS[id]);
}

const preloaders = new WeakMap<HTMLElement, () => Promise<unknown>>();

/** A demo waits for the same feature code that hover or keyboard focus requests. */
export function registerAnchorPreload(element: HTMLElement, preload: () => Promise<unknown>): () => void {
  preloaders.set(element, preload);
  return () => {
    if (preloaders.get(element) === preload) preloaders.delete(element);
  };
}

export async function preloadAnchor(element: HTMLElement): Promise<void> {
  await preloaders.get(element)?.();
}
