# Themes

Riosoma projects all 47 themes and 441 color schemes from the mOS Design System 2.0.  The generator source for this document is `tools/themes-readme.md`.

## The contract

- Load one `themes/<theme>/theme.css` at a time.  It defines the semantic colors, fonts, geometry, and visual roles used by Riosoma.
- Set `data-scheme="<scheme>"` on the page root or a nested container.  The root uses the house scheme when the attribute is absent.  An unknown scheme falls back to the house scheme, including on a nested container.  A nested container without the attribute inherits its parent’s palette.
- Set `data-theme="<theme>"` and `data-theme-skin="mos"` on the root when applying a theme.  The switchers set both attributes.  Component adapters use the skin attribute.
- Each entry in `theme.json` records the upstream `palette`, its `appearance`, and its style-local scheme ID.  `defaultScheme` gives the house scheme.  `defaultSchemes` records the registry default for each available appearance.  When the requested appearance is unavailable, use `defaultScheme`.
- A `schemeAliases` entry resolves a legacy ID to the same styling on a root or nested container.  The picker lists the canonical schemes.  `aliases.json` records renamed themes, legacy defaults, scheme aliases, and scheme/mode tuples for migration.  Light and dark are explicit palettes.  Retro Neon Future’s former `crt` mode maps to Phosphor CRT.
- A matching legacy `data-mode` selects the same palette before the manifest loads.  With only `data-mode`, its lookup starts at the theme's legacy default.  Switchers replace the legacy attributes with the canonical scheme when the manifest arrives.

Every stylesheet puts its rules inside `@layer rio.theme`.  Declare the app’s layer order before loading a theme.

```css
@layer rio.defaults, rio.theme, rio.base, rio.components, rio.app;
```

## Updating the mOS themes

1. Review the source and profile changes in `tools/mos-theme-adapter.json` and `tools/mos-scheme-map.tsv`.  The latter preserves reviewed legacy selections.  Use the canonical mOS `payload` path.
2. Run `python3 tools/mos_themes.py <payload>` to refresh the projection and its source fingerprints.  Review the diff in `tools/mos-theme-lock.json`, including all changed input hashes.  Run the same command with `--check` to compare a payload with the checked-in lock.
3. Run the browser build and review the semantic baseline and font notices.  Check the shared remap with `node tools/theme_remap.mjs --check`.  Migration 0156 pins the generated rollout snapshot.  Confirm the transfer budgets with `node tools/measure_theme_fonts.cjs --budgets`.
4. Set `RIOSOMA_MOS_PAYLOAD` to point the lock check at a reviewed payload checkout and compare its sources for drift.  Without it, the check validates the checked-in recipe and reviewed stylesheet hashes.  Generation uses checked-in inputs in either environment.

## Component adapter roles

Keep the existing `--rio-*` semantic colors and `--rio-aa-*` foregrounds in component rules.  Read skin roles where the component owns the state or surface being styled.  Role values resolve at the active palette boundary.

| Roles | Intended use |
| --- | --- |
| `--rio-skin-border-width`, `--rio-skin-control-radius`, `--rio-skin-check-radius`, `--rio-skin-panel-radius`, `--rio-skin-overlay-radius`, `--rio-skin-height[-sm/-lg]`, `--rio-skin-space-1` through `--rio-skin-space-10` | Control frames, corner profiles, and density.  Keep the application’s target and spacing minima. |
| `--rio-skin-elevation-1` through `--rio-skin-elevation-10`, `--rio-skin-shadow-*`, `--rio-skin-panel-frame` | Component and state shadows.  The existing button, field, panel, popover, dialog, and toast aliases retain their meanings. |
| `--rio-skin-title-weight` (also `--rio-skin-heading-weight`), `--rio-skin-title-size`, `--rio-skin-ui-weight`, `--rio-skin-eyebrow-*`, `--rio-skin-figure-*`, `--rio-skin-control-type`, `--rio-skin-line-height` | Title, label, readout, and control typography.  Preserve decimal alignment and input legibility in the grid. |
| `--rio-skin-sidebar`, `--rio-skin-chrome`, `--rio-skin-overlay-surface`, `--rio-skin-field-surface`, `--rio-skin-table-header`, `--rio-skin-line`, `--rio-skin-scrim` | Component fills and separators.  Verify foreground contrast on the actual painted surface when adopting a role. |
| `--rio-skin-chrome-image`, `--rio-skin-dialog-image`, `--rio-skin-chrome-size`, `--rio-skin-active-rule` | Palette-driven CSS ornament for rails, borders, and inert panels.  Keep ornaments away from reading and input surfaces. |
| `--rio-skin-press`, `--rio-skin-press-filter`, `--rio-skin-duration-*`, `--rio-skin-ease*`, `--rio-skin-stagger` | Press geometry and timings.  Component reduced-motion and forced-colors rules still own those behaviors. |

The mOS desktop behind an app window can use a different ink polarity from its content.  Nine Maximalist, mOS, and Y2K palettes project their window face as the Riosoma page background to keep the shared text contract readable.  The raw canvas remains available as `--rio-skin-canvas`.  The same rule applies to the current app chrome where mOS uses separate menubar ink.  Its raw fill remains available as `--rio-skin-menubar`.  Sketch exposes its light default because the registry’s designated dark default is itself a light palette.

## mOS component tokens

`tools/mos-components/profiles.json` is the build input for the 47 reviewed styles.  It contains the 12 component families, the default palette ID, and the reference palette overrides.  `paint.json` records app paint adaptations such as edge-only foil, the Art Deco inset frame, and System 7's dither trim.  The theme lock records the additional palette roles needed by the component profiles.  The compiler emits only the additional roles used by its CSS and restricts its font stacks to the reviewed faces for each theme.

The generated properties use `--rio-c-<family>-<part>-<property>`.  A part can include a subpart, such as `field-select-type` or `grid-header-label`.  For a family with one default part, the part can be implicit, as in `--rio-c-card-edge`.  The family map and supported fields are defined in `tools/mos_components.py`.

| Family | Parts and token examples |
| --- | --- |
| Button | `primary`, `secondary`, `quiet`, `icon`, `disabled`, `loading`, and `label`.  Examples include `--rio-c-button-primary-shadow`, `--rio-c-button-primary-shadow-hover`, `--rio-c-button-press-transform`, and `--rio-c-button-label-case`. |
| Field | Input with optional `select`, `area` and `invalid` paint.  `--rio-c-field-edge` and `--rio-c-field-block-end` paint the control frame.  `--rio-c-field-block-edges` adds up the frame's top and bottom border widths when they aren't 2px, so a phone frame can grow to keep its fingertip-sized buttons inside thick borders.  `--rio-c-field-type-size` and `--rio-c-field-label-font` style working text and short labels. |
| Checkbox, radio and switch | `check`, `radio` and `switch` publish the mark and track/thumb paint.  Examples include `--rio-c-check-mark-custom` and `--rio-c-switch-track-size-inline`. |
| Card and panel | `--rio-c-card-edge`, `--rio-c-card-shadow`, and `--rio-c-card-motif` carry the frame and optional trim.  The `panel` and `heading` parts carry differing values. |
| Navigation and top bar | `--rio-c-rail-fill`, `--rio-c-rail-motif`, and `--rio-c-rail-title-fill` style the top bar.  The `side`, `item`, `item-selected` and `toolbar` parts cover navigation and internal rails. |
| Menus, popovers, dialogs and drawers | The `overlay` family publishes `menu`, `popover`, `dialog`, `drawer`, `rail` and `scrim` parts.  `--rio-c-overlay-dialog-shadow` is the dialog frame shadow. |
| Tabs and segmented controls | `tab` and `segment` publish the rail, indicator, inactive and selected paint plus label type.  `--rio-c-tab-indicator-height` applies to the painted indicator. |
| Grid | `frame`, `header`, `row`, `line`, `gutter` and `seam` carry paint such as `--rio-c-grid-header-fill`.  Grid Core owns row heights, frozen panes and scroll geometry. |
| Toast and status | `toast`, `ok`, `warn`, `bad` and `info` publish frames and marker paint, including `--rio-c-status-toast-semantic-marker-width`.  The component owns the status glyph and live announcement. |
| Typography | `type` publishes `display`, `title`, `eyebrow`, `body`, `figure` and `mono`.  Read `--rio-c-type-body-font` and `--rio-c-type-body-size` for prose and data. |
| Identity | `--rio-c-identity-tile-fill`, `-ink`, `-edge`, `-radius`, `-shadow` and `-motif` style the shared database icon. |
| Motion | `motion` publishes hover, press, and enter/exit duration and easing for popovers, dialogs and toasts.  For example, `--rio-c-motion-press-duration` is the button paint duration. |

Paint tokens use CSS colors from projected `--ds-*` and Riosoma roles, local material colors, and the reviewed CSS expression vocabulary.  Borders are shorthands, with logical sides such as `-edge-block-end` where the profile specifies individual edges.  A `-motif` is a CSS image for an inert edge or ornament.  Reserve a solid bed for text and put decorative clipping on a paint layer.  Use the AA text tier when a part has no specific ink token, and use the component's existing focus, layout and accessibility behavior.

The compiler emits shared declarations on the root and each scheme boundary in `rio.theme`.  It applies palette overrides recursively and resets removed properties at nested scheme boundaries.  Missing optional paint uses the component fallback.  Select and textarea paint can fall back to the field, panel to card, drawer to dialog, and menu to popover.  Hover can change fill, ink, shadow, motif or edge color.  Press can also translate the paint up to two CSS pixels.  Keep the control's hit area and focus ring on the original box.  Text sizes are at least 16px for reading and 12px for supplemental captions and labels.  Keep ornamental faces on short labels, identity and display.  Reduced motion sets the component durations to zero and clears press translation.

All 47 themes publish component tokens for their full palette sets, including saved scheme aliases.  The build checks the added gzip bytes against a 3 KiB limit per stylesheet.

## Prose scoping

Add `rio-prose` to help text, rich text, and published page containers.  Theme element styles apply to that container and its descendants.  Page styles from `html`, `body`, and `:root` apply to the container itself.  The scheme attribute can be on the container or an ancestor.  The added scope uses `:where(…)` so specificity does not grow.

Theme variables stay available throughout the app.  Rules that mix variables with element styling are split.  Theme classes, font faces, and keyframes keep their existing rules.  Plain app elements outside prose keep their unthemed styles, apart from inherited `color-scheme`.

The browser checks compare plain elements outside prose with an unthemed page.  They also check paragraph and heading fonts and text colors against the projected design inside prose.  Both checks run for every theme's default scheme and a dark scheme when one exists.

## What the build guarantees

The build loads every theme in headless Chromium and fails if any of these break:

- An untagged page matches `data-scheme="<default>"` exactly.
- Every scheme changes something, and no two schemes in a theme are identical.
- A scheme set on a nested container resolves the same as it does on `<html>`.
- Every `--rio-*` semantic variable (below) matches `tools/semantic-baseline.json` in every scheme.  Intentional foreground corrections update this snapshot.  Original decorative colors can have lower contrast.  Generated foregrounds must meet their guarantees.

- No stylesheet imports another stylesheet or requests a remote URL.
- Every rule stays in the rio.theme layer, and no declaration has an `!important` flag.
- Component colors win on buttons, links, headings, inputs, the body, and universal selectors.
- Every legibility variable resolves and meets its contrast guarantee in every scheme, on the page root and nested containers.
- Every font family is open-licensed or a generic system fallback.  Each font file comes from a reviewed Google Fonts stylesheet, is listed in `remoteFonts`, and matches its checked-in SHA-256 fingerprint.  Missing or altered font files fail the browser build.

The results of the last run are in `verify-report.json`.

## Files

| Path | What it is |
| --- | --- |
| `index.json` | Every theme with its default schemes and scheme count |
| `aliases.json` | Compatibility data for theme IDs, schemes, and legacy modes |
| `<theme>/theme.json` | Canonical palettes, defaults, scheme aliases, and assets |
| `<theme>/theme.css` | The theme’s projected tokens, type, and legibility roles |
| `<theme>/assets/` | Reviewed WOFF2 files listed by each manifest |
| `rio-theme.js` | A small vanilla switcher |
| `verify-report.json` | The browser check results |
| `FONT-LICENSES.md` | Families in use, verified licenses, copyright notices, and full license text |
| `FONT-ASSET-REMOVALS.md` | Retired bundled font files to remove from an older asset copy |

A scheme’s `appearance` comes from the mOS registry and sets the browser’s `color-scheme`.

## Switching themes in the browser

```html
<script src="themes/rio-theme.js"></script>
<script>
  await RioTheme.setTheme('bauhaus', { scheme: 'midnight' });
  RioTheme.setScheme('werkbund', document.querySelector('#preview'));
  const { themes } = await RioTheme.list();                       // index.json
</script>
```

`setTheme` loads the new stylesheet before removing the old one, so the page never flashes unstyled.  An unknown scheme falls back to the theme’s house scheme.

## Fonts and art

The theme manifests list the WOFF2 files shipped with the catalog.  The font gate verifies each stylesheet and file against its SHA-256, requires an accepted open license, and generates the shared copyright notices.  Platform font names become generic stacks.  Industrial uses Roboto and Roboto Condensed.  Editorial styles that specify Bodoni 72 or Didot use Bodoni Moda.  Each style ships the reviewed faces used by its projected roles.  Selective script subsets keep the package small, with platform fallback for other writing systems.

For new or replaced font sources, review the stylesheet returned by Google Fonts and the family license, and record the binary hashes.

```bash
python3 tools/mos_themes.py <payload> --refresh-fonts
python3 tools/build_themes.py --no-browser
python3 tools/fetch_theme_assets.py --remote-fonts --record-font-hashes
python3 tools/build_themes.py
node --test tools/font_license_gate.test.cjs
```

Commit the new stylesheet and its hash in `tools/font-cache/` and the exact files listed in the changed manifests.  The normal browser build and release image use those local files.  `--no-browser` permits absent binary assets while preparing a font update.  The full build and release staging validate every referenced binary.

The profile motifs are CSS gradients and rules derived from the palette.  Illustrations, wallpapers, desktop sprites, and unverified fonts are outside the projection.

## Rebuilding

```bash
python3 tools/build_themes.py                    # build, then run the browser checks
python3 tools/build_themes.py --no-browser       # build only
python3 tools/build_themes.py --update-baseline  # accept intended color changes
```

Every semantic color is compared against `tools/semantic-baseline.json`, so an accidental change fails the build.  When a change is intended, such as a new color scheme, rebuild with `--update-baseline` and review the one-line-per-theme diff before committing.

The browser checks need Node and Playwright.  Run `pnpm install && pnpm exec playwright install --only-shell chromium` once per machine to set them up.

## Semantic variables

The projection maps mOS roles onto Riosoma’s semantic colors and fonts.  The legibility tier supplies readable foregrounds.

| Variable | Meaning |
| --- | --- |
| `--rio-bg` | Page background, the surface body text sits on |
| `--rio-surface` | Cards, panels, and sheets |
| `--rio-text` | Body text |
| `--rio-text-muted` | Secondary text |
| `--rio-border` | Default border and divider color |
| `--rio-accent` | The primary action color |
| `--rio-on-accent` | Text and icons on `--rio-accent` |
| `--rio-link` | Links |
| `--rio-focus` | Focus rings |
| `--rio-success`, `--rio-warning`, `--rio-danger`, `--rio-info` | Status colors |
| `--rio-font-body`, `--rio-font-display`, `--rio-font-mono` | Font stacks |
| `--rio-radius` | Default corner radius (`0px` in square-cornered systems) |

They follow the scheme automatically, including on nested containers.  Each theme's `theme.json` records where every variable comes from under `semantic`.

The mOS roles mapped by `tools/semantic.py` come directly from the registry and its token sheets.  The projection includes dependencies of each mapped role and recalculates them at every scheme boundary.

## Legibility tier

The `--rio-aa-*` variables keep text, icons, focus rings, and control boundaries readable.  Use them wherever contrast matters.  The semantic `--rio-text`, `--rio-text-muted`, and `--rio-on-accent` tokens also resolve to their generated foregrounds.  Original theme variables and semantic fill colors stay unchanged.  The `--rio-ink` token retains the original body color for derived fills and decoration.

Text is checked on page, card, raised, sunken, and interaction fills.  When those fills leave no readable foreground, generation reduces the shared tint strengths from the maximum percentages in `tools/theme_config.json`.  The generated `--rio-legible-*-tint` values follow each scheme.

| Variable | Minimum contrast |
| --- | --- |
| `--rio-aa-on-accent` | 4.5:1 against `--rio-accent` |
| `--rio-aa-text` | 4.5:1 against page, card, raised, sunken, hover, pressed, and selected backgrounds |
| `--rio-aa-accent-text` | 4.5:1 against both `--rio-bg` and `--rio-surface` |
| `--rio-aa-text-muted` | 4.5:1 against page, card, raised, sunken, hover, pressed, and selected backgrounds |
| `--rio-aa-link` | 4.5:1 against both page and card backgrounds |
| `--rio-aa-focus` | 3:1 against both page and card backgrounds |
| `--rio-aa-border` | 3:1 against both page and card backgrounds for form-control boundaries |
| `--rio-aa-success-text`, `--rio-aa-warning-text`, `--rio-aa-danger-text`, `--rio-aa-info-text` | 4.5:1 against page, card, raised, sunken, hover, and pressed backgrounds |
| `--rio-aa-on-success`, `--rio-aa-on-warning`, `--rio-aa-on-danger`, `--rio-aa-on-info` | 4.5:1 against the matching status fill |

Passing design colors stay unchanged.  Derived fills require an additional 0.1 margin for browser rounding.  Other colors keep their OKLCH hue and change lightness by the smallest amount that reaches the target plus 0.1.  Chroma decreases only as needed to stay in sRGB.  Translucent colors are checked over each background.  An adjusted translucent color starts from its visible color on the page and becomes opaque.

For text on a fill, the build tries the original on-color, body text, and page color in that order.  It then adjusts the original on-color before trying black and white.  A status without its own on-color starts from `--rio-on-accent`.

Each manifest records `legibility` as scheme → `default` → variable → value, including foreground colors and tint percentages.  `legibilityAdjusted` counts color adjustments.  `legibilityOnColors` records the status on-color sources.

The build resolves colors in Chromium, writes the tier inside the theme layer, and reloads it for verification.  `--no-browser` preserves the last generated tier and cannot refresh it.  The defaults layer provides semantic aliases for older stylesheets, without a contrast guarantee.

The tokens package exports `contrastRatio(a, b)`, `adjustForContrast(color, backgrounds, target)`, and `legibleOn(fill, candidates, target)` for custom brand colors.  Inputs are opaque three-digit or six-digit sRGB hex colors.  Results are six-digit hex colors, or `null` when the required contrast cannot be reached.  Adjustment requires the extra 0.1 margin.  Candidates for `legibleOn` are the original on-color, body text, and page color in that order.  Both implementations must match the shared vectors in `tools/legibility-vectors.json`.
