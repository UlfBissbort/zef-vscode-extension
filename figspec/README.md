+++
ET.MarkdownDocument('🍃-a8c271cd65b1d5430a38',
  title='README',
  importance=1,
  tag_=[],
  created=Time('2026-11-06 09:17:19 +0800')
)
+++

# figspec

Figures as plain data, rendered by pure functions. A figure spec, a theme, and render options go in; image bytes and warnings come out. Every value crossing the boundary is JSON-compatible, so the same request works from Python, from the command line, or from any other language.

```python
from figspec import figure, panel, line, hline, role, literal, palette, render

spec = figure([
    panel([
        line(x, y, color=palette(0)),
        hline(0, color=role('neutral'), width=0.5),
    ], title='Solution', xlabel='Energy E', grid=True),
], size=(10, 5))

light = render({'spec': spec, 'theme': 'light'})
dark = render({'spec': spec, 'theme': 'dark', 'options': {'format': 'svg'}})
```

```sh
uv run python -m figspec < request.json > result.json
uv run python -m figspec --capabilities
```

## Setup

figspec uses [uv](https://docs.astral.sh/uv/) for environments and dependencies; install uv first. The package itself has no required dependencies. Rendering with the Matplotlib backend needs the `matplotlib` extra, which the default `dev` dependency group includes.

```sh
uv sync                                            # .venv with the dev group
uv run python -m unittest discover -s tests -t .   # tests
```

## Data shapes

| Value | Shape |
|---|---|
| Request | `{"spec": ..., "theme": "light" \| "dark" \| {theme}, "options": {"renderer", "format", "dpi"}}` |
| Result | `{"ok": true, "mime", "data": base64, "warnings": [...], "theme", "renderer": {"name", "version"}}` |
| Failure | `{"ok": false, "errors": [{"path": "spec.panels[0].marks[2].color", "message": ...}]}` |
| Spec | `{"version": 1, "size": [w, h], "title"?, "layout"?: {"rows", "cols", "sharex", "height_ratios"}, "panels": [...]}` |
| Panel | `{"kind"?: "cartesian" \| "axes3d", "title"?, axes, options..., "marks": [...]}` |
| Color | `{"role": "neutral"}`, `{"literal": "coral"}` or `{"palette": 0}`; omitted means the next palette color |
| Colormap | `{"role": "sequential" \| "diverging"}` or `{"literal": "viridis"}` |

Number sequences contain finite numbers or `null`, which renders as a gap. Constructors accept NumPy arrays and convert them immediately; NaN and infinity become `null`. `describe()` returns the complete vocabulary as data.

### Panel kinds

| Kind | Options |
|---|---|
| `cartesian` (default) | `x`, `y`, `y2` axes; `grid`: `true` or `{"axis": "x" \| "y" \| "both"}`; `legend`: `true` or `{"position", "columns", "size"}` |
| `axes3d` | `x`, `y`, `z` axes; `view`: `{"elevation", "azimuth"}`; `legend` |

An axis is `{"label", "limits", "scale": "linear" \| "log", "ticks", "tick_labels", "color"}`. An axis `color` ties the axis to its data, as on twin axes.

### Mark kinds

| Kind | Panels | Required | Optional |
|---|---|---|---|
| `line` | cartesian | `x`, `y` | `label`, `color`, `opacity`, `width`, `dash`, `marker`, `marker_size`, `axis` |
| `points` | cartesian | `x`, `y` | `label`, `color`, `opacity`, `marker`, `marker_size`, `axis` |
| `hline` / `vline` | cartesian | `y` / `x` | `label`, `color`, `opacity`, `width`, `dash` (`axis` for `hline`) |
| `band` | cartesian | `x`, `y1`, `y2` | `where`, `label`, `color`, `opacity`, `axis` |
| `bars` | cartesian | `x`, `height` | `colors` (one per bar), `color`, `width`, `label`, `opacity`, `axis` |
| `heatmap` | cartesian | `values` (matrix) | `colormap`, `scale`, `limits`, `origin`, `colorbar`: `true` or `{"label"}` |
| `surface` | axes3d | `x`, `y`, `z` (matrices) | `colormap`, `opacity` |

`axis: "y2"` draws a mark against the panel's secondary y axis.

## Colors and themes

A literal color is author intent and is never changed by a theme. A role describes what a color is for, and each theme supplies its value: `neutral` is near-black in light and light grey in dark. Palette colors are chosen per theme; every palette and role color has at least 3:1 contrast against its panel, and text at least 4.5:1, which the tests enforce.

Translucent fills tuned for white nearly vanish on dark panels. Themes therefore declare `fill_opacity: {"boost", "cap"}`: a fill's opacity becomes `max(opacity, min(opacity × boost, cap))`. Light uses `{1, 0}`, leaving fills as authored; dark uses `{2.5, 0.3}`, so a 6% tint becomes 15% while a 40% fill is unchanged. Fills are never made fainter.

Themes also define surfaces, text, ticks, spines, grid, legend colors and colormap roles. They can be passed by name or as complete values.

## Adding a figure type

Mark and panel kinds are registries. A new mark kind is a `define_mark` entry declaring its panels, fields and cross-field rules, plus a drawing function registered with each backend that supports it:

```python
from figspec import define_mark, mark
from figspec import schema as s
from figspec.backends.mpl.marks import drawer

define_mark('step', panels=('cartesian',), required={'x': s.SERIES, 'y': s.SERIES},
            optional={'color': s.COLOR}, doc='A staircase line.')

@drawer('step')
def draw_step(ctx, value):
    ctx.target(value).step(value['x'], value['y'], color=ctx.color(value))

spec_mark = mark('step', x=[0, 1, 2], y=[0, 1, 0])
```

Validation, normalization of NumPy inputs, `describe()` and `capabilities()` pick the new kind up automatically. A kind that is defined but has no drawer in a backend produces a clear error for that backend. Panel kinds work the same way with `define_panel` and an entry in the backend's `PANEL_KINDS`.

## Purity and dependencies

`schema`, `marks`, `panels`, `spec` and `theme` use only the standard library. Each backend imports its plotting library lazily; a missing dependency is reported as an error result. The Matplotlib backend uses the object-oriented API, never registers figures with pyplot, derives all styling from the theme inside a temporary rc context reset to defaults, leaves the caller's rcParams unchanged, and strips timestamps and version metadata so equal requests yield equal bytes. Renders are serialized because Matplotlib's rcParams are process-global.

## The handson-qm gallery

```sh
uv run --group gallery python examples/handson_qm/run.py ~/dev/handson-qm gallery-out
uv run --group gallery python examples/handson_qm/rerender.py gallery-out
```

`run.py` executes the three notebooks unchanged, cell by cell, and after each plotting cell converts the computed data into a spec with the matching builder in `figures.py`. It writes each spec as JSON with light, dark and side-by-side PNGs, plus `index.html`. `rerender.py` renders saved specs again without recomputation, which takes seconds instead of minutes. Animations are not yet covered.
