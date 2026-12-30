# +++
# ET.PythonFile('🍃-b66062fba0cd68e6ac4d',
#   tag_=[],
#   created=Time('2026-11-06 09:15:28 +0800')
# )
# +++

"""figspec: figures as plain data, rendered by pure functions.

    spec = figure([panel([line(x, y)], xlabel='x')])
    result = render({'spec': spec, 'theme': 'dark'})

Every value crossing this package's boundary is JSON-compatible. Mark and panel
kinds are registries (marks.py, panels.py); describe() lists the vocabulary.
"""
from .marks import define_mark
from .panels import define_panel
from .render import capabilities, render
from .spec import (VERSION, axis, band, bars, describe, figure, flags, heatmap, hline, line, literal, mark,
                   numbers, palette, panel, points, role, surface, validate, vline)
from .theme import DARK, LIGHT, THEMES, fill_opacity, resolve_color, resolve_theme, validate_theme

__all__ = [
    'VERSION', 'axis', 'band', 'bars', 'capabilities', 'define_mark', 'define_panel', 'describe', 'figure',
    'flags', 'heatmap', 'hline', 'line', 'literal', 'mark', 'numbers', 'palette', 'panel', 'points', 'render', 'role',
    'surface', 'validate', 'vline',
    'DARK', 'LIGHT', 'THEMES', 'fill_opacity', 'resolve_color', 'resolve_theme', 'validate_theme',
]
