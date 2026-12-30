# +++
# ET.PythonFile('🍃-4aa26a0d89f2882f3520',
#   tag_=[],
#   created=Time('2026-11-06 09:22:59 +0800')
# )
# +++

"""Panel kinds: the coordinate systems marks are drawn in.

Each kind declares its own semantic options. Like marks, a new kind is one
define_panel() call plus a backend setup function.
"""
from . import schema as s
from .marks import check_mark

PANELS = {}


def define_panel(kind, *, fields, doc=''):
    PANELS[kind] = {'fields': dict(fields), 'doc': doc}


def check_panel(panel, path, err):
    if not isinstance(panel, dict):
        err(path, 'expected an object')
        return
    kind = panel.get('kind', 'cartesian')
    if kind not in PANELS:
        err(s.at(path, 'kind'), f'unknown panel kind; expected one of {sorted(PANELS)}')
        return
    marks = s.Field(lambda value, where, report: _check_marks(value, kind, where, report))
    s.record({'kind': s.Field(s.text), 'marks': marks, **PANELS[kind]['fields']})(panel, path, err)


def _check_marks(marks, kind, path, err):
    if not isinstance(marks, list):
        err(path, 'expected a list')
        return
    for index, mark in enumerate(marks):
        check_mark(mark, kind, s.at(path, index), err)


def _tick_labels_match(axis, path, err):
    ticks, labels = axis.get('ticks'), axis.get('tick_labels')
    if labels is not None and not isinstance(ticks, list):
        err(s.at(path, 'tick_labels'), 'tick_labels requires ticks')
    elif isinstance(ticks, list) and isinstance(labels, list) and len(ticks) != len(labels):
        err(s.at(path, 'tick_labels'), f'expected {len(ticks)} labels, one per tick')


AXIS = s.Field(s.record({
    'label': s.TEXT,
    'limits': s.PAIR,
    'scale': s.Field(s.one_of('linear', 'log')),
    'ticks': s.Field(s.list_of(s.number), s.to_numbers),
    'tick_labels': s.Field(s.list_of(s.text), s.to_list),
    'color': s.COLOR,  # identifies an axis with its data, e.g. on twin axes
}, rules=[_tick_labels_match]))

LEGEND = s.Field(s.bool_or(s.record({
    'position': s.Field(s.one_of('best', 'upper right', 'upper left', 'lower left', 'lower right', 'right',
                                 'center left', 'center right', 'lower center', 'upper center', 'center')),
    'columns': s.Field(s.integer(1)),
    'size': s.Field(s.one_of('small', 'normal')),
})))

define_panel('cartesian', fields={
    'title': s.TEXT,
    'x': AXIS, 'y': AXIS,
    'y2': AXIS,  # a second y axis on the right; marks opt in with "axis": "y2"
    'grid': s.Field(s.bool_or(s.record({'axis': s.Field(s.one_of('x', 'y', 'both'))}))),
    'legend': LEGEND,
}, doc='Two-dimensional x/y axes, optionally with a secondary y axis.')

define_panel('axes3d', fields={
    'title': s.TEXT,
    'x': AXIS, 'y': AXIS, 'z': AXIS,
    'view': s.Field(s.record({'elevation': s.NUMBER, 'azimuth': s.NUMBER})),
    'legend': LEGEND,
}, doc='Three-dimensional axes with a configurable viewing angle.')
