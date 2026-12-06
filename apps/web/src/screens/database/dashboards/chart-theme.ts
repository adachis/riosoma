import { contrastRatio } from '@riosoma/tokens';

/**
 * Chart colors come from the theme's variables, read where the chart sits, so a nested color
 * scheme applies and every theme and scheme gets charts in its own colors.
 */
export interface ChartTheme {
  palette: string[];
  text: string;
  muted: string;
  border: string;
  surface: string;
  font: string;
  barRadius: number;
  useDecals: boolean;
}

const FORCED_COLORS = '(forced-colors: active)';
const MORE_CONTRAST = '(prefers-contrast: more)';

const SERIES = [
  '--rio-accent',
  '--rio-aa-choice-blue',
  '--rio-aa-choice-orange',
  '--rio-aa-choice-green',
  '--rio-aa-choice-purple',
  '--rio-aa-choice-red',
  '--rio-aa-choice-teal',
  '--rio-aa-choice-pink',
  '--rio-aa-choice-yellow',
  '--rio-aa-choice-brown',
  '--rio-aa-choice-gray',
] as const;

/** What charts draw with before a theme loads, and in tests */
export const FALLBACK_THEME: ChartTheme = {
  palette: [
    '#2f6b4f',
    '#3b82f6',
    '#d9731a',
    '#2f9e44',
    '#9b59d0',
    '#e5484d',
    '#0f9a8f',
    '#d6409f',
    '#b88a00',
    '#9c6b3f',
    '#7c7c7c',
  ],
  text: '#1d1d1b',
  muted: '#5c5c57',
  border: '#d9d9d3',
  surface: '#ffffff',
  font: 'system-ui, sans-serif',
  barRadius: 0,
  useDecals: false,
};

let canvas: CanvasRenderingContext2D | null | undefined;

const hex = (channels: readonly number[]) =>
  '#' + channels.map((channel) => Math.round(channel).toString(16).padStart(2, '0')).join('');

function channels(color: string): [number, number, number] {
  const value = color.length === 4 ? color.replace(/[\da-f]/gi, '$&$&') : color;
  return [1, 3, 5].map((index) => parseInt(value.slice(index, index + 2), 16)) as [number, number, number];
}

/**
 * A computed CSS color as opaque sRGB, which the chart library can blend for hover states.
 * Colors outside sRGB, like `oklch()`, go through a one-pixel canvas.
 */
function toHex(color: string): string | null {
  if (!color) return null;
  if (canvas === undefined) {
    try {
      const element = document.createElement('canvas');
      element.width = element.height = 1;
      canvas = element.getContext('2d', { willReadFrequently: true });
    } catch {
      canvas = null;
    }
  }
  if (!canvas) return null;
  canvas.clearRect(0, 0, 1, 1);
  canvas.fillStyle = color;
  canvas.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
  return a === 255 ? hex([r!, g!, b!]) : null;
}

function legibleColor(color: string, surface: string, ink: string, target: number): string {
  if (contrastRatio(color, surface) >= target) return hex(channels(color));
  const from = channels(color);
  const to = channels(ink);
  for (let step = 1; step < 10; step++) {
    const mixed = hex(from.map((channel, index) => channel + ((to[index]! - channel) * step) / 10));
    if (contrastRatio(mixed, surface) >= target) return mixed;
  }
  return ink;
}

/** Keep the style's series first and prefer widely separated swatches for the remaining series. */
export function chartPalette(preferred: string[], colors: string[], surface: string, ink: string): string[] {
  const accessible = (color: string) => legibleColor(color, surface, ink, 3);
  const palette = [...new Set(preferred.map(accessible))];
  if (palette.length === 0) palette.push(ink);
  const remaining = [...new Set(colors.map(accessible))].filter((color) => !palette.includes(color));
  const selected = palette.map(channels);
  while (remaining.length > 0) {
    const distance = (color: string) => {
      const [r, g, b] = channels(color);
      return Math.min(...selected.map(([x, y, z]) => Math.hypot(r - x, g - y, b - z)));
    };
    const best = remaining.reduce(
      (best, color, index) => (distance(color) > distance(remaining[best]!) ? index : best),
      0,
    );
    const color = remaining.splice(best, 1)[0]!;
    palette.push(color);
    selected.push(channels(color));
  }
  return palette;
}

export function readChartTheme(element: HTMLElement): ChartTheme {
  const probe = document.createElement('span');
  probe.hidden = true;
  probe.style.forcedColorAdjust = 'none';
  element.append(probe);
  try {
    const style = getComputedStyle(element);
    const read = (value: string, fallback: string) => {
      probe.style.color = value;
      return toHex(getComputedStyle(probe).color) ?? fallback;
    };
    const forced = window.matchMedia?.(FORCED_COLORS).matches ?? false;
    const surface = read(forced ? 'Canvas' : 'var(--rio-surface, transparent)', FALLBACK_THEME.surface);
    const text = read(forced ? 'CanvasText' : 'var(--rio-aa-text, transparent)', FALLBACK_THEME.text);
    const neutral = contrastRatio('#000000', surface) >= 4.5 ? '#000000' : '#ffffff';
    const ink = legibleColor(text, surface, neutral, 4.5);
    const muted = read('var(--rio-aa-text-muted, transparent)', FALLBACK_THEME.muted);
    const border = read('var(--rio-aa-border, transparent)', FALLBACK_THEME.border);
    const colors = SERIES.map((variable, index) =>
      read(`var(${variable}, transparent)`, FALLBACK_THEME.palette[index]!),
    );
    const preferred = style.getPropertyValue('--rio-c-grid-chart-series').trim();
    return {
      palette: forced
        ? [ink]
        : chartPalette(preferred ? preferred.split(/\s+/) : colors.slice(0, 1), colors, surface, ink),
      useDecals: forced || (window.matchMedia?.(MORE_CONTRAST).matches ?? false),
      text: ink,
      muted: forced ? ink : legibleColor(muted, surface, ink, 4.5),
      border: forced ? ink : legibleColor(border, surface, ink, 3),
      surface,
      font: style.fontFamily || FALLBACK_THEME.font,
      barRadius: Math.min(8, parseFloat(style.getPropertyValue('--rio-skin-surface-radius-sm')) || 0),
    };
  } finally {
    probe.remove();
  }
}

/** Calls back when the chart's closest theme or the browser's contrast mode changes. */
export function watchTheme(onChange: () => void, element = document.documentElement): () => void {
  if (typeof MutationObserver === 'undefined') return () => undefined;
  const observer = new MutationObserver(onChange);
  for (let host: HTMLElement | null = element; host; host = host.parentElement) {
    const attributeFilter = ['data-theme', 'data-scheme', 'data-mode', 'data-surface'];
    if (host === element.ownerDocument.documentElement) attributeFilter.push('style');
    observer.observe(host, { attributeFilter });
  }
  const contrast = [window.matchMedia?.(FORCED_COLORS), window.matchMedia?.(MORE_CONTRAST)];
  for (const query of contrast) query?.addEventListener('change', onChange);
  return () => {
    for (const query of contrast) query?.removeEventListener('change', onChange);
    observer.disconnect();
  };
}
