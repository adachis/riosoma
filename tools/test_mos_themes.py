import json
import os
import unittest
from pathlib import Path
from unittest.mock import patch

import mos_themes
import semantic


class MosThemeTests(unittest.TestCase):
    def setUp(self):
        self.adapter = json.loads(mos_themes.CONFIG.read_text(encoding='utf-8'))
        self.lock = json.loads(mos_themes.LOCK.read_text(encoding='utf-8'))

    def test_projection_covers_kept_catalog_and_mode_map(self):
        themes = self.lock['themes']
        self.assertEqual(len(themes), 47)
        self.assertEqual(sum(len(t['schemes']) for t in themes.values()), 441)
        self.assertEqual(len({s['palette'] for t in themes.values() for s in t['schemes'].values()}), 441)
        self.assertEqual(set(themes), set(self.adapter))
        self.assertEqual(set(semantic.MOS_TOKENS), set(semantic.TOKENS))
        renamed = {entry['legacyId']: theme for theme, entry in self.adapter.items() if 'legacyId' in entry}
        self.assertEqual(renamed, {'industrial-retrofuturism': 'industrial', 'retro-neo-future': 'retro-neon-future'})
        crt = themes['retro-neon-future']['legacyModes']
        self.assertEqual({row['crt'] for row in crt.values()}, {'phosphor-crt'})

    def test_reviewed_defaults_and_fallbacks(self):
        fixtures = Path(__file__).with_name('fixtures') / 'mos-defaults.json'
        for theme, fixture in json.loads(fixtures.read_text(encoding='utf-8')).items():
            with self.subTest(theme=theme):
                locked = self.lock['themes'][theme]
                self.assertEqual(locked['defaultSchemes'], fixture['defaults'])
                self.assertEqual(locked['default'], fixture['fallback'])
                for old, new in fixture['aliases'].items():
                    self.assertEqual(locked['aliases'][old], new)
                for mode, scheme in fixture['defaults'].items():
                    self.assertEqual(locked['schemes'][scheme]['mode'], mode)

    def test_alias_collisions_and_missing_palettes_require_review(self):
        variants = {'one': {'palette': 'sample-one'}, 'two': {'palette': 'sample-two'}}
        row = {'scheme': 'one', 'mode': 'default', 'palette': 'sample-two'}
        with self.assertRaisesRegex(ValueError, 'collides with a canonical scheme'):
            mos_themes.aliases_for('sample', variants, [row])
        with self.assertRaisesRegex(ValueError, 'targets missing palette'):
            mos_themes.aliases_for('sample', variants, [dict(row, palette='absent')])

    def test_compacts_rgb_channels_without_rounding_geometry(self):
        value = '0.175123px 0 rgb(27.207138 35.66674 49.212415 / 0.123456)'
        self.assertEqual(mos_themes.compact_rgb(value), '0.175123px 0 rgb(27.2071 35.6667 49.2124 / 0.1235)')

    def test_offline_projection_and_online_source_drift(self):
        with patch.dict(os.environ, {'RIOSOMA_MOS_PAYLOAD': ''}):
            self.assertEqual(mos_themes.load_lock(self.adapter), self.lock['themes'])
        changed = dict(self.lock, inputs=[])
        with patch.dict(os.environ, {'RIOSOMA_MOS_PAYLOAD': '/reviewed/payload'}):
            with patch.object(mos_themes, 'snapshot', return_value=self.lock):
                self.assertEqual(mos_themes.load_lock(self.adapter), self.lock['themes'])
            with patch.object(mos_themes, 'snapshot', return_value=changed):
                with self.assertRaisesRegex(ValueError, 'source drift'):
                    mos_themes.load_lock(self.adapter)
        with patch.object(mos_themes, 'recipe', return_value={}):
            with self.assertRaisesRegex(ValueError, 'recipe changed'):
                mos_themes.load_lock(self.adapter)

    def test_licensed_substitutes_and_primary_typography_are_available(self):
        themes = self.lock['themes']
        industrial = themes['industrial']
        self.assertEqual(industrial['fontFamilies'], ['Martian Mono', 'Roboto', 'Roboto Condensed'])
        self.assertIn('Bodoni Moda', themes['fashion']['fontFamilies'])
        for theme, config in self.adapter.items():
            _, files = mos_themes.font_faces(theme, config['fontSources'], config.get('fontSubsets', {}))
            self.assertEqual({file['family'] for file in files}, set(themes[theme]['fontFamilies']))


if __name__ == '__main__':
    unittest.main()
