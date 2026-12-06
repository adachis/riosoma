import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { toastQueue } from '@riosoma/ui';
import { recoverImport } from '../../asset-recovery';
import { subscribeCelebrations } from './bus';
import type { Celebration } from './engine';

const CelebrationLayer = lazy(() =>
  recoverImport(
    () => import('./CelebrationLayer').then((module) => ({ default: module.CelebrationLayer })),
    false,
  ),
);

/** Loads celebration effects, sounds, and surprises only when something triggers them. */
export function DeferredCelebrations() {
  const [needed, setNeeded] = useState(false);
  const [mounted, setMounted] = useState(false);
  const pending = useRef<{ celebrations: Celebration[]; danger: boolean; konami: number }>({
    celebrations: [],
    danger: false,
    konami: 0,
  });

  useEffect(() => {
    if (mounted) return;
    const stopCelebrations = subscribeCelebrations((celebration) => {
      pending.current.celebrations.push(celebration);
      setNeeded(true);
    });
    const heard = new Set(toastQueue.visibleToasts.map((item) => item.key));
    const stopToasts = toastQueue.subscribe(() => {
      const visible = toastQueue.visibleToasts;
      for (const item of visible) {
        if (heard.has(item.key)) continue;
        heard.add(item.key);
        if (item.content.tone === 'danger') {
          pending.current.danger = true;
          setNeeded(true);
        }
      }
      for (const key of heard) if (!visible.some((item) => item.key === key)) heard.delete(key);
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.metaKey || event.ctrlKey || event.altKey || event.code !== 'ArrowUp') return;
      if (
        event.target instanceof Element &&
        event.target.closest(
          'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]',
        )
      )
        return;
      pending.current.konami = 1;
      setNeeded(true);
    };
    window.addEventListener('keydown', onKeyDown, { passive: true });
    return () => {
      stopCelebrations();
      stopToasts();
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [mounted]);

  if (!needed) return null;
  return (
    <Suspense fallback={null}>
      <CelebrationLayer takeInitial={() => pending.current} onReady={() => setMounted(true)} />
    </Suspense>
  );
}
