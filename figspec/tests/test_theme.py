# +++
# ET.PythonFile('🍃-5d1526ea1217a3202e13',
#   tag_=[],
#   created=Time('2026-11-06 09:16:50 +0800')
# )
# +++

import copy
import json
import unittest

from figspec import DARK, LIGHT, fill_opacity, literal, palette, resolve_color, resolve_theme, role, validate_theme


def contrast(a, b):
    def luminance(color):
        channels = [int(color.lstrip('#')[i:i + 2], 16) / 255 for i in (0, 2, 4)]
        r, g, b = (c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4 for c in channels)
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
    high, low = sorted((luminance(a), luminance(b)), reverse=True)
    return (high + 0.05) / (low + 0.05)


class ThemeTests(unittest.TestCase):
    def test_builtin_themes_have_readable_contrast(self):
        for theme in (LIGHT, DARK):
            for color in theme['palette'] + list(theme['roles'].values()):
                self.assertGreaterEqual(contrast(color, theme['panel']), 3.0, f'{theme["name"]} {color}')
            for key in ('text', 'muted_text'):
                self.assertGreaterEqual(contrast(theme[key], theme['surface']), 4.5, f'{theme["name"]} {key}')

    def test_builtin_themes_are_valid_json_values(self):
        for theme in (LIGHT, DARK):
            self.assertEqual(validate_theme(theme), [])
            self.assertEqual(json.loads(json.dumps(theme)), theme)

    def test_roles_and_palette_follow_the_theme_but_literals_do_not(self):
        self.assertEqual(resolve_color(role('neutral'), LIGHT), LIGHT['roles']['neutral'])
        self.assertEqual(resolve_color(role('neutral'), DARK), DARK['roles']['neutral'])
        self.assertNotEqual(resolve_color(role('neutral'), LIGHT), resolve_color(role('neutral'), DARK))
        self.assertEqual(resolve_color(literal('coral'), DARK), 'coral')
        self.assertEqual(resolve_color(palette(len(DARK['palette']) + 1), DARK), DARK['palette'][1])

    def test_fill_opacity_is_unchanged_in_light_and_boosted_for_faint_fills_in_dark(self):
        authored = [i / 100 for i in range(101)]
        self.assertEqual([fill_opacity(o, LIGHT) for o in authored], authored)
        dark = [fill_opacity(o, DARK) for o in authored]
        self.assertEqual(dark, sorted(dark), 'monotonic')
        self.assertTrue(all(d >= o for d, o in zip(dark, authored)), 'never fainter')
        self.assertAlmostEqual(fill_opacity(0.06, DARK), 0.15)
        self.assertEqual(fill_opacity(0.4, DARK), 0.4)

    def test_themes_by_name_or_value(self):
        self.assertIs(resolve_theme('dark')[0], DARK)
        custom = copy.deepcopy(DARK)
        custom['name'] = 'editor'
        self.assertEqual(resolve_theme(custom), (custom, []))
        self.assertEqual(resolve_theme('sepia')[0], None)

    def test_incomplete_theme_reports_paths(self):
        theme = copy.deepcopy(LIGHT)
        del theme['roles']['neutral']
        del theme['colormaps']['diverging']
        theme['palette'] = []
        theme['fill_opacity'] = {'boost': 0.5, 'cap': 0.3}
        theme['shadow'] = '#000'
        self.assertEqual({e['path'] for e in validate_theme(theme)}, {
            'theme.roles.neutral', 'theme.colormaps.diverging', 'theme.palette', 'theme.fill_opacity', 'theme.shadow'})


if __name__ == '__main__':
    unittest.main()
