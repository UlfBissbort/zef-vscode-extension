# +++
# ET.PythonFile('🍃-888ac26e52f5bb48051e',
#   tag_=[],
#   created=Time('2026-11-06 09:25:09 +0800')
# )
# +++

"""Matplotlib backend: pure from the outside.

Each call builds a fresh Figure with the object-oriented API (never pyplot, so
nothing is registered globally), draws it under rc settings derived from the
theme, encodes it and discards it. Rendering runs inside a temporary rc
context reset to Matplotlib's defaults, so the caller's styles cannot leak in
and the caller's rcParams are restored afterwards. rcParams are process-global,
so renders are serialized with a lock.

Importing this module does not import Matplotlib; render.py checks the
dependency first and capabilities() is derived from the registries.
"""
import base64
import io
import threading

from ...marks import MARKS
from ...panels import PANELS
from ...theme import resolve_colormap, theme_colors
from .marks import DRAW
from .panels import PANEL_KINDS
from .style import rc_from_theme



def capabilities():
    """Derived from the registries, so newly defined kinds appear automatically."""
    return {
        'name': 'matplotlib',
        'panels': {kind: sorted(k for k, entry in MARKS.items() if kind in entry['panels'] and k in DRAW)
                   for kind in PANELS if kind in PANEL_KINDS},
        'formats': ['png', 'svg'],
    }

MIME = {'png': 'image/png', 'svg': 'image/svg+xml'}
_LOCK = threading.Lock()


def _marks(spec):
    for p, panel in enumerate(spec['panels']):
        for m, mark in enumerate(panel.get('marks', [])):
            yield f'spec.panels[{p}]', panel, f'spec.panels[{p}].marks[{m}]', mark


def _unsupported(spec):
    errors = []
    for p, panel in enumerate(spec['panels']):
        if panel.get('kind', 'cartesian') not in PANEL_KINDS:
            errors.append({'path': f'spec.panels[{p}].kind', 'message': 'panel kind not supported by matplotlib'})
    for _, _, path, mark in _marks(spec):
        if mark['kind'] not in DRAW:
            errors.append({'path': f'{path}.kind', 'message': 'mark kind not supported by matplotlib'})
    return errors


def _appearance_errors(spec, theme):
    """Colors and colormaps only Matplotlib can judge."""
    import matplotlib
    from matplotlib.colors import is_color_like
    colors = list(theme_colors(theme))
    colormaps = [(f'theme.colormaps.{name}', value) for name, value in theme['colormaps'].items()]
    for panel_path, panel, path, mark in _marks(spec):
        if 'literal' in mark.get('color', {}):
            colors.append((f'{path}.color', mark['color']['literal']))
        for i, color in enumerate(mark.get('colors', [])):
            if 'literal' in color:
                colors.append((f'{path}.colors[{i}]', color['literal']))
        if 'colormap' in mark:
            colormaps.append((f'{path}.colormap', resolve_colormap(mark['colormap'], theme)))
        for which in ('x', 'y', 'y2', 'z'):
            color = panel.get(which, {}).get('color', {})
            if 'literal' in color:
                colors.append((f'{panel_path}.{which}.color', color['literal']))
    errors = [{'path': path, 'message': f'not a recognized color: {color!r}'}
              for path, color in colors if not is_color_like(color)]
    errors += [{'path': path, 'message': f'not a recognized colormap: {name!r}'}
               for path, name in colormaps if name not in matplotlib.colormaps]
    return errors


def _draw(spec, theme, options, warnings):
    from matplotlib.figure import Figure
    layout = spec.get('layout', {})
    panels = spec['panels']
    rows, cols = layout.get('rows', len(panels)), layout.get('cols', 1)
    fig = Figure(figsize=spec['size'], dpi=options['dpi'], layout='constrained')
    cells = fig.add_gridspec(rows, cols, height_ratios=layout.get('height_ratios'))
    sharex = layout.get('sharex', False)
    shared = None
    placed = []
    for index, panel in enumerate(panels):
        kind = PANEL_KINDS[panel.get('kind', 'cartesian')]
        share = shared if sharex and kind['shares_x'] else None
        ax = kind['create'](fig, cells[divmod(index, cols)], share)
        if sharex and kind['shares_x'] and shared is None:
            shared = ax
        kind['draw'](ax, panel, theme, f'spec.panels[{index}]', warnings)
        placed.append((index, ax, kind))
    if sharex:
        # Like plt.subplots(sharex=True): only the lowest panel per column keeps x tick labels.
        lowest = {}
        for index, _, _ in placed:
            lowest[index % cols] = max(lowest.get(index % cols, -1), index)
        for index, ax, kind in placed:
            if kind['shares_x'] and index != lowest[index % cols]:
                ax.tick_params(axis='x', labelbottom=False)
    if 'title' in spec:
        fig.suptitle(spec['title'])
    buffer = io.BytesIO()
    metadata = {'Software': None} if options['format'] == 'png' else {'Date': None, 'Creator': None}
    fig.savefig(buffer, format=options['format'], metadata=metadata)
    return buffer.getvalue()


def render(spec, theme, options):
    import matplotlib
    errors = _unsupported(spec) or _appearance_errors(spec, theme)
    if errors:
        return {'ok': False, 'errors': errors}
    warnings = []
    with _LOCK, matplotlib.rc_context():
        matplotlib.rcdefaults()
        matplotlib.rcParams.update(rc_from_theme(theme))
        data = _draw(spec, theme, options, warnings)
    return {
        'ok': True,
        'mime': MIME[options['format']],
        'data': base64.b64encode(data).decode('ascii'),
        'warnings': warnings,
        'theme': theme['name'],
        'renderer': {'name': 'matplotlib', 'version': matplotlib.__version__},
    }
