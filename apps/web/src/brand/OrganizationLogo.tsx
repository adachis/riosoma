import type { CSSProperties } from 'react';
import { useQuery } from '@tanstack/react-query';
import { schemeForAppearance } from '@riosoma/tokens';
import { rememberedTheme, themeFor, themes } from '../preferences';
import { useOverriddenTheme } from '../features/themes/override';
import type { OrganizationLogo as Logo } from '@riosoma/contracts';
import { appliedSettings, useSession } from '../session';
import { useMediaQuery } from '../shell/useMediaQuery';
import './organization-logo.css';

export function OrganizationLogo({
  logo,
  name,
  publicRead = false,
}: {
  logo: Logo;
  name: string;
  publicRead?: boolean;
}) {
  const session = useSession();
  const override = useOverriddenTheme();
  const compactSurface = useMediaQuery('(max-width: 640px)');
  const theme =
    override ?? (session ? themeFor(session.preferences, appliedSettings(session)) : rememberedTheme());
  const themeId = theme?.theme ?? document.documentElement.dataset.theme ?? 'nature';
  const manifest = useQuery({
    queryKey: ['themes', 'manifest', themeId],
    queryFn: () => themes.manifest(themeId),
    staleTime: Infinity,
    enabled: logo.mode === 'original',
  });
  const surface = (compactSurface ? logo.compact?.surface : undefined) ?? logo.main.surface ?? 'light';
  const scheme = manifest.data && schemeForAppearance(manifest.data, surface, theme?.scheme, theme?.mode)?.id;
  const background = manifest.data && !scheme ? 'var(--rio-aa-text, var(--rio-text))' : 'var(--rio-surface)';
  const url = (key: string) => `/api/${publicRead ? 'auth' : 'org'}/logo/${encodeURIComponent(key)}`;
  const main = url(logo.main.key);
  return (
    <OrganizationLogoArtwork
      mode={logo.mode}
      name={name}
      main={main}
      compact={logo.compact ? url(logo.compact.key) : main}
      scheme={logo.mode === 'original' ? scheme : undefined}
      background={background}
    />
  );
}

export function OrganizationLogoArtwork({
  mode,
  name,
  main,
  compact,
  scheme,
  background,
}: {
  mode: Logo['mode'];
  name: string;
  main: string;
  compact: string;
  scheme?: string | undefined;
  background?: string;
}) {
  return (
    <span
      className="rio-org-logo"
      data-logo-colors={mode}
      data-scheme={scheme}
      role="img"
      aria-label={name}
      style={
        {
          '--rio-logo-background': background,
          '--rio-logo-main': `url("${main}")`,
          '--rio-logo-compact': `url("${compact}")`,
        } as CSSProperties
      }
    >
      {mode === 'original' ? (
        <picture>
          <source media="(max-width: 640px)" srcSet={compact} />
          <img src={main} alt="" />
        </picture>
      ) : (
        <span className="rio-org-logo__mask" />
      )}
    </span>
  );
}
