import { lazy, Suspense, useContext, useSyncExternalStore } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import type { SessionInfo, SignInMethods } from '@riosoma/contracts';
import { recoverImport } from '../asset-recovery';
import { RiosomaLogo } from './RiosomaLogo';

const OrganizationLogo = lazy(() =>
  recoverImport(() => import('./OrganizationLogo'), false).then((module) => ({
    default: module.OrganizationLogo,
  })),
);

export function AppLogo({
  animate = false,
  size = 'default',
}: {
  animate?: boolean;
  size?: 'default' | 'large';
}) {
  const cache = useContext(QueryClientContext);
  // Loading screens observe identity already being read, without starting another request.
  const subscribe = (notify: () => void) => cache?.getQueryCache().subscribe(notify) ?? (() => {});
  const session = useSyncExternalStore(
    subscribe,
    () => cache?.getQueryData<SessionInfo | null>(['session']),
    () => null,
  );
  const methods = useSyncExternalStore(
    subscribe,
    () => cache?.getQueryData<SignInMethods>(['auth', 'methods']),
    () => undefined,
  );
  const publicBrand = methods?.branding;
  const org = session?.org;
  const logo = session ? org?.settings?.logo : publicBrand?.logo;
  if (!logo) return <RiosomaLogo animate={animate} size={size} />;
  return (
    <Suspense fallback={<span className="rio-org-logo-slot" aria-hidden="true" />}>
      <OrganizationLogo logo={logo} name={org?.name ?? publicBrand?.name ?? ''} publicRead={!session} />
    </Suspense>
  );
}
