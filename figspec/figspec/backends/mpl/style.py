# +++
# ET.PythonFile('🍃-17e3cfdd18129d2df94b',
#   tag_=[],
#   created=Time('2026-11-06 09:24:40 +0800')
# )
# +++

"""Theme -> Matplotlib rc settings, applied only inside a render's rc context.

Driving defaults from the theme styles everything Matplotlib draws (tick
labels, 3D panes, colorbars, twin axes) consistently, instead of patching
individual artists after the fact.
"""


def rc_from_theme(theme):
    from cycler import cycler
    text, muted, spine = theme['text'], theme['muted_text'], theme['spine']
    return {
        'font.size': theme.get('font_size', 10),
        'figure.facecolor': theme['surface'],
        'savefig.facecolor': theme['surface'],
        'savefig.edgecolor': 'none',
        'axes.facecolor': theme['panel'],
        'axes.edgecolor': spine,
        'axes.labelcolor': text,
        'axes.titlecolor': text,
        'axes.prop_cycle': cycler(color=theme['palette']),
        'text.color': text,
        'xtick.color': spine,
        'ytick.color': spine,
        'xtick.labelcolor': muted,
        'ytick.labelcolor': muted,
        'grid.color': theme['grid'],
        'grid.linewidth': 0.8,
        'grid.alpha': 1.0,
        'legend.facecolor': theme['legend_surface'],
        'legend.edgecolor': theme['legend_edge'],
        'legend.labelcolor': text,
        'legend.framealpha': 0.95,
        'axes3d.xaxis.panecolor': theme['panel'],
        'axes3d.yaxis.panecolor': theme['panel'],
        'axes3d.zaxis.panecolor': theme['panel'],
        'svg.hashsalt': 'figspec',  # deterministic SVG element ids
    }
