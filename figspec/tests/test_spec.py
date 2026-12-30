# +++
# ET.PythonFile('🍃-706bf5455eb706b1710d',
#   tag_=[],
#   created=Time('2026-11-06 09:16:50 +0800')
# )
# +++

import json
import math
import unittest

from figspec import (axis, band, bars, describe, figure, heatmap, hline, line, literal, mark, numbers, palette,
                     panel, points, role, surface, validate, vline)


def sample():
    return figure([
        panel([
            line([0, 1, 2], [1, None, 3], label='curve', color=palette(0), marker='circle'),
            points([0, 1], [2, 3], color=palette(1)),
            hline(0.5, color=role('neutral'), dash='dashed', axis='y2'),
            vline(1, color=literal('coral')),
            band([0, 1, 2], -1, [1, 2, 3], where=[True, False, True], opacity=0.1),
            bars([0, 1], [3, 4], colors=[palette(0), literal('red')]),
        ], title='t', xlabel='x', ylim=(0, 4), y2=axis('right', color=palette(0)),
            x=axis(ticks=[0, 1, 2], tick_labels=['a', 'b', 'c']), grid={'axis': 'y'},
            legend={'position': 'upper left', 'columns': 2, 'size': 'small'}),
        panel([heatmap([[1, 0.1], [0.01, None]], scale='log', limits=(1e-3, 1), colorbar={'label': 'c'})]),
        panel([surface([[0, 1], [0, 1]], [[0, 0], [1, 1]], [[0, 1], [1, 2]], colormap={'role': 'sequential'})],
              kind='axes3d', z=axis('z'), view={'elevation': 30, 'azimuth': -60}),
    ], size=(6, 9))


def paths(errors):
    return {error['path'] for error in errors}


class ConstructorTests(unittest.TestCase):
    def test_constructors_produce_valid_json_plain_values(self):
        spec = sample()
        self.assertEqual(validate(spec), [])
        self.assertEqual(json.loads(json.dumps(spec)), spec)

    def test_numbers_turns_non_finite_values_into_gaps(self):
        self.assertEqual(numbers([1, math.nan, math.inf, None, 2]), [1.0, None, None, None, 2.0])

    def test_array_likes_are_converted_and_two_dimensions_rejected_for_series(self):
        class ArrayLike:
            def __init__(self, values):
                self.values = values

            def tolist(self):
                return self.values

        self.assertEqual(line(ArrayLike([1, 2]), range(2))['x'], [1.0, 2.0])
        self.assertEqual(heatmap(ArrayLike([[1, 2], [3, 4]]))['values'], [[1.0, 2.0], [3.0, 4.0]])
        with self.assertRaises(ValueError):
            numbers(ArrayLike([[1, 2]]))

    def test_optional_fields_are_omitted_not_null(self):
        self.assertEqual(line([0], [1]), {'kind': 'line', 'x': [0.0], 'y': [1.0]})
        self.assertNotIn('layout', figure([panel([])]))

    def test_generic_mark_constructor_requires_a_known_kind(self):
        self.assertEqual(mark('vline', x=2), vline(2))
        with self.assertRaises(ValueError):
            mark('sparkle')

    def test_vocabulary_is_described_as_data(self):
        vocabulary = describe()
        self.assertEqual(json.loads(json.dumps(vocabulary)), vocabulary)
        self.assertEqual(vocabulary['marks']['surface']['panels'], ['axes3d'])
        self.assertIn('marker', vocabulary['marks']['line']['optional'])


class ValidationTests(unittest.TestCase):
    def test_reports_every_problem_with_paths(self):
        spec = sample()
        marks = spec['panels'][0]['marks']
        marks[0]['y'] = [1, 2]
        marks[2]['color'] = {'role': 'background'}
        marks[3]['dash'] = 'wavy'
        marks[4]['where'] = [True]
        marks[5]['colors'] = [palette(0)]
        spec['panels'][0]['x']['tick_labels'] = ['a']
        spec['panels'][0]['legend']['columns'] = 0
        spec['extra'] = True
        self.assertEqual(paths(validate(spec)), {
            'panels[0].marks[0].y', 'panels[0].marks[2].color', 'panels[0].marks[3].dash',
            'panels[0].marks[4].where', 'panels[0].marks[5].colors', 'panels[0].x.tick_labels',
            'panels[0].legend.columns', 'extra',
        })

    def test_rejects_values_that_are_not_json(self):
        spec = figure([panel([line([0], [1])])])
        spec['panels'][0]['marks'][0]['y'] = [math.nan]
        self.assertEqual(paths(validate(spec)), {'panels[0].marks[0].y'})

    def test_rejects_unknown_kinds_booleans_as_numbers_and_degenerate_limits(self):
        spec = figure([panel([{'kind': 'scatter', 'x': [], 'y': []}, hline(0)], ylim=(0, 0))])
        spec['panels'][0]['marks'][1]['y'] = True
        self.assertEqual(paths(validate(spec)),
                         {'panels[0].marks[0].kind', 'panels[0].marks[1].y', 'panels[0].y.limits'})

    def test_marks_must_fit_their_panel_kind(self):
        spec = figure([panel([surface([[0]], [[0]], [[0]])]), panel([line([0], [0])], kind='axes3d'),
                       panel([], kind='polar')])
        self.assertEqual(paths(validate(spec)),
                         {'panels[0].marks[0].kind', 'panels[1].marks[0].kind', 'panels[2].kind'})

    def test_shape_rules(self):
        spec = figure([
            panel([heatmap([[1, 2], [3]]), heatmap([[1]], scale='log', limits=(0, 1))]),
            panel([surface([[0, 1]], [[0, 1]], [[0, 1, 2]])], kind='axes3d'),
        ])
        self.assertEqual(paths(validate(spec)),
                         {'panels[0].marks[0].values', 'panels[0].marks[1].limits', 'panels[1].marks[0]'})

    def test_layout_must_fit_panels(self):
        spec = figure([panel([]), panel([]), panel([])], rows=1, cols=2, height_ratios=[1, 2])
        self.assertEqual(paths(validate(spec)), {'layout', 'layout.height_ratios'})

    def test_non_objects_and_bad_sizes(self):
        self.assertEqual(paths(validate([])), {''})
        self.assertEqual(paths(validate({'version': 1, 'size': [0, 3], 'panels': ['x']})), {'size', 'panels[0]'})


if __name__ == '__main__':
    unittest.main()
