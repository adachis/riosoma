import type { Celebration, CelebrationEngine } from './engine';

const listeners = new Set<(celebration: Celebration) => void>();
const attached = new WeakSet<CelebrationEngine>();

/** Subscribes to app-engine celebrations without statically loading the engine at startup. */
export function subscribeCelebrations(listener: (celebration: Celebration) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Forwards an already-loaded engine's emissions to deferred celebration listeners. */
export function attachCelebrationEngine(engine: CelebrationEngine): void {
  if (attached.has(engine)) return;
  attached.add(engine);
  engine.subscribe((celebration) => {
    for (const listener of listeners) listener(celebration);
  });
}
