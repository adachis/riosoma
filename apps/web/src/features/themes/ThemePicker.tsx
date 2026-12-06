import { resolveScheme } from '@riosoma/tokens';
import { useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { useId } from 'react';
import { resolveThemePick, themeAllowed, type ThemePick } from '@riosoma/contracts';
import { ListBoxItem, Select } from '@riosoma/ui';
import type { AnchorProps } from '../../demos/anchors';
import { themes } from '../../preferences';
import { appliedSettings, useSession } from '../../session';
import { ThemePreview } from './ThemePreview';
import { ThemeSelectionFeedback, useThemeSelection } from './useThemeSelection';
import './theme-picker.css';

const INHERIT = 'inherit';

export interface ThemePickerProps {
  /** The picked theme and color scheme, or null for whatever `inheritLabel` names */
  value: ThemePick | null;
  onChange(next: ThemePick | null): void;
  label: string;
  /** What no pick means here: each person's own theme, or the database's */
  inheritLabel: string;
  description?: string;
  /** Shown when the picked theme isn't one the person may choose anymore */
  blockedNote: string;
  isDisabled?: boolean;
  /** Help's name for the theme control, as `anchor()` makes it */
  anchorProps?: AnchorProps;
}

/**
 * Picks a theme and color scheme for something other than the person picking: a database that
 * forces its theme, or a public page.  The list holds only the themes the person may choose.  A
 * pick made before the organization narrowed its list still shows, with a note, so nothing
 * changes until someone picks again.  Picking a new theme starts at that theme's own default
 * scheme.
 */
export function ThemePicker({
  value,
  onChange,
  label,
  inheritLabel,
  description,
  blockedNote,
  isDisabled = false,
  anchorProps,
}: ThemePickerProps) {
  const { t } = useLingui();
  const noteId = useId();
  const session = useSession();
  const allowed = appliedSettings(session)?.allowedThemes;
  const selection = useThemeSelection();
  const resolved = value ? (resolveThemePick(value) ?? value) : null;
  const index = useQuery({ queryKey: ['themes', 'index'], queryFn: () => themes.list(), staleTime: Infinity });
  const manifest = useQuery({
    queryKey: ['themes', 'manifest', resolved?.id ?? ''],
    queryFn: () => themes.manifest(resolved!.id),
    enabled: Boolean(resolved),
    staleTime: Infinity,
  });
  const blocked = Boolean(resolved && !themeAllowed(resolved.id, allowed));
  const choices = (index.data ?? []).filter(
    (theme) => themeAllowed(theme.id, allowed) || theme.id === resolved?.id,
  );

  const chooseTheme = (id: string) => {
    selection.cancel();
    if (id === INHERIT) return onChange(null);
    if (id === resolved?.id) return;
    void selection.choose(id, (next) => onChange({ id: next.id, scheme: next.defaultScheme }));
  };
  const scheme = manifest.data && resolveScheme(manifest.data, resolved?.scheme);

  return (
    <div className="rio-theme-picker">
      <div className="rio-theme-picker__fields">
        <div className="rio-theme-picker__theme" {...anchorProps}>
          <Select
            label={label}
            {...(description ? { description } : {})}
            selectedKey={resolved?.id ?? INHERIT}
            isDisabled={isDisabled || !index.data}
            aria-describedby={blocked ? noteId : undefined}
            onSelectionChange={(key) => {
              if (key !== null) chooseTheme(String(key));
            }}
          >
            <ListBoxItem id={INHERIT} textValue={inheritLabel}>
              {inheritLabel}
            </ListBoxItem>
            {choices.map((theme) => (
              <ListBoxItem key={theme.id} id={theme.id} textValue={theme.name}>
                {theme.name}
              </ListBoxItem>
            ))}
          </Select>
        </div>
        {resolved && manifest.data ? (
          <div className="rio-theme-picker__scheme">
            <Select
              label={t({ id: 'themes.picker.scheme', message: 'Color scheme' })}
              filterable={manifest.data.skin === 'mos'}
              selectedKey={scheme}
              isDisabled={isDisabled}
              onSelectionChange={(key) => {
                selection.cancel();
                if (key !== null) onChange({ id: resolved.id, scheme: String(key) });
              }}
            >
              {manifest.data.schemes.map((scheme) => (
                <ListBoxItem key={scheme.id} id={scheme.id} textValue={scheme.name}>
                  {scheme.name}
                </ListBoxItem>
              ))}
            </Select>
          </div>
        ) : null}
      </div>
      <ThemeSelectionFeedback status={selection.status} />
      {manifest.data && scheme ? <ThemePreview manifest={manifest.data} scheme={scheme} /> : null}
      {blocked ? (
        <p id={noteId} className="rio-theme-picker__note" role="note">
          {blockedNote}
        </p>
      ) : null}
    </div>
  );
}
