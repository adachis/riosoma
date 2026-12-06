import type { ThemeChoice } from '@riosoma/tokens';
import { themes } from '../preferences';

const FIRST_PAINT_TIMEOUT_MS = 1_000;

/**
 * Font swaps can wrap a toolbar, so resolve its text metrics before the first controls appear,
 * bounded well inside the startup recovery timeout so a slow manifest cannot block mounting.
 */
export async function firstPaintTheme(
  choice: ThemeChoice,
  fonts = document.fonts,
  timeoutMs = FIRST_PAINT_TIMEOUT_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([
      themes
        .apply(choice)
        .catch(() => undefined)
        .then(async () => {
          const style = getComputedStyle(document.documentElement);
          const families = new Set(
            ['--rio-font-body', '--rio-font-display', '--rio-font-mono']
              .map((property) => style.getPropertyValue(property).trim())
              .filter(Boolean),
          );
          await Promise.all(
            [...families].flatMap((family) =>
              [400, 500, 700].map((weight) => fonts.load(`${weight} 1rem ${family}`).catch(() => [])),
            ),
          );
        }),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
