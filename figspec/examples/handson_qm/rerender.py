# +++
# ET.PythonFile('🍃-5b746cbc4e08bc4b580d',
#   tag_=[],
#   created=Time('2026-11-06 09:42:03 +0800')
# )
# +++

"""Re-render a gallery from its saved specs, without re-running any notebook.

    uv run --group gallery python examples/handson_qm/rerender.py [GALLERY_DIR]

Specs are plain JSON values, so theme or renderer changes can be checked in
seconds instead of repeating minutes of simulation.
"""
import base64
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1]))
sys.path.insert(0, str(HERE))

from figspec import render  # noqa: E402
from run import side_by_side  # noqa: E402


def main(gallery):
    specs = sorted(p for p in gallery.glob('*.json') if p.name != 'report.json')
    for path in specs:
        spec = json.loads(path.read_text())
        images = {}
        for theme in ('light', 'dark'):
            result = render({'spec': spec, 'theme': theme})
            if not result['ok']:
                raise SystemExit(f'{path.stem} ({theme}): {json.dumps(result["errors"], indent=2)}')
            images[theme] = base64.b64decode(result['data'])
            (gallery / f'{path.stem}.{theme}.png').write_bytes(images[theme])
        (gallery / f'{path.stem}.compare.png').write_bytes(side_by_side(images['light'], images['dark']))
    print(f'{len(specs)} figures re-rendered')


if __name__ == '__main__':
    main(Path(sys.argv[1]) if len(sys.argv) > 1 else HERE.parents[1] / 'gallery-out')
