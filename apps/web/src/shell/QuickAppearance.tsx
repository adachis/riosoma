import './QuickAppearance.css';
import { resolveScheme } from '@riosoma/tokens';
import { useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { LEVELS, themeAllowed, type PreferencesUpdate } from '@riosoma/contracts';
import { LEVEL_NAMES } from '../levels/words';
import { Dialog, DialogBody, DialogTitle, ListBoxItem, Modal, Select } from '@riosoma/ui';
import { themeFor, themes } from '../preferences';
import { appliedSettings, useSession } from '../session';
import { useOverriddenTheme } from '../features/themes/override';
import { ThemePreview } from '../features/themes/ThemePreview';
import { ThemeSelectionFeedback, useThemeSelection } from '../features/themes/useThemeSelection';
import { useSavePreferences } from '../screens/settings/usePreferences';
import { useServerMessage } from '../messages/shellMessage';
import { ApiError } from '../api';

export function QuickAppearance({ onClose }: { onClose(): void }) {
  const { t, i18n } = useLingui();
  const session = useSession();
  const save = useSavePreferences();
  const message = useServerMessage();
  const override = useOverriddenTheme();
  const current = themeFor(session?.preferences, appliedSettings(session));
  const selection = useThemeSelection();
  const [error, setError] = useState<string | null>(null);
  const index = useQuery({
    queryKey: ['themes', 'index'],
    queryFn: () => themes.list(),
    staleTime: Infinity,
  });
  const manifest = useQuery({
    queryKey: ['themes', 'manifest', current.theme],
    queryFn: () => themes.manifest(current.theme),
    staleTime: Infinity,
  });
  const choices = (index.data ?? []).filter(
    (theme) => themeAllowed(theme.id, appliedSettings(session)?.allowedThemes) || theme.id === current.theme,
  );
  const change = async (patch: PreferencesUpdate) => {
    setError(null);
    try {
      await save.mutateAsync(patch);
    } catch (failure) {
      setError(message(failure instanceof ApiError ? failure.info.messageKey : 'errors.internal'));
    }
  };
  const chooseTheme = (theme: string) => {
    setError(null);
    void selection.choose(theme, (next) => {
      void change({
        theme: next.id,
        scheme: next.defaultScheme,
        ...(next.defaultMode ? { mode: next.defaultMode } : {}),
      });
    });
  };
  const scheme = manifest.data && resolveScheme(manifest.data, current.scheme, current.mode);
  return (
    <Modal
      isOpen
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      size="sm"
    >
      <Dialog>
        <DialogTitle>
          <Trans id="settings.nav.appearance">Appearance</Trans>
        </DialogTitle>
        <DialogBody className="rio-quick-appearance">
          {override && (
            <p role="note">
              {t({
                id: 'shell.appearance.forced',
                message:
                  'This database uses a fixed theme.  Your appearance changes apply when you leave it.',
              })}
            </p>
          )}
          <Select
            label={t({ id: 'settings.appearance.theme', message: 'Theme' })}
            selectedKey={current.theme}
            isDisabled={!index.data || save.isPending}
            onSelectionChange={(key) => {
              if (key !== null) void chooseTheme(String(key));
            }}
          >
            {choices.map((theme) => (
              <ListBoxItem key={theme.id} id={theme.id}>
                {theme.name}
              </ListBoxItem>
            ))}
          </Select>
          <Select
            label={t({ id: 'settings.appearance.scheme', message: 'Color scheme' })}
            filterable={manifest.data?.skin === 'mos'}
            selectedKey={scheme ?? current.scheme}
            isDisabled={!manifest.data || save.isPending}
            onSelectionChange={(key) => {
              selection.cancel();
              if (key !== null) {
                const mode =
                  current.mode && manifest.data?.modes.includes(current.mode) ? current.mode : undefined;
                void change({ theme: current.theme, scheme: String(key), ...(mode ? { mode } : {}) });
              }
            }}
          >
            {(manifest.data?.schemes ?? []).map((scheme) => (
              <ListBoxItem key={scheme.id} id={scheme.id}>
                {scheme.name}
              </ListBoxItem>
            ))}
          </Select>
          <ThemeSelectionFeedback status={selection.status} />
          {manifest.data && scheme ? (
            <ThemePreview manifest={manifest.data} scheme={scheme} mode={current.mode} />
          ) : null}
          {session?.demo && (
            <>
              <Select
                label={t({ id: 'levels.settings.label', message: 'How much to show' })}
                selectedKey={session.preferences.level ?? 'default'}
                onSelectionChange={(key) => {
                  if (key === 'default') void change({ level: null });
                  else {
                    const level = LEVELS.find((level) => level === key);
                    if (level) void change({ level });
                  }
                }}
              >
                <ListBoxItem id="default">
                  {t({ id: 'levels.settings.default', message: 'Use the organization default' })}
                </ListBoxItem>
                {LEVELS.map((level) => (
                  <ListBoxItem key={level} id={level}>
                    {i18n._(LEVEL_NAMES[level])}
                  </ListBoxItem>
                ))}
              </Select>
              <Select
                label={t({ id: 'record.layout', message: 'Record layout' })}
                selectedKey={session.preferences.recordLayout ?? 'card'}
                onSelectionChange={(key) => {
                  if (key === 'card' || key === 'panel') void change({ recordLayout: key });
                }}
              >
                <ListBoxItem id="card">{t({ id: 'record.layout.card', message: 'Card' })}</ListBoxItem>
                <ListBoxItem id="panel">
                  {t({ id: 'record.layout.panel', message: 'Side panel' })}
                </ListBoxItem>
              </Select>
            </>
          )}
          {error && <p role="alert">{error}</p>}
        </DialogBody>
      </Dialog>
    </Modal>
  );
}
