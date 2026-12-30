# +++
# ET.PythonFile('🍃-88811f9dc6a2fd83bc75',
#   tag_=[],
#   created=Time('2026-11-06 09:14:48 +0800')
# )
# +++

"""Figure specifications as plain, JSON-compatible data.

Constructors accept convenient inputs such as NumPy arrays and immediately
return plain dicts, lists, strings, numbers, booleans and None. Nothing here
imports a plotting library. validate() reports every problem at once, each
with a path into the spec. Mark and panel kinds come from the registries in
marks.py and panels.py.
"""
from . import schema as s
from .marks import MARKS, fields as mark_fields
from .panels import PANELS, check_panel

VERSION = 1
MAX_INCHES = 50

# Kept as names for convenience and backwards compatibility.
numbers = s.to_numbers
flags = s.to_flags


def role(name):
    return {'role': name}


def literal(value):
    return {'literal': value}


def palette(index):
    return {'palette': index}


# ── Marks ─────────────────────────────────────────────────────────────────────

def mark(kind, **values):
    """Any registered mark kind; fields are normalized by their declared types."""
    if kind not in MARKS:
        raise ValueError(f'unknown mark kind {kind!r}; expected one of {sorted(MARKS)}')
    return {'kind': kind, **s.normalize(mark_fields(kind), values)}


def line(x, y, **options):
    return mark('line', x=x, y=y, **options)


def points(x, y, **options):
    return mark('points', x=x, y=y, **options)


def hline(y, **options):
    return mark('hline', y=y, **options)


def vline(x, **options):
    return mark('vline', x=x, **options)


def band(x, y1, y2=0.0, **options):
    return mark('band', x=x, y1=y1, y2=y2, **options)


def bars(x, height, **options):
    return mark('bars', x=x, height=height, **options)


def heatmap(values, **options):
    return mark('heatmap', values=values, **options)


def surface(x, y, z, **options):
    return mark('surface', x=x, y=y, z=z, **options)


# ── Panels and figures ────────────────────────────────────────────────────────

_AXIS_FIELDS = {'limits': s.PAIR, 'ticks': s.Field(s.series, s.to_numbers), 'tick_labels': s.Field(s.text, s.to_list)}


def axis(label=None, limits=None, scale=None, ticks=None, tick_labels=None, color=None):
    return s.normalize(_AXIS_FIELDS, dict(label=label, limits=limits, scale=scale, ticks=ticks,
                                          tick_labels=tick_labels, color=color))


def panel(marks, *, kind=None, xlabel=None, ylabel=None, xlim=None, ylim=None, xscale=None, yscale=None,
          x=None, y=None, **options):
    """A panel; xlabel/ylabel/xlim/ylim/xscale/yscale are shortcuts merged into the x and y axes."""
    x = {**axis(xlabel, xlim, xscale), **(x or {})}
    y = {**axis(ylabel, ylim, yscale), **(y or {})}
    result = {'kind': kind} if kind else {}
    result.update({key: value for key, value in (('x', x), ('y', y)) if value})
    result.update({key: value for key, value in options.items() if value is not None})
    result['marks'] = list(marks)
    return result


def figure(panels, *, size=(8, 4.5), title=None, rows=None, cols=None, sharex=None, height_ratios=None):
    panels = list(panels)
    layout = s.normalize({'height_ratios': s.Field(s.series, s.to_numbers)},
                         dict(rows=rows, cols=cols, sharex=sharex, height_ratios=height_ratios))
    result = {'version': VERSION, 'size': [float(size[0]), float(size[1])]}
    if title is not None:
        result['title'] = title
    if layout:
        result['layout'] = layout
    result['panels'] = panels
    return result


# ── Validation ────────────────────────────────────────────────────────────────

def _check_layout(layout, count, err):
    if not isinstance(layout, dict):
        err('layout', 'expected an object')
        return
    s.record({'rows': s.Field(s.integer(1)), 'cols': s.Field(s.integer(1)), 'sharex': s.BOOLEAN,
              'height_ratios': s.Field(s.list_of(s.positive))})(layout, 'layout', err)
    rows, cols = layout.get('rows', count), layout.get('cols', 1)
    if not all(isinstance(v, int) and not isinstance(v, bool) and v > 0 for v in (rows, cols)):
        return
    if rows * cols < count:
        err('layout', f'{rows}x{cols} grid has fewer cells than {count} panels')
    ratios = layout.get('height_ratios')
    if isinstance(ratios, list) and len(ratios) != rows:
        err('layout.height_ratios', f'expected {rows} values, one per row')


def validate(spec):
    """Return a list of {"path", "message"} problems; empty means valid."""
    errors = []

    def err(path, message):
        errors.append({'path': path, 'message': message})

    if not isinstance(spec, dict):
        err('', 'figure spec must be an object')
        return errors
    for key in spec:
        if key not in ('version', 'size', 'title', 'layout', 'panels'):
            err(key, 'unknown field')
    if spec.get('version') != VERSION:
        err('version', f'expected {VERSION}')
    size = spec.get('size')
    if not (isinstance(size, list) and len(size) == 2 and all(s.is_number(v) and 0 < v <= MAX_INCHES for v in size)):
        err('size', f'expected [width, height] in inches, each in (0, {MAX_INCHES}]')
    if 'title' in spec:
        s.text(spec['title'], 'title', err)
    panels = spec.get('panels')
    if not isinstance(panels, list) or not panels:
        err('panels', 'expected a non-empty list')
        panels = []
    if 'layout' in spec:
        _check_layout(spec['layout'], len(panels), err)
    for index, value in enumerate(panels):
        check_panel(value, s.at('panels', index), err)
    return errors


def describe():
    """The spec vocabulary as data: panel kinds, mark kinds, and their fields."""
    return {
        'version': VERSION,
        'panels': {kind: {'fields': sorted(entry['fields']), 'doc': entry['doc']} for kind, entry in PANELS.items()},
        'marks': {kind: {'panels': list(entry['panels']), 'required': sorted(entry['required']),
                         'optional': sorted(entry['optional']), 'doc': entry['doc']}
                  for kind, entry in MARKS.items()},
    }
