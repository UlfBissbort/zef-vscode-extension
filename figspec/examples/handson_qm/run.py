# +++
# ET.PythonFile('🍃-5b14c929634e9b9342f3',
#   tag_=[],
#   created=Time('2026-11-06 09:28:47 +0800')
# )
# +++

"""Re-run the handson-qm notebooks and render every static figure through figspec.

    uv run --group gallery python examples/handson_qm/run.py [NOTEBOOK_DIR] [OUTPUT_DIR]

Cells run unchanged, in order, in one namespace (as the editor kernel does).
pyplot output is discarded and FuncAnimation is stubbed so they do not spend
minutes encoding frames. After each matching cell, the builder from figures.py
turns the computed data into a spec, which is rendered in light and dark.

Outputs per figure: NAME.json (the spec), NAME.light.png, NAME.dark.png and
NAME.compare.png (side by side), plus index.html and report.json.
"""
import base64
import io
import json
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1]))
sys.path.insert(0, str(HERE))

import matplotlib  # noqa: E402

matplotlib.use('Agg')
import matplotlib.animation  # noqa: E402
import matplotlib.pyplot as plt  # noqa: E402
from PIL import Image  # noqa: E402

from figspec import render  # noqa: E402
from figures import FIGURES  # noqa: E402

NOTEBOOKS = {
    '01': '01_harmonic_oscillator_dynamics.py',
    '02': '02_anharmonic_oscillator_and_dirac_notation.py',
    '03': '03_determining_eigenstates.py',
}


class _NoAnimation:
    def __init__(self, *args, **kwargs):
        pass

    def to_jshtml(self, *args, **kwargs):
        return ''


def _quiet_notebook_environment():
    plt.show = lambda *args, **kwargs: None
    matplotlib.animation.FuncAnimation = _NoAnimation


def side_by_side(light, dark):
    left, right = Image.open(io.BytesIO(light)), Image.open(io.BytesIO(dark))
    canvas = Image.new('RGB', (left.width + right.width + 16, max(left.height, right.height)), '#808080')
    canvas.paste(left, (0, 0))
    canvas.paste(right, (left.width + 16, 0))
    buffer = io.BytesIO()
    canvas.save(buffer, format='PNG')
    return buffer.getvalue()


def run_notebook(prefix, path, output, report):
    namespace = {'__name__': '__main__'}
    pending = [f for f in FIGURES if f['notebook'] == prefix]
    for index, cell in enumerate(path.read_text().split('#%%')):
        started = time.monotonic()
        exec(compile(cell, f'{path.name}:cell{index}', 'exec'), namespace)
        plt.close('all')
        for figure in [f for f in pending if f['marker'] in cell]:
            pending.remove(figure)
            spec = figure['build'](namespace)
            (output / f'{figure["name"]}.json').write_text(json.dumps(spec))
            images, entry = {}, {'name': figure['name'], 'cell': index, 'warnings': {}}
            for theme in ('light', 'dark'):
                result = render({'spec': spec, 'theme': theme})
                if not result['ok']:
                    raise SystemExit(f'{figure["name"]} ({theme}): {json.dumps(result["errors"], indent=2)}')
                images[theme] = base64.b64decode(result['data'])
                (output / f'{figure["name"]}.{theme}.png').write_bytes(images[theme])
                entry['warnings'][theme] = result['warnings']
            (output / f'{figure["name"]}.compare.png').write_bytes(side_by_side(images['light'], images['dark']))
            report.append(entry)
        print(f'{path.name} cell {index}: {time.monotonic() - started:.1f}s', flush=True)
    for figure in pending:
        report.append({'name': figure['name'], 'error': 'no cell matched its marker'})


def main(notebooks, output):
    _quiet_notebook_environment()
    output.mkdir(parents=True, exist_ok=True)
    report = []
    for prefix, filename in NOTEBOOKS.items():
        run_notebook(prefix, notebooks / filename, output, report)
    (output / 'report.json').write_text(json.dumps(report, indent=2))
    rows = ''.join(f'<h3>{e["name"]}</h3><img src="{e["name"]}.compare.png">' for e in report if 'error' not in e)
    (output / 'index.html').write_text(
        '<!doctype html><body style="background:#808080;font-family:sans-serif">'
        f'<h1>figspec gallery: light | dark</h1>{rows}</body>')
    missing = [e for e in report if 'error' in e]
    print(f'{len(report) - len(missing)} figures rendered; {len(missing)} missing: {missing}')
    return 1 if missing else 0


if __name__ == '__main__':
    args = sys.argv[1:]
    notebook_dir = Path(args[0]) if args else Path.home() / 'dev' / 'handson-qm'
    output_dir = Path(args[1]) if len(args) > 1 else HERE.parents[1] / 'gallery-out'
    sys.exit(main(notebook_dir, output_dir))
