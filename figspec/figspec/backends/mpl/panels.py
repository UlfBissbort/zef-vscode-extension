# +++
# ET.PythonFile('🍃-eddaaf50b947d0ed8377',
#   tag_=[],
#   created=Time('2026-11-06 09:24:40 +0800')
# )
# +++

"""One setup per panel kind: create the axes, apply panel options, draw marks."""
from ...theme import resolve_color
from .marks import DRAW

LEGEND_SIZES = {'small': 'small', 'normal': None}


class Context:
    """Read-only view of the theme for drawers, plus per-panel state.

    The series color counter is the only state, and it lives for one panel.
    """

    def __init__(self, theme, axes, twin):
        self.theme = theme
        self._axes, self._twin = axes, twin
        self._series = 0

    def next_series_color(self):
        palette = self.theme['palette']
        color = palette[self._series % len(palette)]
        self._series += 1
        return color

    @property
    def neutral(self):
        return self.theme['roles']['neutral']

    def resolve(self, color):
        return resolve_color(color, self.theme)

    def color(self, mark, default=None):
        """Explicit color, else the given default, else the next series color."""
        if 'color' in mark:
            return self.resolve(mark['color'])
        return default if default is not None else self.next_series_color()

    def target(self, mark):
        return self._twin() if mark.get('axis') == 'y2' else self._axes


def apply_axis(ax, which, spec_axis, theme):
    if 'label' in spec_axis:
        getattr(ax, f'set_{which}label')(spec_axis['label'])
    if 'scale' in spec_axis:
        getattr(ax, f'set_{which}scale')(spec_axis['scale'])
    if 'limits' in spec_axis:
        getattr(ax, f'set_{which}lim')(*spec_axis['limits'])
    if 'ticks' in spec_axis:
        getattr(ax, f'set_{which}ticks')(spec_axis['ticks'], labels=spec_axis.get('tick_labels'))
    if 'color' in spec_axis:
        color = resolve_color(spec_axis['color'], theme)
        getattr(ax, f'{which}axis').label.set_color(color)
        ax.tick_params(axis=which, labelcolor=color)


def draw_legend(axes, options, path, warnings):
    handles, labels = [], []
    for ax in axes:
        more_handles, more_labels = ax.get_legend_handles_labels()
        handles += more_handles
        labels += more_labels
    if not labels:
        warnings.append({'path': f'{path}.legend', 'message': 'legend requested but no mark has a label'})
        return
    options = options if isinstance(options, dict) else {}
    axes[-1].legend(handles, labels, loc=options.get('position', 'best'), ncols=options.get('columns', 1),
                    fontsize=LEGEND_SIZES[options.get('size', 'normal')])


def draw_marks(ctx, panel):
    for mark in panel.get('marks', []):
        DRAW[mark['kind']](ctx, mark)


def create_cartesian(fig, cell, share):
    return fig.add_subplot(cell, sharex=share)


def draw_cartesian(ax, panel, theme, path, warnings):
    twins = []

    def twin():
        if not twins:
            twins.append(ax.twinx())
        return twins[0]

    if 'title' in panel:
        ax.set_title(panel['title'])
    for which in ('x', 'y'):
        apply_axis(ax, which, panel.get(which, {}), theme)
    if 'y2' in panel:
        apply_axis(twin(), 'y', panel['y2'], theme)
    grid = panel.get('grid', False)
    if grid:
        ax.grid(True, axis=grid.get('axis', 'both') if isinstance(grid, dict) else 'both')
        ax.set_axisbelow(True)
    draw_marks(Context(theme, ax, twin), panel)
    if panel.get('legend'):
        draw_legend([ax, *twins], panel['legend'], path, warnings)


def create_axes3d(fig, cell, share):
    import mpl_toolkits.mplot3d  # noqa: F401  registers the 3d projection
    return fig.add_subplot(cell, projection='3d')


def draw_axes3d(ax, panel, theme, path, warnings):
    # The panes carry the panel color; the area around them belongs to the figure.
    ax.patch.set_facecolor(theme['surface'])
    if 'title' in panel:
        ax.set_title(panel['title'])
    for which in ('x', 'y', 'z'):
        apply_axis(ax, which, panel.get(which, {}), theme)
    view = panel.get('view', {})
    if view:
        ax.view_init(elev=view.get('elevation'), azim=view.get('azimuth'))
    draw_marks(Context(theme, ax, None), panel)
    if 'z' in panel and 'limits' in panel['z']:
        ax.set_zlim(*panel['z']['limits'])
    if panel.get('legend'):
        draw_legend([ax], panel['legend'], path, warnings)


PANEL_KINDS = {
    'cartesian': {'create': create_cartesian, 'draw': draw_cartesian, 'shares_x': True},
    'axes3d': {'create': create_axes3d, 'draw': draw_axes3d, 'shares_x': False},
}
