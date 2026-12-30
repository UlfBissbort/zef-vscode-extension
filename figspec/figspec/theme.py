# +++
# ET.PythonFile('🍃-403ef73b2d29006080e1',
#   tag_=[],
#   created=Time('2026-11-06 09:14:48 +0800')
# )
# +++

"""Themes as plain data, and pure resolution of semantic values.

A theme supplies presentation colors (surfaces, text, grid), the values of
semantic color and colormap roles, a series palette, and how translucent fills
are adapted. Literal colors in a spec are author intent and pass through
unchanged; roles and palette indices are resolved against the theme.
"""
from .schema import COLORMAP_ROLES, ROLES, color_problem, is_number

THEME_COLORS = ('surface', 'panel', 'text', 'muted_text', 'spine', 'grid', 'legend_surface', 'legend_edge')

LIGHT = {
    'name': 'light',
    'surface': '#FFFFFF',
    'panel': '#FFFFFF',
    'text': '#1F2328',
    'muted_text': '#57606A',
    'spine': '#8C959F',
    'grid': '#D8DEE4',
    'legend_surface': '#FFFFFF',
    'legend_edge': '#D0D7DE',
    'roles': {'foreground': '#1F2328', 'muted': '#57606A', 'neutral': '#24292F'},
    # Matplotlib's tab10 hues, with orange, pink, olive and cyan darkened so
    # every series color has at least 3:1 contrast against the panel.
    'palette': ['#1F77B4', '#DD6A07', '#2CA02C', '#D62728', '#9467BD',
                '#8C564B', '#D45FA8', '#7F7F7F', '#8F9014', '#0E97A6'],
    'colormaps': {'sequential': 'viridis', 'diverging': 'RdBu_r'},
    # Fills are drawn as authored on light surfaces.
    'fill_opacity': {'boost': 1.0, 'cap': 0.0},
    'font_size': 10,
}

DARK = {
    'name': 'dark',
    'surface': '#16181D',
    'panel': '#1C1F26',
    'text': '#E6E8ED',
    'muted_text': '#BCC2CC',
    'spine': '#626B79',
    'grid': '#353B46',
    'legend_surface': '#22262E',
    'legend_edge': '#3A404B',
    'roles': {'foreground': '#E6E8ED', 'muted': '#BCC2CC', 'neutral': '#C9CED6'},
    'palette': ['#6CA6E0', '#F2A65A', '#7BC88F', '#EF7B7B', '#B497E0',
                '#C9A27E', '#EE9AD0', '#AEB4BE', '#D5D06A', '#5FCFDD'],
    'colormaps': {'sequential': 'viridis', 'diverging': 'RdBu_r'},
    # Faint tints tuned for white nearly vanish on dark panels: boost them,
    # but never beyond the cap, and never make a fill fainter than authored.
    'fill_opacity': {'boost': 2.5, 'cap': 0.3},
    'font_size': 10,
}

THEMES = {'light': LIGHT, 'dark': DARK}


def validate_theme(theme, path='theme'):
    errors = []

    def err(where, message):
        errors.append({'path': f'{path}.{where}' if where else path, 'message': message})

    def color_string(value):
        return isinstance(value, str) and value

    if not isinstance(theme, dict):
        err('', 'expected a theme object or a built-in theme name')
        return errors
    allowed = set(THEME_COLORS) | {'name', 'roles', 'palette', 'colormaps', 'fill_opacity', 'font_size'}
    for key in theme:
        if key not in allowed:
            err(key, 'unknown field')
    if not isinstance(theme.get('name'), str):
        err('name', 'expected a string')
    for key in THEME_COLORS:
        if not color_string(theme.get(key)):
            err(key, 'expected a color string')
    for key, names in (('roles', ROLES), ('colormaps', COLORMAP_ROLES)):
        table = theme.get(key)
        if not isinstance(table, dict):
            err(key, 'expected an object')
            continue
        for name in names:
            if not color_string(table.get(name)):
                err(f'{key}.{name}', 'expected a string')
        for name in table:
            if name not in names:
                err(f'{key}.{name}', 'unknown role')
    colors = theme.get('palette')
    if not (isinstance(colors, list) and colors and all(color_string(c) for c in colors)):
        err('palette', 'expected a non-empty list of color strings')
    fill = theme.get('fill_opacity')
    if not (isinstance(fill, dict) and set(fill) == {'boost', 'cap'}
            and is_number(fill['boost']) and fill['boost'] >= 1 and is_number(fill['cap']) and 0 <= fill['cap'] <= 1):
        err('fill_opacity', 'expected {"boost": number >= 1, "cap": number in [0, 1]}')
    if 'font_size' in theme and not (is_number(theme['font_size']) and 4 <= theme['font_size'] <= 48):
        err('font_size', 'expected a number between 4 and 48')
    return errors


def resolve_theme(value):
    """Built-in name or theme value -> (theme, errors)."""
    if isinstance(value, str):
        if value in THEMES:
            return THEMES[value], []
        return None, [{'path': 'theme', 'message': f'unknown theme; expected one of {sorted(THEMES)} or a theme object'}]
    errors = validate_theme(value)
    return (None if errors else value), errors


def resolve_color(color, theme):
    """A validated color form -> concrete color string for this theme."""
    problem = color_problem(color)
    if problem:
        raise ValueError(problem)
    (kind, value), = color.items()
    if kind == 'role':
        return theme['roles'][value]
    if kind == 'palette':
        return theme['palette'][value % len(theme['palette'])]
    return value


def resolve_colormap(colormap, theme):
    (kind, value), = colormap.items()
    return theme['colormaps'][value] if kind == 'role' else value


def fill_opacity(opacity, theme):
    """Authored fill opacity -> opacity for this theme; monotonic, never fainter."""
    boost, cap = theme['fill_opacity']['boost'], theme['fill_opacity']['cap']
    return max(opacity, min(opacity * boost, cap))


def theme_colors(theme):
    """Every (path, color) a renderer must be able to interpret."""
    pairs = [(f'theme.{key}', theme[key]) for key in THEME_COLORS]
    pairs += [(f'theme.roles.{name}', color) for name, color in theme['roles'].items()]
    pairs += [(f'theme.palette[{i}]', color) for i, color in enumerate(theme['palette'])]
    return pairs
