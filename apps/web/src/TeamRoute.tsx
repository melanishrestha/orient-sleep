import { lazy, Suspense, useEffect } from 'react';

const importTeam = () => import('./pages/TeamPage').then(({ TeamPage }) => ({ default: TeamPage }));
let team: ReturnType<typeof importTeam> | undefined;
const loadTeam = () => (team ??= importTeam());
const TeamPage = lazy(loadTeam);

export function useTeamPreload() {
  useEffect(() => {
    function preload(event: Event) {
      if (team || !(event.target instanceof Element)) return;
      const link = event.target.closest<HTMLAnchorElement>('a[href]');
      if (link?.origin === location.origin && /^\/team(?:\/|$)/.test(link.pathname)) {
        // Keep the original rejection for lazy and the Reload boundary on navigation.
        void loadTeam().catch(() => {});
      }
    }
    document.addEventListener('mouseover', preload);
    document.addEventListener('focusin', preload);
    return () => {
      document.removeEventListener('mouseover', preload);
      document.removeEventListener('focusin', preload);
    };
  }, []);
}

function TeamLoading() {
  return (
    <div className="os-page">
      <main className="os-container-brief">
        <div className="os-surface-card os-result-loading" role="status" aria-label="Loading dashboard">
          <span /><span /><span /><span />
        </div>
      </main>
    </div>
  );
}

export function TeamRoute() {
  return (
    <Suspense fallback={<TeamLoading />}>
      <TeamPage />
    </Suspense>
  );
}
