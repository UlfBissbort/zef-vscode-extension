# +++
# ET.PythonFile('🍃-b5cb1e51ce87f7bff6f4',
#   tag_=[],
#   created=Time('2026-11-06 09:24:40 +0800')
# )
# +++

"""One drawing function per mark kind, registered with @drawer(kind).

A drawer receives a context and the mark, both read-only. The context resolves
semantic values (colors, the next series color, the target axes) for the
current theme. Matplotlib and NumPy are imported inside drawers only.
"""
from ...theme import fill_opacity, resolve_colormap

DRAW = {}
DASH_STYLES = {'solid': '-', 'dashed': '--', 'dotted': ':', 'dashdot': '-.'}
MARKERS = {'none': None, 'circle': 'o', 'square': 's', 'triangle': '^', 'diamond': 'D'}


def drawer(kind):
    def register(function):
        DRAW[kind] = function
        return function
    return register


def gaps(values):
    return [float('nan') if v is None else v for v in values]


def grid(values):
    import numpy
    return numpy.array([gaps(row) for row in values], dtype=float)


def stroke(ctx, mark, default_color, default_width):
    style = {
        'color': ctx.color(mark, default_color),
        'linewidth': mark.get('width', default_width),
        'linestyle': DASH_STYLES[mark.get('dash', 'solid')],
    }
    if 'opacity' in mark:
        style['alpha'] = mark['opacity']
    if 'label' in mark:
        style['label'] = mark['label']
    return style


@drawer('line')
def draw_line(ctx, mark):
    style = stroke(ctx, mark, None, 1.5)
    marker = MARKERS[mark.get('marker', 'none')]
    if marker:
        style.update(marker=marker, markersize=mark.get('marker_size', 5))
    ctx.target(mark).plot(gaps(mark['x']), gaps(mark['y']), **style)


@drawer('points')
def draw_points(ctx, mark):
    style = {'color': ctx.color(mark), 'linestyle': 'none',
             'marker': MARKERS[mark.get('marker', 'circle')], 'markersize': mark.get('marker_size', 6)}
    if 'opacity' in mark:
        style['alpha'] = mark['opacity']
    if 'label' in mark:
        style['label'] = mark['label']
    ctx.target(mark).plot(gaps(mark['x']), gaps(mark['y']), **style)


@drawer('hline')
def draw_hline(ctx, mark):
    ctx.target(mark).axhline(mark['y'], **stroke(ctx, mark, ctx.neutral, 1.0))


@drawer('vline')
def draw_vline(ctx, mark):
    ctx.target(mark).axvline(mark['x'], **stroke(ctx, mark, ctx.neutral, 1.0))


@drawer('band')
def draw_band(ctx, mark):
    y1, y2 = (gaps(y) if isinstance(y, list) else y for y in (mark['y1'], mark['y2']))
    style = {'color': ctx.color(mark),
             'alpha': fill_opacity(mark.get('opacity', 0.2), ctx.theme), 'linewidth': 0}
    if 'label' in mark:
        style['label'] = mark['label']
    ctx.target(mark).fill_between(gaps(mark['x']), y1, y2, where=mark.get('where'), **style)


@drawer('bars')
def draw_bars(ctx, mark):
    if 'colors' in mark:
        color = [ctx.resolve(c) for c in mark['colors']]
    else:
        color = ctx.color(mark)
    style = {'color': color, 'width': mark.get('width', 0.8)}
    if 'opacity' in mark:
        style['alpha'] = mark['opacity']
    if 'label' in mark:
        style['label'] = mark['label']
    ctx.target(mark).bar(gaps(mark['x']), gaps(mark['height']), **style)


@drawer('heatmap')
def draw_heatmap(ctx, mark):
    from matplotlib.colors import LogNorm, Normalize
    low, high = mark.get('limits', (None, None))
    norm = (LogNorm if mark.get('scale') == 'log' else Normalize)(vmin=low, vmax=high)
    cmap = resolve_colormap(mark.get('colormap', {'role': 'sequential'}), ctx.theme)
    ax = ctx.target(mark)
    image = ax.imshow(grid(mark['values']), cmap=cmap, norm=norm, origin=mark.get('origin', 'upper'),
                      interpolation='nearest')
    colorbar = mark.get('colorbar', False)
    if colorbar:
        options = colorbar if isinstance(colorbar, dict) else {}
        ax.figure.colorbar(image, ax=ax, **({'label': options['label']} if 'label' in options else {}))


@drawer('surface')
def draw_surface(ctx, mark):
    cmap = resolve_colormap(mark.get('colormap', {'role': 'sequential'}), ctx.theme)
    ctx.target(mark).plot_surface(grid(mark['x']), grid(mark['y']), grid(mark['z']), cmap=cmap,
                                  alpha=mark.get('opacity', 1.0), rstride=1, cstride=1,
                                  linewidth=0, antialiased=True)
