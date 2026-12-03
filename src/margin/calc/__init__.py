"""Margin's calculator and its one expression language (from Study Reader's calculator).

- `engine`: `Calculator` (exact arithmetic, variables, `ans`, user functions, derivatives,
  integrals, sums, products, solve), `CalcError` and the result types.
- `latex`: the math field's LaTeX to plain expressions (`latex_to_expr`) and results back to LaTeX.
- `symbolic`: derivatives and formulas through SymPy.
- `analysis`: adaptive Gauss–Kronrod integrals and root finding.

`web/src/calc/` is the TypeScript port the page runs; `tests/calc_cases.json` holds both to the
same answers.
"""

from .engine import CalcError, Calculator, Formula, Function, Roots, UnknownName, format_value, parse_value, store_value
from .latex import LatexError, expr_to_latex, fraction_latex, fraction_of, latex_to_expr, number_latex

__all__ = [
    "CalcError", "Calculator", "Formula", "Function", "LatexError", "Roots", "UnknownName", "expr_to_latex", "format_value",
    "fraction_latex", "fraction_of", "latex_to_expr", "number_latex", "parse_value", "store_value",
]  # fmt: skip
