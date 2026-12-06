import { useQuery } from '@tanstack/react-query';
import { useSession } from '../../session';
import { LazyBoundary, lazyFeature } from '../../shell/lazy';
import { runsServer, updatesQuery } from './query';

const AvailableUpdate = lazyFeature(() =>
  import('./AvailableUpdate').then((module) => ({ default: module.AvailableUpdate })),
);

/** The notice asks again this often while the app is open, and the server checks the feed daily. */
const LOOK_EVERY_MS = 60 * 60_000;

/**
 * A quiet notice in the shell when a newer release is out, for the owner and admins only.  A
 * security release makes it stronger.  It opens the release's notes, with a way to the update
 * settings and to help.
 */
export function UpdateNotice({ compact = false }: { compact?: boolean }) {
  const session = useSession();
  const allowed = runsServer(session);
  const query = useQuery({
    ...updatesQuery,
    enabled: allowed,
    staleTime: LOOK_EVERY_MS,
    refetchInterval: LOOK_EVERY_MS,
  });
  if (!allowed || !query.data?.available.length) return null;
  return (
    <LazyBoundary size="controls" fallback={<></>}>
      <AvailableUpdate status={query.data} compact={compact} />
    </LazyBoundary>
  );
}
