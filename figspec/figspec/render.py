# +++
# ET.PythonFile('🍃-c0a6fd7d2c97a9e70b9f',
#   tag_=[],
#   created=Time('2026-11-06 09:25:19 +0800')
# )
# +++

"""render(request) -> result: the single entry point.

Request and result are plain JSON-compatible values. Invalid input and missing
optional dependencies are reported as data ({"ok": false, "errors": [...]});
only genuine bugs raise. Backends are imported lazily, so building and
validating specs never requires a plotting library.
"""
import importlib
import importlib.util

from .schema import is_number
from .spec import validate
from .theme import resolve_theme

BACKENDS = {'matplotlib': ('.backends.mpl', 'matplotlib')}
FORMATS = ('png', 'svg')
DEFAULT_OPTIONS = {'renderer': 'matplotlib', 'format': 'png', 'dpi': 100}
MAX_PIXELS = 40_000_000


def failure(errors):
    return {'ok': False, 'errors': errors}


def _validate_options(options):
    errors = []
    if not isinstance(options, dict):
        return [{'path': 'options', 'message': 'expected an object'}]
    for key in options:
        if key not in DEFAULT_OPTIONS:
            errors.append({'path': f'options.{key}', 'message': 'unknown field'})
    merged = {**DEFAULT_OPTIONS, **options}
    if merged['renderer'] not in BACKENDS:
        errors.append({'path': 'options.renderer', 'message': f'unknown renderer; expected one of {sorted(BACKENDS)}'})
    if merged['format'] not in FORMATS:
        errors.append({'path': 'options.format', 'message': f'expected one of {list(FORMATS)}'})
    if not (is_number(merged['dpi']) and 10 <= merged['dpi'] <= 600):
        errors.append({'path': 'options.dpi', 'message': 'expected a number between 10 and 600'})
    return errors


def _load_backend(name):
    module, dependency = BACKENDS[name]
    if importlib.util.find_spec(dependency) is None:
        return None, [{'path': 'options.renderer', 'message': f'renderer {name!r} requires {dependency!r}, which is not installed'}]
    return importlib.import_module(module, __package__), []


def render(request):
    if not isinstance(request, dict):
        return failure([{'path': '', 'message': 'request must be an object'}])
    errors = [{'path': key, 'message': 'unknown field'} for key in request if key not in ('spec', 'theme', 'options')]
    if 'spec' not in request:
        errors.append({'path': 'spec', 'message': 'missing required field'})
    else:
        errors += [{**e, 'path': f'spec.{e["path"]}' if e['path'] else 'spec'} for e in validate(request['spec'])]
    theme, theme_errors = resolve_theme(request.get('theme', 'light'))
    errors += theme_errors
    options = request.get('options', {})
    errors += _validate_options(options)
    if errors:
        return failure(errors)
    options = {**DEFAULT_OPTIONS, **options}
    spec = request['spec']
    width, height = spec['size']
    if width * height * options['dpi'] ** 2 > MAX_PIXELS:
        return failure([{'path': 'options.dpi', 'message': f'image would exceed {MAX_PIXELS} pixels'}])
    backend, errors = _load_backend(options['renderer'])
    if errors:
        return failure(errors)
    return backend.render(spec, theme, options)


def capabilities(renderer='matplotlib'):
    if renderer not in BACKENDS:
        return failure([{'path': 'renderer', 'message': f'unknown renderer; expected one of {sorted(BACKENDS)}'}])
    module, dependency = BACKENDS[renderer]
    available = importlib.util.find_spec(dependency) is not None
    description = importlib.import_module(module, __package__).capabilities()
    return {'ok': True, **description, 'available': available}
