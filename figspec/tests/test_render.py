# +++
# ET.PythonFile('🍃-52ffc24aa42c153b3371',
#   tag_=[],
#   created=Time('2026-11-06 09:16:50 +0800')
# )
# +++

import base64
import copy
import io
import json
import subprocess
import sys
import unittest
from pathlib import Path

from figspec import (axis, band, bars, capabilities, define_mark, figure, heatmap, hline, line, literal, mark,
                     palette, panel, points, render, role, surface, validate, vline)
from figspec import schema as s
from figspec.marks import MARKS

ROOT = Path(__file__).resolve().parents[1]
HAS_MATPLOTLIB = capabilities()['available']


def request(theme='light', **options):
    xs = [i / 10 for i in range(60)]
    spec = figure([
        panel([
            line(xs, [x * x for x in xs], label='V(x)', color=role('neutral')),
            hline(2.0, label='E', color=literal('coral'), dash='dashed'),
        ], title='Potential', ylabel='Energy', grid=True, legend=True),
        panel([
            line(xs, [(-1) ** int(x) * x for x in xs], color=palette(0)),
            band(xs, -5, 5, where=[x > 3 for x in xs], color=literal('red'), opacity=0.1, label='forbidden'),
        ], xlabel='x', ylabel=r'$\phi(x)$', grid=True, legend=True),
    ], size=(5, 4), sharex=True, height_ratios=[1, 2])
    return {'spec': spec, 'theme': theme, 'options': options}


def every_kind():
    """One figure using every built-in panel and mark kind and most options."""
    grid = [[(i - 4) * (j - 4) / 16 for j in range(9)] for i in range(9)]
    return figure([
        panel([
            line([0, 1, 2, 3], [0, 1, None, 3], marker='circle', label='line'),
            points([0, 1, 2], [1, 2, 1], marker='diamond', label='points'),
            hline(1.5, dash='dotted'), vline(2.5, color=palette(3)),
            band([0, 1, 2, 3], 0, [1, 2, 2, 1], opacity=0.06, axis='y2', label='band'),
        ], title='cartesian', y2=axis('right', color=palette(2)), x=axis(ticks=[0, 3], tick_labels=['a', 'b']),
            grid=True, legend={'position': 'upper left', 'columns': 2, 'size': 'small'}),
        panel([bars([0, 1, 2], [3, 1, 2], colors=[palette(0), palette(3), literal('gray')])],
              grid={'axis': 'y'}, yscale='log'),
        panel([heatmap([[1, 0.1, 0.01], [0.001, None, 1]], scale='log', limits=(1e-3, 1),
                       colorbar={'label': 'value'})], title='heatmap'),
        panel([surface([[j for j in range(9)] for _ in range(9)], [[i] * 9 for i in range(9)], grid, opacity=0.9)],
              kind='axes3d', title='surface', z=axis('z', limits=(-1, 1)), view={'elevation': 30, 'azimuth': -60}),
    ], size=(10, 8), rows=2, cols=2, title='every kind')


def pixels(result):
    from matplotlib.image import imread
    return imread(io.BytesIO(base64.b64decode(result['data'])), format='png')


@unittest.skipUnless(HAS_MATPLOTLIB, 'matplotlib is not installed')
class MatplotlibRenderTests(unittest.TestCase):
    def test_png_result_is_plain_data(self):
        result = render(request())
        self.assertTrue(result['ok'], result)
        self.assertEqual(json.loads(json.dumps(result)), result)
        self.assertTrue(base64.b64decode(result['data']).startswith(b'\x89PNG\r\n\x1a\n'))
        self.assertEqual((result['mime'], result['theme'], result['warnings']), ('image/png', 'light', []))

    def test_every_kind_renders_in_both_themes_and_formats(self):
        spec = every_kind()
        self.assertEqual(validate(spec), [])
        for theme in ('light', 'dark'):
            for fmt in ('png', 'svg'):
                result = render({'spec': spec, 'theme': theme, 'options': {'format': fmt}})
                self.assertTrue(result['ok'], result)
                self.assertEqual(result['warnings'], [])

    def test_same_request_same_bytes_including_after_json_round_trip(self):
        for fmt in ('png', 'svg'):
            original = {'spec': every_kind(), 'theme': 'dark', 'options': {'format': fmt}}
            first = render(original)
            self.assertEqual(render(original), first)
            self.assertEqual(render(json.loads(json.dumps(original))), first)

    def test_request_is_not_mutated(self):
        value = {'spec': every_kind(), 'theme': 'dark'}
        before = copy.deepcopy(value)
        render(value)
        self.assertEqual(value, before)

    def test_ambient_matplotlib_state_neither_leaks_in_nor_is_changed(self):
        import matplotlib
        expected = render(request())
        with matplotlib.rc_context({'lines.linewidth': 7, 'font.size': 22, 'axes.facecolor': 'black'}):
            self.assertEqual(render(request()), expected)
            self.assertEqual(matplotlib.rcParams['font.size'], 22)

    def test_pyplot_figures_are_untouched(self):
        import matplotlib
        matplotlib.use('Agg')
        import matplotlib.pyplot as plt
        plt.figure()
        try:
            before = plt.get_fignums()
            render({'spec': every_kind()})
            self.assertEqual(plt.get_fignums(), before)
        finally:
            plt.close('all')

    def test_rendering_does_not_import_pyplot(self):
        code = ('import sys; from figspec import render; '
                'from tests.test_render import every_kind; '
                'assert render({"spec": every_kind(), "theme": "dark"})["ok"]; '
                'assert "matplotlib.pyplot" not in sys.modules')
        subprocess.run([sys.executable, '-c', code], cwd=ROOT, check=True)

    def test_dark_is_dark_and_its_text_is_light(self):
        light, dark = pixels(render(request('light'))), pixels(render(request('dark')))
        luminance = lambda image: image[..., :3].mean(axis=2)
        self.assertGreater(luminance(light).mean(), 0.85)
        self.assertLess(luminance(dark).mean(), 0.25)
        # Text and lines invert: the dark render should have at least as many
        # clearly light pixels as the light render has clearly dark ones.
        self.assertGreaterEqual((luminance(dark) > 0.6).sum(), (luminance(light) < 0.4).sum())

    def test_invalid_colors_colormaps_and_legend_without_labels_are_reported(self):
        bad = request()
        bad['spec']['panels'][0]['marks'][1]['color'] = literal('not-a-color')
        bad['spec']['panels'].append(panel([heatmap([[1]], colormap={'literal': 'no-such-map'})]))
        del bad['spec']['layout']
        result = render(bad)
        self.assertFalse(result['ok'])
        self.assertEqual({e['path'] for e in result['errors']},
                         {'spec.panels[0].marks[1].color', 'spec.panels[2].marks[0].colormap'})
        quiet = render({'spec': figure([panel([line([0, 1], [0, 1])], legend=True)])})
        self.assertEqual([w['path'] for w in quiet['warnings']], ['spec.panels[0].legend'])

    def test_a_new_mark_kind_plugs_in_with_one_definition_and_one_drawer(self):
        from figspec.backends.mpl.marks import DRAW, drawer
        define_mark('step', panels=('cartesian',), required={'x': s.SERIES, 'y': s.SERIES},
                    optional={'color': s.COLOR}, doc='A staircase line.')
        spec = figure([panel([mark('step', x=[0, 1, 2], y=[0, 1, 0], color=palette(1))])])
        try:
            self.assertEqual(validate(spec), [])
            failure = render({'spec': spec})
            self.assertEqual([e['path'] for e in failure['errors']], ['spec.panels[0].marks[0].kind'])

            @drawer('step')
            def draw_step(ctx, value):
                ctx.target(value).step(value['x'], value['y'], color=ctx.color(value))

            self.assertIn('step', capabilities()['panels']['cartesian'])
            self.assertTrue(render({'spec': spec, 'theme': 'dark'})['ok'])
        finally:
            MARKS.pop('step', None)
            DRAW.pop('step', None)


class BoundaryTests(unittest.TestCase):
    def test_invalid_requests_are_reported_as_data(self):
        result = render({'spec': {'version': 1}, 'theme': 'sepia', 'options': {'format': 'gif', 'dpi': 5000, 'x': 1}})
        self.assertFalse(result['ok'])
        self.assertEqual({e['path'] for e in result['errors']}, {
            'spec.size', 'spec.panels', 'theme', 'options.format', 'options.dpi', 'options.x'})
        self.assertFalse(render([])['ok'])

    def test_oversized_images_are_refused(self):
        spec = figure([panel([])], size=(50, 50))
        result = render({'spec': spec, 'options': {'dpi': 600}})
        self.assertEqual([e['path'] for e in result['errors']], ['options.dpi'])

    def test_missing_dependency_is_reported_not_raised(self):
        code = ('import sys, json; import importlib.util as u; '
                'u.find_spec = lambda name, *a: None; '
                'from figspec import render, figure, panel; '
                'print(json.dumps(render({"spec": figure([panel([])])})))')
        output = subprocess.run([sys.executable, '-c', code], cwd=ROOT, check=True, capture_output=True, text=True)
        result = json.loads(output.stdout)
        self.assertFalse(result['ok'])
        self.assertIn('not installed', result['errors'][0]['message'])

    def test_json_command_line_boundary(self):
        run = lambda args, stdin: subprocess.run([sys.executable, '-m', 'figspec', *args], cwd=ROOT,
                                                 input=stdin, capture_output=True, text=True)
        described = run(['--capabilities'], '')
        self.assertEqual(json.loads(described.stdout)['renderers']['matplotlib']['formats'], ['png', 'svg'])
        broken = run([], '{not json')
        self.assertEqual(broken.returncode, 1)
        self.assertFalse(json.loads(broken.stdout)['ok'])
        if HAS_MATPLOTLIB:
            rendered = run([], json.dumps(request('dark')))
            self.assertEqual(rendered.returncode, 0, rendered.stdout)
            self.assertEqual(json.loads(rendered.stdout), render(request('dark')))


if __name__ == '__main__':
    unittest.main()
