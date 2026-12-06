import { useLayoutEffect, useRef, useState } from 'react';
import { Trans } from '@lingui/react/macro';
import type { ThemeManifest } from '@riosoma/tokens';
import { themes } from '../../preferences';
import './theme-picker.css';

/** A manifest can finish after the picker changed or closed.  Only the latest choice can commit. */
export function useThemeSelection() {
  const generation = useRef(0);
  const [status, setStatus] = useState<'pending' | 'failed' | null>(null);
  useLayoutEffect(
    () => () => {
      generation.current += 1;
    },
    [],
  );
  return {
    status,
    cancel() {
      generation.current += 1;
      setStatus(null);
    },
    async choose(theme: string, commit: (manifest: ThemeManifest) => void) {
      const version = ++generation.current;
      setStatus('pending');
      try {
        const manifest = await themes.manifest(theme);
        if (version !== generation.current) return;
        commit(manifest);
        setStatus(null);
      } catch {
        if (version === generation.current) setStatus('failed');
      }
    },
  };
}

export function ThemeSelectionFeedback({ status }: { status: ReturnType<typeof useThemeSelection>['status'] }) {
  if (status === 'pending')
    return (
      <p className="rio-theme-picker__status" role="status">
        <Trans id="themes.picker.loading">Loading theme…</Trans>
      </p>
    );
  if (status === 'failed')
    return (
      <p className="rio-theme-picker__status" role="alert">
        <Trans id="shell.appearance.failed">Couldn’t load this theme.</Trans>
      </p>
    );
  return null;
}
