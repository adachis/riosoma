import copy
import gzip
import json
from math import hypot
from pathlib import Path
import re
from tempfile import TemporaryDirectory
import unittest

import mos_components as components
import mos_themes

BASE_CSS = (components.DATA.parent.parent / 'packages/tokens/src/base.css').read_text()
RIO = set(re.findall(r'(--rio-[a-z0-9-]+)\s*:', BASE_CSS)) | {'--rio-aa-text', '--rio-skin-chrome', '--rio-skin-sidebar'}
FIXTURES = json.loads((components.DATA / 'role-fixtures.json').read_text())
ADAPTER = json.loads(mos_themes.CONFIG.read_text())
LOCK = json.loads(mos_themes.LOCK.read_text())['themes']


def fixture(style):
    entry = FIXTURES['styles'][style]
    common = dict.fromkeys(FIXTURES['common'] + entry['roles'], '0px')
    common.update({role: 'rgb(16 48 80)' for role in components.CHART_SERIES if role in common})
    return {
        'style': style,
        'common': common,
        'default': 'default',
        'aliases': {'saved': 'default'},
        'schemes': {
            scheme: {'palette': palette, 'tokens': {}}
            for scheme, palette in entry['schemes'].items()
        },
    }


def block_for(css, selector):
    return next(block.split('{', 1)[1] for block in css.split('}') if selector in block)


class ProfileCoverageTests(unittest.TestCase):
    def test_every_style_and_family_emits_with_projected_roles(self):
        profiles = components.load_profiles()
        self.assertEqual(len(profiles), 47)
        self.assertEqual(set(profiles), set(FIXTURES['styles']))
        self.assertEqual(len(components.PARTS), 12)
        for style, profile in profiles.items():
            with self.subTest(style=style):
                source = fixture(style)
                css = components.component_css(profile, source, RIO)
                self.assertTrue(css.startswith('/* Component tokens */\n@layer rio.theme {'))
                for prefix in (
                    'button', 'field', 'check', 'card', 'rail', 'overlay',
                    'tab', 'grid', 'status', 'type', 'identity', 'motion',
                ):
                    self.assertIn(f'--rio-c-{prefix}-', css)

    def test_missing_style_and_family_are_rejected(self):
        records = list(copy.deepcopy(components.load_profiles()).values())
        with TemporaryDirectory(dir=components.DATA.parent) as temporary:
            path = Path(temporary) / 'profiles.json'
            path.write_text(json.dumps(records[:-1]))
            with self.assertRaisesRegex(ValueError, '47 rollout styles'):
                components.load_profiles(path)
            path = path.with_name('missing-family.json')
            records[0].pop('motion')
            path.write_text(json.dumps(records))
            with self.assertRaisesRegex(ValueError, 'incomplete motion'):
                components.load_profiles(path)

    def test_catalog_budget_and_integration(self):
        for style in LOCK:
            with self.subTest(style=style):
                source = LOCK[style]
                theme, _, _ = mos_themes.build(style, source, ADAPTER[style], {}, lambda css: css)
                with_components = components.append(theme, source)
                added_bytes = (len(gzip.compress(with_components.encode(), mtime=0)) -
                               len(gzip.compress(theme.encode(), mtime=0)))
                self.assertLessEqual(added_bytes, 3072)
                self.assertIn('--rio-c-identity-tile-fill:', with_components)
                self.assertIn('--rio-c-button-primary-fill:', with_components)


class ProfileNormalizationTests(unittest.TestCase):
    def setUp(self):
        self.source = fixture('bauhaus')
        self.roles = RIO | self.source['common'].keys()
        self.profile = copy.deepcopy(components.load_profiles()['bauhaus'])

    def test_hover_only_emits_paint_and_keeps_resting_edge_width(self):
        self.profile['buttons']['primary']['hover'].update({
            'transform': 'translate(-40px, -40px)',
            'radius': '900px',
            'tracking': '0.25em',
            'border': '20px solid var(--ds-focus-ring)',
        })
        tokens = components.project(self.profile, self.roles)
        self.assertIn('2px solid', tokens['--rio-c-button-primary-edge'])
        self.assertEqual(tokens['--rio-c-button-primary-edge-color-hover'], 'var(--rio-aa-focus)')
        self.assertIn('--rio-c-button-primary-shadow-hover', tokens)
        self.assertFalse(any(name.endswith(('transform-hover', 'radius-hover', 'tracking-hover')) for name in tokens))

    def test_underlined_fields_keep_logical_edges_and_a_full_focus_ring(self):
        source = fixture('psone')
        tokens = components.project(components.load_profiles()['psone'], RIO | source['common'].keys())
        self.assertEqual(tokens['--rio-c-field-edge'], '0px none')
        self.assertEqual(tokens['--rio-c-field-block-end'], '2px dashed var(--rio-aa-border)')
        self.assertEqual(tokens['--rio-c-field-select-edge'], '1px solid var(--rio-aa-border)')
        self.assertNotIn('--rio-c-field-select-block-end', tokens)
        self.assertEqual(tokens['--rio-c-field-invalid-ink'], 'var(--rio-aa-danger-text)')
        self.assertNotIn('--rio-c-field-block-edges', tokens)

    def test_thick_field_borders_report_their_combined_block_width(self):
        def project(style):
            return components.project(components.load_profiles()[style], RIO | fixture(style)['common'].keys())

        tokens = project('retro-game-manual')
        self.assertEqual(tokens['--rio-c-field-edge'], '4px solid var(--rio-aa-border)')
        self.assertEqual(tokens['--rio-c-field-block-edges'], '8px')
        self.assertEqual(project('brutalist-neo')['--rio-c-field-block-edges'], '6px')
        self.assertEqual(project('london')['--rio-c-field-block-edges'], '3px')
        self.assertNotIn('--rio-c-field-block-edges', project('bubble'))

    def test_public_surfaces_keep_logical_frames_and_print_safe_rule(self):
        tokens = components.project(self.profile, self.roles)
        self.assertEqual(tokens['--rio-c-public-quote-inline-start'], '6px solid var(--rio-aa-accent-text)')
        self.assertEqual(tokens['--rio-c-public-print-rule-edge'], '3pt solid currentcolor')
        self.assertNotIn('--rio-c-public-print-rule-fill', tokens)

    def test_press_keeps_translation_and_caps_diagonal_travel(self):
        transform = components.press_translation('translate(4px, -3px) scale(.97)')
        x, y = map(float, re.findall(r'([\d.-]+)px', transform))
        self.assertLessEqual(hypot(x, y), 2)
        self.assertEqual((x, y), (1.6, -1.2))
        self.assertEqual(components.press_translation('translateY(1px) scale(.97)'), 'translate(0px, 1px)')
        self.assertEqual(components.press_translation('scale(.97)'), 'none')
        self.assertEqual(components.press_translation('translate(12%, 2px)'), 'none')

    def test_button_press_easing_bounds_overshoot_in_both_directions(self):
        self.assertEqual(components.button_press_easing('cubic-bezier(.3, 1.4, .6, -.2)'),
                         'cubic-bezier(0.3, 1, 0.6, 0)')
        self.assertEqual(components.button_press_easing('steps(4)'), 'steps(4)')

    def test_typography_limits_ornament_to_short_text(self):
        self.profile['typography']['body'].update(family='VT323, monospace', size='10px')
        self.profile['textInputsAndSelects']['input']['type'].update(family='Silkscreen, monospace', size='12px')
        self.profile['buttons']['primary']['label'].update(family='Silkscreen, monospace', size='11px')
        self.profile['typography']['eyebrow'].update(size='10px')
        tokens = components.project(self.profile, self.roles)
        self.assertEqual(tokens['--rio-c-type-body-size'], '16px')
        self.assertEqual(tokens['--rio-c-type-body-font'], 'system-ui, sans-serif')
        self.assertEqual(tokens['--rio-c-field-type-size'], '16px')
        self.assertEqual(tokens['--rio-c-field-type-font'], 'system-ui, sans-serif')
        self.assertEqual(tokens['--rio-c-button-label-size'], '12px')
        self.assertEqual(tokens['--rio-c-button-label-font'], 'Silkscreen, monospace')
        self.assertEqual(tokens['--rio-c-type-eyebrow-size'], '12px')

    def test_inversion_uses_the_same_accessible_pair_in_reverse(self):
        source = fixture('system-7')
        tokens = components.project(components.load_profiles()['system-7'], RIO | source['common'].keys())
        self.assertEqual(tokens['--rio-c-button-primary-fill-press'], 'var(--rio-aa-text)')
        self.assertEqual(tokens['--rio-c-button-primary-ink-press'], 'var(--rio-aa-c-inverse)')
        self.assertEqual(tokens['--rio-aa-c-inverse'], 'var(--rio-bg)')
        self.assertTrue(all(value.startswith('var(--rio-aa-') for key, value in tokens.items()
                            if '-ink' in key and key.startswith('--rio-c-')))

    def test_inverse_toolbar_actions_use_readable_ink(self):
        source = fixture('persona')
        tokens = components.project(components.load_profiles()['persona'], RIO | source['common'].keys())
        for action in ('secondary', 'icon'):
            self.assertEqual(tokens[f'--rio-c-button-{action}-fill'], 'var(--rio-aa-text)')
            self.assertEqual(tokens[f'--rio-c-button-{action}-ink'], 'var(--rio-aa-c-inverse)')
        self.assertEqual(tokens['--rio-aa-c-inverse'], 'var(--rio-bg)')

    def test_rail_uses_the_checked_chrome_fill(self):
        source = fixture('magazine')
        tokens = components.project(components.load_profiles()['magazine'], RIO | source['common'].keys())
        self.assertEqual(tokens['--rio-c-rail-fill'], 'var(--rio-skin-chrome)')

    def test_choice_geometry_and_scheme_ink_are_projected(self):
        css = components.component_css(self.profile, self.source, RIO)
        default = block_for(css, ':where(:root, [data-scheme])')
        midnight = block_for(css, '[data-scheme="bauhaus-midnight"]')
        self.assertIn('--rio-c-check-mark-custom:block;', default)
        self.assertIn('--rio-c-check-mark-tick:none;', default)
        self.assertIn('--rio-c-switch-track-size-inline:52px;', default)
        self.assertIn('--rio-c-switch-off-thumb-radius:0px;', default)
        self.assertIn('--rio-c-switch-on-thumb-edge:1px solid var(--rio-aa-text);', default)
        self.assertIn('--rio-c-segment-indicator-fill:var(--ds-selection);', default)
        self.assertIn('--rio-c-segment-selected-ink:var(--rio-bg);', midnight)

    def test_selected_listbox_accent_resets_when_the_native_ink_fails_aa(self):
        for scheme, palette in self.source['schemes'].items():
            palette['tokens'].update({
                '--ds-accent-fill': 'rgb(255 255 255)',
                '--ds-on-accent': 'rgb(0 0 0)' if scheme == 'default' else 'rgb(180 180 180)',
            })
        css = components.component_css(self.profile, self.source, RIO)
        default = block_for(css, ':where(:root, [data-scheme])')
        alternate = block_for(css, '[data-scheme="bauhaus-midnight"]')
        self.assertIn('--rio-c-listbox-selected-fill:var(--rio-accent);', default)
        self.assertIn('--rio-c-listbox-selected-ink:var(--rio-aa-on-accent);', default)
        self.assertIn('--rio-c-listbox-selected-fill:initial;', alternate)
        self.assertIn('--rio-c-listbox-selected-ink:initial;', alternate)

    def test_overlay_states_keep_their_contrasting_paint(self):
        source = fixture('system-7')
        tokens = components.project(components.load_profiles()['system-7'], RIO | source['common'].keys())
        self.assertEqual(tokens['--rio-c-overlay-menu-item-fill-hover'], 'var(--rio-aa-text)')
        self.assertEqual(tokens['--rio-c-overlay-menu-item-ink-hover'], 'var(--rio-aa-c-inverse)')
        self.assertIn('--rio-c-overlay-rail-ornament-before-motif', tokens)
        self.assertEqual(tokens['--rio-c-overlay-rail-title-align'], 'center')
        self.assertNotIn('--rio-c-overlay-drawer-edge', tokens)

    def test_notification_keeps_its_ink_and_block_edge_in_all_schemes(self):
        source = fixture('document')
        tokens = components.project(components.load_profiles()['document'], RIO | source['common'].keys())
        self.assertEqual(tokens['--rio-c-status-toast-fill'], 'var(--ds-doc-toast-bg)')
        self.assertEqual(tokens['--rio-c-status-toast-ink'], 'var(--ds-doc-toast-fg)')
        self.assertEqual(tokens['--rio-c-status-toast-marker-block'], '4px')
        self.assertEqual(tokens['--rio-c-status-toast-marker-inline'], '0px')

    def test_shadowless_overlays_override_the_application_defaults(self):
        source = fixture('brutalist')
        tokens = components.project(components.load_profiles()['brutalist'], RIO | source['common'].keys())
        self.assertEqual(tokens['--rio-c-overlay-popover-shadow'], 'none')
        self.assertEqual(tokens['--rio-c-overlay-dialog-shadow'], 'none')
        self.assertEqual(tokens['--rio-c-status-toast-shadow'], 'none')

    def test_toolbar_action_fill_preserves_the_checked_state_pair(self):
        profiles = components.load_profiles()
        for style, state, fill, ink in (
                ('brutalist', '-press', 'var(--rio-accent)', 'var(--rio-aa-on-accent)'),
                ('holographic', '-hover', 'var(--rio-surface-raised)', 'var(--rio-aa-text)'),
                ('holographic', '-press', 'var(--rio-surface-sunken)', 'var(--rio-aa-text)'),
                ('maximalist', '', 'var(--ds-identity-fill)', 'var(--ds-on-identity)'),
                ('pop-art', '', 'var(--ds-ambient-fill)', 'var(--ds-on-ambient)')):
            with self.subTest(style=style):
                tokens = components.project(profiles[style], RIO | fixture(style)['common'].keys())
                self.assertEqual(tokens[f'--rio-c-button-secondary-fill{state}'], fill)
                self.assertEqual(tokens.get(f'--rio-c-button-secondary-ink{state}',
                                            tokens.get('--rio-c-button-secondary-ink', 'var(--rio-aa-text)')), ink)

    def test_selected_rail_stripe_is_a_logical_edge(self):
        source = fixture('psone')
        tokens = components.project(components.load_profiles()['psone'], RIO | source['common'].keys())
        self.assertEqual(tokens['--rio-c-rail-item-selected-edge-inline-start'],
                         '3px solid var(--rio-aa-focus)')
        self.assertNotIn('--rio-c-rail-item-selected-shadow', tokens)

    def test_inverse_rail_pairs_its_fill_and_ink(self):
        source = fixture('museo')
        tokens = components.project(components.load_profiles()['museo'], RIO | source['common'].keys())
        self.assertEqual(tokens['--rio-c-rail-item-selected-fill'], 'var(--rio-aa-text)')
        self.assertEqual(tokens['--rio-c-rail-item-selected-ink'], 'var(--rio-aa-c-inverse)')

    def test_chart_series_use_palette_swatches_and_reset_at_nested_boundaries(self):
        source = fixture('art-deco')
        profile = copy.deepcopy(components.load_profiles()['art-deco'])
        profile['dataGrid']['chartSeriesPalettes'] = [profile['defaultPalette']]
        source['common'].update(zip(components.CHART_SERIES, (
            'rgb(170 102 51)', 'rgb(48.9513 88.0755 119.6615)', 'rgb(0 128 255)',
        )))
        css = components.component_css(profile, source, RIO)
        self.assertIn('--rio-c-grid-chart-series:#a63 #315878 #0080ff;', css)
        self.assertIn('--rio-c-grid-chart-series:initial;', css)

    def test_motion_uses_profile_timing_and_zeroes_nested_schemes(self):
        self.profile['motion']['hover']['duration'] = '212ms'
        css = components.component_css(self.profile, self.source, RIO)
        reduced = css.split('@media (prefers-reduced-motion: reduce)')[1]
        self.assertIn('--rio-c-motion-hover-duration:212ms;', css)
        self.assertIn('--rio-c-motion-hover-duration:0ms;', reduced)
        self.assertIn('--rio-c-motion-dialog-enter-duration:0ms;', reduced)
        self.assertIn('--rio-c-button-press-transform:none;', reduced)
        self.assertIn('[data-scheme][data-scheme]', reduced)

    def test_palette_override_recursive_merge_and_nested_resets(self):
        style = 'art-deco'
        profile = copy.deepcopy(components.load_profiles()[style])
        css = components.component_css(profile, fixture(style), RIO)
        light = block_for(css, '[data-scheme="art-deco-boudoir"]')
        default = block_for(css, ':where(:root, [data-scheme])')
        self.assertIn('--rio-c-button-icon-fill-hover:var(--ds-material-f28482-a100);', light)
        self.assertIn('--ds-material-c9a227-a100:initial;', light)
        self.assertIn('--ds-material-f28482-a100:initial;', default)
        self.assertIn('--rio-c-button-label-tracking:0.18em;', css)
        self.assertEqual(components.merge({'x': {'a': [1, 2], 'b': 1}}, {'x': {'a': [3], 'b': None}}),
                         {'x': {'a': [3]}})


class ValueValidationTests(unittest.TestCase):
    def test_role_names_and_expressions_are_validated(self):
        roles = {'--ds-edge', '--rio-aa-text'}
        components.validate_value('linear-gradient(90deg, var(--ds-edge), transparent)', roles)
        for value in ('var(--ds-typo)', 'var(--rio-typo)', 'var(--foreign)',
                      'var(--ds-edge, red)', 'url(https://example.invalid/image)',
                      '1px; color:red', 'calc(1px + 2px', 'red', 'inherit', 'env(foo)'):
            with self.subTest(value=value), self.assertRaises(ValueError):
                components.validate_value(value, roles)

    def test_reference_must_exist_in_the_specific_palette(self):
        source = fixture('bauhaus')
        source['schemes']['default']['tokens']['--ds-fixture-edge'] = '0px'
        profile = copy.deepcopy(components.load_profiles()['bauhaus'])
        profile['paletteOverrides']['bauhaus-midnight']['buttons'] = {
            'primary': {'shadow': '4px 4px 0 var(--ds-fixture-edge)'},
        }
        with self.assertRaisesRegex(ValueError, r'bauhaus-midnight: undefined roles: --ds-fixture-edge'):
            components.component_css(profile, source, RIO)


if __name__ == '__main__':
    unittest.main()
