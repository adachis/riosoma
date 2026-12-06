import { useCallback, useState } from 'react';

/**
 * Keep React Aria's body portal so the overlay can escape clipping and stacking contexts.
 * A hidden marker at its original position supplies any local palette and direction.
 */
export function useOverlayScope() {
  const [scope, setScope] = useState<{ 'data-scheme'?: string; dir?: 'ltr' | 'rtl' }>({});
  const scopeRef = useCallback((marker: HTMLSpanElement | null) => {
    if (!marker) return;
    const root = marker.ownerDocument.documentElement;
    const update = () => {
      const schemeHost = marker.closest('[data-scheme]');
      const directionHost = marker.closest('[dir]');
      const scheme = schemeHost !== root ? schemeHost?.getAttribute('data-scheme') : undefined;
      const direction = directionHost !== root ? directionHost?.getAttribute('dir') : undefined;
      const dir = direction === 'rtl' || direction === 'ltr' ? direction : undefined;
      setScope((previous) =>
        previous['data-scheme'] === scheme && previous.dir === dir
          ? previous
          : { 'data-scheme': scheme ?? undefined, dir },
      );
    };
    const observer = new MutationObserver(update);
    for (let parent = marker.parentElement; parent && parent !== root; parent = parent.parentElement) {
      observer.observe(parent, { attributes: true, attributeFilter: ['data-scheme', 'dir'] });
    }
    update();
    return () => observer.disconnect();
  }, []);
  return { scope, scopeRef };
}
