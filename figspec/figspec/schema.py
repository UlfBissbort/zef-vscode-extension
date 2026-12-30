# +++
# ET.PythonFile('🍃-155c3dc680fdcc0ae35f',
#   tag_=[],
#   created=Time('2026-11-06 09:22:30 +0800')
# )
# +++

"""Composable validators and normalizers for plain-data fields.

A check has the signature check(value, path, err) and calls err(path, message)
for each problem, so nested records report precise paths. A Field pairs a check
with a normalizer that turns convenient inputs (NumPy arrays, tuples) into
plain JSON-compatible values.
"""
import math
from dataclasses import dataclass
from typing import Any, Callable


def at(path, key):
    if isinstance(key, int):
        return f'{path}[{key}]'
    return f'{path}.{key}' if path else key


def is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def simple(predicate, message):
    def check(value, path, err):
        if not predicate(value):
            err(path, message)
    return check


def _is_series(value):
    return isinstance(value, list) and all(v is None or is_number(v) for v in value)


def _is_matrix(value):
    return (isinstance(value, list) and value and all(_is_series(row) and row for row in value)
            and len({len(row) for row in value}) == 1)


number = simple(is_number, 'expected a finite number')
positive = simple(lambda v: is_number(v) and v > 0, 'expected a positive number')
opacity = simple(lambda v: is_number(v) and 0 <= v <= 1, 'expected a number between 0 and 1')
text = simple(lambda v: isinstance(v, str), 'expected a string')
boolean = simple(lambda v: isinstance(v, bool), 'expected a boolean')
series = simple(_is_series, 'expected a list of finite numbers or null')
matrix = simple(_is_matrix, 'expected a non-empty rectangular list of lists of finite numbers or null')
flags = simple(lambda v: isinstance(v, list) and all(isinstance(x, bool) for x in v), 'expected a list of booleans')
number_or_series = simple(lambda v: is_number(v) or _is_series(v), 'expected a finite number or a list of numbers')


def integer(minimum=0):
    return simple(lambda v: isinstance(v, int) and not isinstance(v, bool) and v >= minimum,
                  f'expected an integer >= {minimum}')


def one_of(*options):
    return simple(lambda v: v in options, f'expected one of {list(options)}')


def pair(value, path, err):
    if not (isinstance(value, list) and len(value) == 2 and all(is_number(v) for v in value) and value[0] != value[1]):
        err(path, 'expected [low, high] with two different finite numbers')


def list_of(item):
    def check(value, path, err):
        if not isinstance(value, list):
            err(path, 'expected a list')
            return
        for index, entry in enumerate(value):
            item(entry, at(path, index), err)
    return check


def record(fields, required=(), rules=()):
    """An object with known fields; rules are cross-field checks."""
    def check(value, path, err):
        if not isinstance(value, dict):
            err(path, 'expected an object')
            return
        for key in value:
            if key not in fields:
                err(at(path, key), 'unknown field')
        for key in required:
            if key not in value:
                err(at(path, key), 'missing required field')
        for key, field in fields.items():
            if key in value:
                (field.check if isinstance(field, Field) else field)(value[key], at(path, key), err)
        for rule in rules:
            rule(value, path, err)
    return check


def bool_or(check):
    """true/false, or an object with options (e.g. legend, grid, colorbar)."""
    def combined(value, path, err):
        if not isinstance(value, bool):
            check(value, path, err)
    return combined


def color(value, path, err):
    problem = color_problem(value)
    if problem:
        err(path, problem)


ROLES = ('foreground', 'muted', 'neutral')
COLORMAP_ROLES = ('sequential', 'diverging')


def color_problem(value):
    if not isinstance(value, dict) or len(value) != 1:
        return 'expected {"role": ...}, {"literal": ...} or {"palette": ...}'
    (kind, item), = value.items()
    if kind == 'role':
        return None if item in ROLES else f'unknown role; expected one of {list(ROLES)}'
    if kind == 'literal':
        return None if isinstance(item, str) and item else 'literal color must be a non-empty string'
    if kind == 'palette':
        ok = isinstance(item, int) and not isinstance(item, bool) and item >= 0
        return None if ok else 'palette index must be a non-negative integer'
    return 'expected {"role": ...}, {"literal": ...} or {"palette": ...}'


def colormap(value, path, err):
    if not isinstance(value, dict) or len(value) != 1:
        err(path, 'expected {"role": ...} or {"literal": ...}')
        return
    (kind, item), = value.items()
    if kind == 'role' and item not in COLORMAP_ROLES:
        err(path, f'unknown colormap role; expected one of {list(COLORMAP_ROLES)}')
    elif kind == 'literal' and not (isinstance(item, str) and item):
        err(path, 'literal colormap must be a non-empty string')
    elif kind not in ('role', 'literal'):
        err(path, 'expected {"role": ...} or {"literal": ...}')


# ── Normalizers: convenient inputs -> plain data ──────────────────────────────

def _plain(values):
    return values.tolist() if hasattr(values, 'tolist') else values


def to_numbers(values):
    """A one-dimensional sequence as floats; NaN/inf become None (a gap)."""
    result = []
    for value in _plain(values):
        if isinstance(value, (list, tuple)):
            raise ValueError('expected a one-dimensional sequence')
        if value is None:
            result.append(None)
            continue
        number_ = float(value)
        result.append(number_ if math.isfinite(number_) else None)
    return result


def to_flags(values):
    return [bool(value) for value in _plain(values)]


def to_matrix(values):
    return [to_numbers(row) for row in _plain(values)]


def to_number_or_numbers(value):
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    plain = _plain(value)
    return float(plain) if isinstance(plain, (int, float)) else to_numbers(plain)


def to_float(value):
    return float(value)


def to_pair(value):
    return [float(value[0]), float(value[1])]


def to_list(value):
    return list(_plain(value))


@dataclass(frozen=True)
class Field:
    check: Callable[[Any, str, Callable], None]
    normalize: Callable[[Any], Any] = lambda value: value


SERIES = Field(series, to_numbers)
MATRIX = Field(matrix, to_matrix)
FLAGS = Field(flags, to_flags)
NUMBER = Field(number, to_float)
NUMBER_OR_SERIES = Field(number_or_series, to_number_or_numbers)
POSITIVE = Field(positive, to_float)
OPACITY = Field(opacity, to_float)
TEXT = Field(text)
BOOLEAN = Field(boolean)
COLOR = Field(color)
COLORS = Field(list_of(color), to_list)
COLORMAP = Field(colormap)
PAIR = Field(pair, to_pair)


def normalize(fields, values):
    """Apply each known field's normalizer; drop None; leave unknown fields for validation."""
    result = {}
    for key, value in values.items():
        if value is None:
            continue
        field = fields.get(key)
        result[key] = field.normalize(value) if isinstance(field, Field) else value
    return result
