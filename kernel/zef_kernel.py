#!/usr/bin/env python3
# +++
# ET.PythonFile('🍃-b2bb06b900cd21f5326b',
#   tag_=[],
#   created=Time('2026-03-09 14:14:51 +0800')
# )
# +++

"""
Zef Notebook Kernel Runner

A simple Python kernel that executes code cells and returns structured output.
Communication is via stdin/stdout using JSON messages.

Protocol, one JSON object per line and one reply per request:
- Input: {"cell_id": "...", "code": "...", "display": {"theme": "light" | "dark"}, "variables": {"name": value}}
- Output: {
    "cell_id": "...",
    "status": "ok" | "error",
    "result": "repr of last expression or null",
    "stdout": "captured stdout",
    "stderr": "captured stderr", 
    "side_effects": [{"what": "stdout", "content": "..."}, ...],
    "error": {"type": "...", "message": "...", "traceback": "..."} (if status is error)
  }
"""

import atexit
import json
import os
import signal
import sys
import threading
import traceback
import io
from contextlib import contextmanager, redirect_stdout, redirect_stderr
from code import InteractiveInterpreter


def matplotlib_defaults(theme):
    """Pure mapping from a display preference to Matplotlib defaults."""
    if theme not in ('light', 'dark'):
        raise ValueError('display.theme must be light or dark')
    dark = theme == 'dark'
    background = '#16181D' if dark else '#FFFFFF'
    foreground = '#E6E8ED' if dark else '#20242B'
    return {
        'figure.facecolor': background,
        'axes.facecolor': '#1C1F26' if dark else '#FFFFFF',
        'text.color': foreground, 'axes.labelcolor': foreground,
        'xtick.color': foreground, 'ytick.color': foreground,
        'axes.edgecolor': '#626B79' if dark else '#8793A5',
        'grid.color': '#626B79' if dark else '#8793A5',
        'legend.facecolor': '#22262E' if dark else '#FFFFFF',
        'legend.edgecolor': '#626B79' if dark else '#8793A5',
        'savefig.facecolor': 'auto', 'savefig.edgecolor': 'auto',
    }


@contextmanager
def notebook_rendering(display, figures):
    """Adapt Matplotlib's process-local API for one request; restore it on exit."""
    theme = display.get('theme', 'light')
    defaults = matplotlib_defaults(theme)
    try:
        import matplotlib
    except ModuleNotFoundError as exc:
        if exc.name != 'matplotlib':
            raise
        yield
        return
    from cycler import cycler
    defaults['axes.prop_cycle'] = cycler(color=(
        ['#6CA6E0', '#F2A65A', '#7BC88F', '#EF7B7B', '#B497E0',
         '#C9A27E', '#EE9AD0', '#AEB4BE', '#D5D06A', '#5FCFDD']
        if theme == 'dark' else
        ['#1F77B4', '#DD6A07', '#2CA02C', '#D62728', '#9467BD',
         '#8C564B', '#D45FA8', '#7F7F7F', '#8F9014', '#0E97A6']))
    with matplotlib.rc_context(rc=defaults):
        import matplotlib.pyplot as plt
        original_show = plt.show

        def show(*args, **kwargs):
            figures.extend(capture_figures(theme))

        plt.show = show
        try:
            yield
        finally:
            try:
                figures.extend(capture_figures(theme))
            finally:
                plt.show = original_show


def capture_figures(theme):
    """Return image values without overriding author-specified colors."""
    import base64
    import matplotlib.pyplot as plt
    figures = []
    for num in plt.get_fignums():
        fig = plt.figure(num)
        try:
            buf = io.BytesIO()
            fig.savefig(buf, format='png', dpi=100, bbox_inches='tight')
            figures.append({'mime': 'image/png',
                            'data': base64.b64encode(buf.getvalue()).decode('ascii'),
                            'theme': theme})
        finally:
            plt.close(fig)
    return figures


class SideEffectCapture(io.StringIO):
    """
    A StringIO-like object that captures each write as a separate side effect.
    This allows us to track individual print() calls rather than just the final output.
    """
    def __init__(self, effect_type: str):
        super().__init__()
        self.effect_type = effect_type
        self.effects: list = []
        
    def write(self, s: str) -> int:
        # Don't capture empty strings or pure newlines between prints
        if s and s != '\n':
            # Strip trailing newline that print() adds
            content = s.rstrip('\n')
            if content:
                self.effects.append({
                    "what": self.effect_type,
                    "content": s  # Keep the original with newline
                })
        # Also write to underlying StringIO for backwards compatibility
        return super().write(s)
    
    def get_effects(self) -> list:
        return self.effects


def ignore_interrupts():
    """A handler that does nothing, not SIG_IGN, which subprocesses would inherit."""
    signal.signal(signal.SIGINT, lambda signum, frame: None)


def describe_error(e):
    """Must not raise: the user's own __str__ may."""
    def attempt(f, fallback):
        try:
            return f()
        except BaseException:
            return fallback
    return {
        'type': type(e).__name__,
        'message': attempt(lambda: str(e), '<message could not be shown>'),
        'traceback': attempt(traceback.format_exc, ''),
    }


class ZefKernel:
    """Simple Python kernel with persistent namespace."""
    
    def __init__(self):
        self.namespace = {"__name__": "__main__", "__doc__": None}
        self.interpreter = InteractiveInterpreter(self.namespace)
    
    def execute(self, code: str, cell_id: str = "", display=None) -> dict:
        """Execute code and return structured output."""
        result = {
            "cell_id": cell_id,
            "status": "ok",
            "result": None,
            "stdout": "",
            "stderr": "",
            "side_effects": [],
            "figures": [],
            "error": None
        }
        
        # Capture stdout and stderr with side effect tracking
        stdout_capture = SideEffectCapture("stdout")
        stderr_capture = SideEffectCapture("stderr")
        
        try:
            with redirect_stdout(stdout_capture), redirect_stderr(stderr_capture), \
                    notebook_rendering(display or {}, result['figures']):
                try:
                    signal.signal(signal.SIGINT, signal.default_int_handler)
                    value = self._execute_code(code)
                    if value is not None:
                        result["result"] = repr(value)
                finally:
                    ignore_interrupts()
        except BaseException as e:      # includes KeyboardInterrupt and SystemExit
            ignore_interrupts()         # the signal may have landed in the finally above
            result["status"] = "error"
            result["result"] = None
            result["error"] = describe_error(e)
        
        result["stdout"] = stdout_capture.getvalue()
        result["stderr"] = stderr_capture.getvalue()
        
        # Collect all side effects (stdout and stderr events)
        result["side_effects"] = stdout_capture.get_effects() + stderr_capture.get_effects()
        
        return result
    
    def _execute_code(self, code: str):
        """
        Execute code and return the result of the last expression.
        
        Strategy:
        1. Try to parse the entire code block
        2. If the last statement is an expression, capture its value
        3. Execute everything and return the last expression's value
        """
        import ast
        
        code = code.strip()
        if not code:
            return None
        
        # Parse the code to analyze its structure
        try:
            tree = ast.parse(code, mode='exec')
        except SyntaxError:
            # Let the actual execution handle the error
            exec(code, self.namespace)
            return None
        
        if not tree.body:
            return None
        
        # Check if the last statement is an expression
        last_stmt = tree.body[-1]
        last_value = None
        
        if isinstance(last_stmt, ast.Expr):
            # The last statement is an expression - we want its value
            # Execute all but the last statement
            if len(tree.body) > 1:
                exec_tree = ast.Module(body=tree.body[:-1], type_ignores=[])
                exec(compile(exec_tree, '<cell>', 'exec'), self.namespace)
            
            # Evaluate the last expression
            expr_code = compile(ast.Expression(body=last_stmt.value), '<cell>', 'eval')
            last_value = eval(expr_code, self.namespace)
            
            # Also store _ for interactive use
            self.namespace['_'] = last_value
        else:
            # Execute all statements normally
            exec(compile(tree, '<cell>', 'exec'), self.namespace)
        
        return last_value


def open_protocol():
    """Keep the pipes for the protocol. User code gets an empty stdin, and a stdout that goes to the log."""
    requests = os.fdopen(os.dup(0), 'r', encoding='utf-8')
    replies = os.fdopen(os.dup(1), 'w', encoding='utf-8')
    null = os.open(os.devnull, os.O_RDONLY)
    os.dup2(null, 0)
    os.dup2(2, 1)
    return requests, replies


def serve(requests, replies):
    """One reply for each request, until the extension closes the pipe."""
    kernel = ZefKernel()
    pid = os.getpid()
    for line in requests:
        request = json.loads(line)
        kernel.namespace.update(request['variables'])
        result = kernel.execute(request['code'], request['cell_id'], request['display'])
        if os.getpid() != pid:
            os._exit(0)                 # a child forked by the cell must not answer for it
        replies.write(json.dumps(result) + '\n')
        replies.flush()


def main():
    ignore_interrupts()
    code = 0
    try:
        serve(*open_protocol())
    except BaseException:
        traceback.print_exc()
        code = 1
    # Run the exit hooks (Zef finishes database writes there), but never wait for a cell's threads.
    limit = threading.Timer(2, os._exit, [code])
    limit.daemon = True
    limit.start()
    atexit._run_exitfuncs()
    os._exit(code)


if __name__ == "__main__":
    main()
