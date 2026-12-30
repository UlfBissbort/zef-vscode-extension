# +++
# ET.PythonFile('🍃-78d78808bc483c54782a',
#   tag_=[],
#   created=Time('2026-11-06 09:15:28 +0800')
# )
# +++

"""JSON boundary: python -m figspec < request.json > result.json

    python -m figspec --capabilities
"""
import json
import sys

from .render import BACKENDS, capabilities, render


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    try:
        if args == ['--capabilities']:
            result = {'ok': True, 'renderers': {name: capabilities(name) for name in BACKENDS}}
        elif args:
            result = {'ok': False, 'errors': [{'path': '', 'message': 'usage: python -m figspec [--capabilities] < request.json'}]}
        else:
            result = render(json.load(sys.stdin))
    except json.JSONDecodeError as error:
        result = {'ok': False, 'errors': [{'path': '', 'message': f'invalid JSON: {error}'}]}
    except Exception as error:  # the JSON boundary reports bugs as data too
        result = {'ok': False, 'errors': [{'path': '', 'message': f'internal error: {type(error).__name__}: {error}'}]}
    json.dump(result, sys.stdout)
    sys.stdout.write('\n')
    return 0 if result.get('ok') else 1


if __name__ == '__main__':
    sys.exit(main())
