import { lazy, Suspense, type ComponentProps } from 'react';
import { recoverImport } from '../../asset-recovery';

const ThemeSpecimen = lazy(() =>
  recoverImport(() => import('./ThemeSpecimen'), false).then((module) => ({ default: module.ThemeSpecimen })),
);

/** Callers provide a resolved manifest before requesting the preview and its styles. */
export function ThemePreview(props: ComponentProps<typeof ThemeSpecimen>) {
  return (
    <Suspense fallback={null}>
      <ThemeSpecimen {...props} />
    </Suspense>
  );
}
