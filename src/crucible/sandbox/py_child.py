"""Runs inside the sandboxed child process. Reads a JSON job on stdin, writes JSON on stdout.

Job: {"code": str, "calls": [{"fn": "exact", "args": [...]}, ...]}
The code may only import from a small allow-list, and its builtins are trimmed. Resource
limits are applied by the parent (rlimits, and bubblewrap when available); this file adds
the in-process restrictions.
"""

import ast
import builtins
import json
import sys

ALLOWED_IMPORTS = {
    "math", "fractions", "itertools", "functools", "collections", "statistics", "decimal",
    "random", "operator", "sympy", "numpy", "scipy", "mpmath", "typing", "dataclasses", "cmath",
}
BANNED_NAMES = {"open", "exec", "eval", "compile", "__import__", "input", "breakpoint", "exit", "quit", "globals", "locals", "vars", "getattr", "setattr", "delattr", "memoryview"}


def check(tree: ast.AST) -> None:
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for a in node.names:
                if a.name.split(".")[0] not in ALLOWED_IMPORTS:
                    raise ImportError(f"import of {a.name!r} is not allowed")
        elif isinstance(node, ast.ImportFrom):
            if (node.module or "").split(".")[0] not in ALLOWED_IMPORTS or node.level:
                raise ImportError(f"import from {node.module!r} is not allowed")
        elif isinstance(node, ast.Name) and node.id in BANNED_NAMES:
            raise NameError(f"use of {node.id!r} is not allowed")
        elif isinstance(node, ast.Attribute) and node.attr.startswith("__"):
            raise NameError(f"dunder attribute {node.attr!r} is not allowed")


def to_number(v):
    """Coerce a SymPy/NumPy/Fraction/float result to (float, exact_string)."""
    text = None
    try:
        import sympy

        if isinstance(v, sympy.Basic):
            text = str(sympy.nsimplify(v)) if v.is_Rational else str(v)
            v = float(sympy.N(v, 30))
    except ImportError:
        pass
    from fractions import Fraction

    if isinstance(v, Fraction):
        text = f"{v.numerator}/{v.denominator}" if v.denominator != 1 else str(v.numerator)
    if isinstance(v, bool):
        raise TypeError("result is a bool, expected a number")
    f = float(v)
    if f != f or f in (float("inf"), float("-inf")):
        raise ValueError(f"result is not finite: {f}")
    return f, text


def main() -> None:
    job = json.loads(sys.stdin.read())
    out = {"ok": True, "results": []}
    try:
        tree = ast.parse(job["code"])
        check(tree)
        real_import = builtins.__import__

        def guarded_import(name, globals=None, locals=None, fromlist=(), level=0):
            # Only gate imports made by the submitted code itself; library internals import freely.
            caller = sys._getframe(1).f_globals.get("__name__")
            if caller == "__crucible__" and name.split(".")[0] not in ALLOWED_IMPORTS:
                raise ImportError(f"import of {name!r} is not allowed")
            return real_import(name, globals, locals, fromlist, level)

        safe = {k: getattr(builtins, k) for k in dir(builtins) if k not in BANNED_NAMES and not k.startswith("_")}
        safe["__import__"] = guarded_import
        safe["__build_class__"] = builtins.__build_class__
        ns = {"__builtins__": safe, "__name__": "__crucible__"}
        exec(compile(tree, "<item>", "exec"), ns)
        for call in job["calls"]:
            fn = ns.get(call["fn"])
            if not callable(fn):
                out["results"].append({"ok": False, "error": f"code does not define {call['fn']}()"})
                continue
            try:
                value, text = to_number(fn(*call.get("args", [])))
                out["results"].append({"ok": True, "value": value, "text": text})
            except Exception as e:  # noqa: BLE001 - reported to the parent verbatim
                out["results"].append({"ok": False, "error": f"{type(e).__name__}: {e}"})
    except Exception as e:  # noqa: BLE001
        out = {"ok": False, "error": f"{type(e).__name__}: {e}"}
    sys.stdout.write(json.dumps(out))


if __name__ == "__main__":
    main()
