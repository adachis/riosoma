import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OrganizationLogo as Logo } from '@riosoma/contracts';
import { themes } from '../preferences';
import { renderSharing, session } from '../screens/database/share/testing';
import { OrganizationLogo, OrganizationLogoArtwork } from './OrganizationLogo';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('uses the preview surface for uploaded artwork and the active palette for the live logo', async () => {
  const manifest = vi.spyOn(themes, 'manifest').mockResolvedValue({
    id: 'nature',
    name: 'Nature',
    css: 'theme.css',
    defaultScheme: 'grove',
    defaultSchemes: { light: 'grove', dark: 'moon' },
    schemes: [
      { id: 'grove', name: 'Grove', appearance: 'light' },
      { id: 'moon', name: 'Moon', appearance: 'dark' },
      { id: 'night', name: 'Night', appearance: 'dark' },
    ],
    modes: [],
    defaultMode: null,
    surfaces: [],
  });
  const logo: Logo = {
    main: { key: 'main', type: 'image/png', storage: 'postgres', surface: 'dark' },
    compact: null,
    mode: 'original',
  };
  const identity = { ...session, preferences: { theme: 'nature', scheme: 'night' } };
  const preview = renderSharing(
    <OrganizationLogoArtwork
      mode="original"
      name="Garden"
      main="data:image/png;base64,c3R1Yg=="
      compact="data:image/png;base64,c3R1Yg=="
      background="transparent"
    />,
    identity,
  );
  const picture = screen.getByRole('img', { name: 'Garden' });
  expect(picture.style.getPropertyValue('--rio-logo-background')).toBe('transparent');
  expect(picture.hasAttribute('data-scheme')).toBe(false);
  expect(manifest).not.toHaveBeenCalled();
  preview.unmount();

  renderSharing(<OrganizationLogo logo={logo} name="Garden" />, identity);
  await waitFor(() => expect(screen.getByRole('img', { name: 'Garden' }).dataset.scheme).toBe('night'));
});
