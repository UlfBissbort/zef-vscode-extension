# +++
# ET.PythonFile('🍃-33113f9b837aecc696de',
#   tag_=[],
#   created=Time('2026-11-06 09:22:59 +0800')
# )
# +++

"""Mark types: one registry entry per kind of thing drawn inside a panel.

Each entry is plain data plus checks: the panel kinds it may appear in, its
required and optional fields, and cross-field rules. Adding a mark type means
calling define_mark() here and registering a drawing function in each backend
that should support it; nothing else changes.
"""
from . import schema as s

MARKS = {}


def define_mark(kind, *, panels, required, optional=None, rules=(), doc=''):
    MARKS[kind] = {
        'panels': tuple(panels),
        'required': dict(required),
        'optional': dict(optional or {}),
        'rules': tuple(rules),
        'doc': doc,
    }


def fields(kind):
    entry = MARKS[kind]
    return {**entry['required'], **entry['optional']}


def check_mark(mark, panel_kind, path, err):
    if not isinstance(mark, dict):
        err(path, 'expected an object')
        return
    kind = mark.get('kind')
    if kind not in MARKS:
        err(s.at(path, 'kind'), f'unknown mark kind; expected one of {sorted(MARKS)}')
        return
    entry = MARKS[kind]
    if panel_kind not in entry['panels']:
        err(s.at(path, 'kind'), f'{kind!r} marks are not supported in {panel_kind!r} panels')
        return
    check = s.record({'kind': s.Field(s.text), **fields(kind)}, required=entry['required'], rules=entry['rules'])
    check(mark, path, err)


# ── Rules ─────────────────────────────────────────────────────────────────────

def same_length(base, *others):
    """Fields in others that are lists must have the same length as base."""
    def rule(mark, path, err):
        reference = mark.get(base)
        if not isinstance(reference, list):
            return
        for key in others:
            value = mark.get(key)
            if isinstance(value, list) and len(value) != len(reference):
                err(s.at(path, key), f'length {len(value)} differs from {base} ({len(reference)})')
    return rule


def same_shape(*keys):
    def rule(mark, path, err):
        shapes = {key: (len(mark[key]), len(mark[key][0])) for key in keys
                  if isinstance(mark.get(key), list) and mark[key] and isinstance(mark[key][0], list)}
        if len(set(shapes.values())) > 1:
            err(path, f'{", ".join(keys)} must have the same shape; got {shapes}')
    return rule


def positive_limits_for_log(mark, path, err):
    limits = mark.get('limits')
    if mark.get('scale') == 'log' and isinstance(limits, list) and len(limits) == 2 \
            and all(s.is_number(v) for v in limits) and min(limits) <= 0:
        err(s.at(path, 'limits'), 'log scale requires positive limits')


# ── Built-in marks ────────────────────────────────────────────────────────────

CARTESIAN = ('cartesian',)
DASHES = ('solid', 'dashed', 'dotted', 'dashdot')
MARKERS = ('none', 'circle', 'square', 'triangle', 'diamond')
AXIS = s.Field(s.one_of('y', 'y2'))
STROKE = {
    'label': s.TEXT, 'color': s.COLOR, 'opacity': s.OPACITY,
    'width': s.POSITIVE, 'dash': s.Field(s.one_of(*DASHES)),
}

define_mark(
    'line', panels=CARTESIAN,
    required={'x': s.SERIES, 'y': s.SERIES},
    optional={**STROKE, 'axis': AXIS, 'marker': s.Field(s.one_of(*MARKERS)), 'marker_size': s.POSITIVE},
    rules=[same_length('x', 'y')],
    doc='A polyline through (x, y); null values are gaps. Optional point markers.',
)
define_mark(
    'points', panels=CARTESIAN,
    required={'x': s.SERIES, 'y': s.SERIES},
    optional={'label': s.TEXT, 'color': s.COLOR, 'opacity': s.OPACITY, 'axis': AXIS,
              'marker': s.Field(s.one_of(*MARKERS[1:])), 'marker_size': s.POSITIVE},
    rules=[same_length('x', 'y')],
    doc='Unconnected markers at (x, y), e.g. measurements to compare with a fitted line.',
)
define_mark(
    'hline', panels=CARTESIAN, required={'y': s.NUMBER}, optional={**STROKE, 'axis': AXIS},
    doc='A horizontal reference line across the panel. Defaults to the neutral role.',
)
define_mark(
    'vline', panels=CARTESIAN, required={'x': s.NUMBER}, optional=STROKE,
    doc='A vertical reference line across the panel. Defaults to the neutral role.',
)
define_mark(
    'band', panels=CARTESIAN,
    required={'x': s.SERIES, 'y1': s.NUMBER_OR_SERIES, 'y2': s.NUMBER_OR_SERIES},
    optional={'label': s.TEXT, 'color': s.COLOR, 'opacity': s.OPACITY, 'axis': AXIS, 'where': s.FLAGS},
    rules=[same_length('x', 'y1', 'y2', 'where')],
    doc='A filled region between y1 and y2, optionally only where a flag is true. '
        'Translucent fills are made more visible by themes with a fill opacity boost.',
)
define_mark(
    'bars', panels=CARTESIAN,
    required={'x': s.SERIES, 'height': s.SERIES},
    optional={'label': s.TEXT, 'color': s.COLOR, 'colors': s.COLORS, 'opacity': s.OPACITY,
              'axis': AXIS, 'width': s.POSITIVE},
    rules=[same_length('x', 'height', 'colors')],
    doc='Vertical bars. colors gives one color per bar and overrides color.',
)
define_mark(
    'heatmap', panels=CARTESIAN,
    required={'values': s.MATRIX},
    optional={
        'colormap': s.COLORMAP,
        'scale': s.Field(s.one_of('linear', 'log')),
        'limits': s.PAIR,
        'origin': s.Field(s.one_of('upper', 'lower')),
        'colorbar': s.Field(s.bool_or(s.record({'label': s.TEXT}))),
    },
    rules=[positive_limits_for_log],
    doc='A matrix drawn as colored cells; row 0 at the top by default (origin "upper").',
)
define_mark(
    'surface', panels=('axes3d',),
    required={'x': s.MATRIX, 'y': s.MATRIX, 'z': s.MATRIX},
    optional={'colormap': s.COLORMAP, 'opacity': s.OPACITY},
    rules=[same_shape('x', 'y', 'z')],
    doc='A 3D surface z(x, y) on a grid of matching x and y matrices.',
)
