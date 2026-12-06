import { useLingui } from '@lingui/react/macro';
import { schemeForAppearance, type ThemeChoice, type ThemeManifest } from '@riosoma/tokens';
import type { OrganizationLogo } from '@riosoma/contracts';
import { OrganizationLogoArtwork } from '../../brand/OrganizationLogo';
import { RiosomaLogo } from '../../brand/RiosomaLogo';
import './organization-logo-previews.css';

export function OrganizationLogoPreviews({
  manifest,
  theme,
  logo,
}: {
  manifest: ThemeManifest;
  theme: ThemeChoice;
  logo?: { mode: OrganizationLogo['mode']; name: string; main: string; compact: string } | undefined;
}) {
  const { t } = useLingui();
  return (
    <div className="rio-logo-previews">
      {(['light', 'dark'] as const).map((appearance) => {
        const scheme = schemeForAppearance(manifest, appearance, theme.scheme, theme.mode);
        return (
          <div
            key={appearance}
            className="rio-logo-preview"
            data-scheme={scheme?.id}
            data-inverted={scheme ? undefined : ''}
          >
            <p>
              {appearance === 'light'
                ? t({ id: 'branding.settings.light', message: 'Light surface' })
                : t({ id: 'branding.settings.dark', message: 'Dark surface' })}
            </p>
            <div className="rio-logo-preview__art">
              {logo ? <OrganizationLogoArtwork {...logo} background="transparent" /> : <RiosomaLogo />}
            </div>
          </div>
        );
      })}
    </div>
  );
}
