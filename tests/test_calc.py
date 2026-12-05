"""Margin's calculator engine (margin.calc), from Study Reader: its own tests, moved over, and the
calculation-grading cases of its quiz. The page's port (web/src/calc/) is held to the same answers
by tests/test_calc_parity.py."""

import math
import time
from fractions import Fraction

import pytest

from margin.calc.latex import LatexError, expr_to_latex, fraction_of, latex_to_expr, number_latex
from margin.calc.engine import Calculator, CalcError, format_value, parse_value, store_value


def test_arithmetic_and_precedence():
    c = Calculator()
    assert c.compute("2 + 3 ^ 2") == 11
    assert c.compute("-2**2") == -4
    assert c.compute("7 // 2 + 7 % 2") == 4
    assert c.compute("sqrt(16) + log(8, 2) + ln(e)") == 8
    assert c.compute("factorial(5) / comb(5, 2)") == 12
    assert math.isclose(c.compute("sin(pi / 6)"), 0.5)
    assert c.compute("sin(pi)") == 0.0


def test_ans_and_variables():
    c = Calculator()
    assert c.evaluate("x = 4") == ("x", 4)
    assert c.evaluate("x * 2")[1] == 8
    assert c.evaluate("ans + x")[1] == 12
    with pytest.raises(CalcError):
        c.evaluate("pi = 3")


def test_degrees():
    c = Calculator(degrees=True)
    assert math.isclose(c.compute("cos(60)"), 0.5)
    assert math.isclose(c.compute("atan(1)"), 45)


@pytest.mark.parametrize("expr", [
    "1/0", "sqrt(-1)", "(-8) ^ (1/3)", "9 ^ 9 ^ 9", "factorial(100000)", "__import__('os')",
    "x", "sin", "2 +", "(1).real", "[1, 2]", "True + 1", "abs(1, 2)",
])
def test_errors_are_friendly(expr):
    with pytest.raises(CalcError):
        Calculator().compute(expr)


def test_format_value():
    assert format_value(3.0) == "3"
    assert format_value(0.1 + 0.2) == "0.3"
    assert format_value(1 / 3) == "0.333333333333"
    assert format_value(2**100) == "1.2676506002e+30"
    assert format_value(math.inf) == "∞"


def test_exact_fractions():
    c = Calculator()
    assert c.compute("0.1 + 0.2") == Fraction(3, 10)
    assert c.compute("1/3 + 1/6") == Fraction(1, 2)
    assert c.compute("2^-2") == Fraction(1, 4)
    assert c.compute("6/3") == 2 and isinstance(c.compute("6/3"), int)
    assert c.compute("gcd(8/2, 6)") == 2
    assert isinstance(c.compute("sqrt(2) / 2"), float)
    assert format_value(Fraction(1, 3)) == "0.333333333333"
    assert parse_value(store_value(Fraction(-7, 2))) == Fraction(-7, 2)
    assert parse_value(store_value(0.5)) == 0.5 and parse_value("3") == 3
    c.variables.update(x=2, y=3)
    assert c.compute("xy") == 6  # implied multiplication of known names


def test_fraction_of():
    assert fraction_of(Fraction(3, 4)) == Fraction(3, 4)
    assert fraction_of(math.sin(math.pi / 6)) == Fraction(1, 2)  # float noise near a simple fraction
    assert fraction_of(math.pi) is None and fraction_of(math.sqrt(2)) is None
    assert fraction_of(4) is None and fraction_of(Fraction(1, 10**20)) is None
    assert number_latex("1.5e+20") == "1.5\\times10^{20}" and number_latex("-∞") == "-\\infty"


@pytest.mark.parametrize("latex, expr", [
    (r"\frac{1}{2+3}", "(1)/(2+3)"),
    (r"\frac34x", "(3)/(4)*x"),
    (r"2\pi r", "2*pi*r"),
    (r"3\left(x+1\right)", "3*(x+1)"),
    (r"\sqrt{2}\cdot\sqrt[3]{8}", "sqrt(2)*cbrt(8)"),
    (r"\sqrt[4]{16}", "(16)^(1/(4))"),
    (r"x^{10}+e^2", "x^(10)+e^(2)"),
    (r"\sin2x", "sin(2*x)"),
    (r"\sin^{-1}\left(1\right)", "asin(1)"),
    (r"\sin^2\left(x\right)", "(sin(x))^(2)"),
    (r"\log_{2}\left(8\right)", "log(8, 2)"),
    (r"\left|x\right|+|y|", "abs(x)+abs(y)"),
    (r"\left\lfloor2.5\right\rfloor", "floor(2.5)"),
    (r"5!", "factorial(5)"),
    (r"7\%2", "7%2"),
    (r"\operatorname{comb}\left(5,2\right)", "comb(5,2)"),
    (r"x_{1}=2.5e3", "x_1=2.5e3"),
    (r"1.5\times10^{20}", "1.5*10^(20)"),
    (r"\infty", "inf"),
])
def test_latex_to_expr(latex, expr):
    assert latex_to_expr(latex) == expr


@pytest.mark.parametrize("latex", [r"\frac{\placeholder{}}{2}", r"\int x", r"!"])
def test_latex_errors(latex):
    with pytest.raises(LatexError):
        latex_to_expr(latex)


def test_plain_expressions_load_into_the_math_field():
    c = Calculator()
    for expr in ("sqrt(2) * sin(pi/4) + 3^10 % 7", "log10(100) + 2**10 // 3"):
        assert c.compute(latex_to_expr(expr_to_latex(expr))) == c.compute(expr)


@pytest.mark.parametrize("expr", [
    "comb(3000000, 1500000)", "perm(300000)", "perm(3000000, 1500000)", "round(1/3, 3000000)", "1+" * 3000 + "1",
])
def test_huge_work_is_refused_before_it_is_done(expr):
    started = time.monotonic()
    with pytest.raises(CalcError):
        Calculator().compute(expr)
    assert time.monotonic() - started < 1


def test_guarded_functions_still_compute():
    c = Calculator()
    assert c.compute("comb(52, 5)") == 2598960 and c.compute("perm(5, 2)") == 20 and c.compute("perm(5)") == 120
    assert c.compute("round(2.567, 2)") == Fraction(257, 100) and c.compute("round(7/2)") == 4


def test_round_and_log_follow_school_conventions():
    """Halves round away from zero and log is base 10, as on a handheld calculator."""
    c = Calculator()
    assert c.compute("round(2.5)") == 3 and c.compute("round(-2.5)") == -3 and c.compute("round(0.5)") == 1
    assert c.compute("round(0.125, 2)") == Fraction(13, 100) and c.compute("round(1250, -2)") == 1300
    assert c.compute("round(sqrt(6.25))") == 3 and c.compute("round(sqrt(0.015625), 2)") == 0.13
    assert c.compute("round(sqrt(2), 3)") == 1.414 and c.compute("round(-1/3, 2)") == Fraction(-33, 100)
    assert c.compute("log(1000)") == 3 and c.compute("log(8, 2)") == 3 and c.compute("ln(e)") == 1
    assert c.compute(latex_to_expr(r"\log\left(100\right)")) == 2


def test_a_function_name_is_never_a_product_of_variables():
    c = Calculator()
    for v in ("s = 2", "i = 3", "n = 5", "x = 7"):
        c.evaluate(v)
    with pytest.raises(CalcError, match="function"):
        c.compute("sin")  # not s·i·n
    with pytest.raises(CalcError, match="needs a value"):
        c.compute(latex_to_expr("\\sin"))  # sin()
    with pytest.raises(CalcError, match="function sin"):
        c.compute("xsin")
    assert c.compute(latex_to_expr("sin x")) == c.compute("sinx") == c.compute("sin(x)")  # not s·i·n·x
    assert c.compute(latex_to_expr("2sin x")) == 2 * c.compute("sin(x)")
    assert c.compute("sinhx") == c.compute("sinh(x)")  # the longest name
    assert c.compute("nx") == 35 and c.compute("nis") == 30  # products as before
    c.evaluate("sinx = 1")
    assert c.compute("sinx") == 1  # a variable of that name comes first


# -- functions, derivatives, integrals, sums, solve ----------------------------------------------
from margin.calc.engine import Formula, Function, Roots  # noqa: E402


def test_defined_functions_and_their_derivatives():
    c = Calculator()
    name, fn = c.evaluate("f(x) = x^3 + 2*x")
    assert name == "f" and isinstance(fn, Function) and fn.params == ("x",)
    assert c.compute("f(2)") == 12 and c.compute("f'(2)") == 14 and c.compute("f''(2)") == 12
    assert c.compute("f'''(5)") == 6 and c.compute("2*f(1) + f'(0)") == 8
    assert c.compute("f'(1/2)") == Fraction(11, 4)  # exact, like the rest
    formula = c.compute("f'(x)", rich=True)
    assert isinstance(formula, Formula) and formula.latex == "3 x^{2} + 2"
    with pytest.raises(CalcError):
        c.compute("f'(x)")  # a formula only where one is asked for (not in quiz grading)
    assert c.derivative_latex(fn) == r"f^{\prime}\left(x\right)=3 x^{2} + 2"


def test_functions_see_variables_when_used():
    c = Calculator()
    c.evaluate("h(x) = a*x^2")
    with pytest.raises(CalcError, match="Unknown name 'a'"):
        c.compute("h(2)")
    c.evaluate("a = 3")
    assert c.compute("h(2)") == 12 and c.compute("h'(2)") == 12
    assert c.compute("h'(x)", rich=True).latex == "6 x"  # a's value goes in
    c.evaluate("x = 5")
    assert c.compute("h'(x)", rich=True) == 30  # x has a value now
    assert c.compute("h(2)") == 12  # the variable x doesn't reach inside h


def test_several_variables_and_partial_derivatives():
    c = Calculator()
    c.evaluate("g(x, y) = x^2*y + y")
    assert c.compute("g(1, 2)") == 4
    assert c.compute("diff(g, x)(1, 2)") == 4 and c.compute("diff(g, y)(3, 0)") == 10
    assert c.compute("diff(g, x, y)", rich=True).latex == "2 x"
    with pytest.raises(CalcError, match="variables"):
        c.compute("g'(1)")
    with pytest.raises(CalcError, match="takes 2 values"):
        c.compute("g(1)")


def test_derivatives_of_expressions():
    c = Calculator()
    assert c.compute("diff(x^2*sin(x), x)", rich=True).latex == r"x^{2} \cos\left(x \right) + 2 x \sin\left(x \right)"
    c.evaluate("x = 2")
    assert c.compute("diff(x^3, x)") == 12 and c.compute("diff(x^3, x, 2)") == 12
    assert math.isclose(c.compute("diff(sin(x), x)"), math.cos(2))
    assert c.compute("diff(t^2, t)", rich=True).latex == "2 t"


def test_derivatives_follow_the_angle_unit():
    c = Calculator(degrees=True)
    c.evaluate("s(x) = sin(x)")
    assert math.isclose(c.compute("s'(0)"), math.pi / 180)
    assert math.isclose(c.compute("s(30)"), 0.5)


@pytest.mark.parametrize("expr, message", [
    ("k'(2)", "Can't differentiate floor"), ("r(2)", "can't call itself"), ("q", "is a function"),
])
def test_function_errors(expr, message):
    c = Calculator()
    c.evaluate("k(x) = floor(x)")
    c.evaluate("r(x) = r(x - 1)")
    c.evaluate("q(x) = x")
    with pytest.raises(CalcError, match=message):
        c.compute(expr)


def test_definitions_replace_variables_and_back():
    c = Calculator()
    c.evaluate("f = 2")
    c.evaluate("f(x) = x + 1")
    assert "f" not in c.variables and c.compute("f(1)") == 2
    c.evaluate("f = 3")
    assert "f" not in c.functions and c.compute("f") == 3
    with pytest.raises(CalcError):
        c.evaluate("sin(x) = x")
    with pytest.raises(CalcError):
        c.evaluate("f(pi) = 1")


def test_integrals_sums_and_products():
    c = Calculator()
    assert c.compute("integral(x^2, x, 0, 1)") == Fraction(1, 3)  # a polynomial: exact
    assert math.isclose(c.compute("integral(sin(x), x, 0, pi)"), 2)
    assert math.isclose(c.compute("integral(exp(-x^2), x, -inf, inf)"), math.sqrt(math.pi))
    assert math.isclose(c.compute("integral(1/x^2, x, 1, inf)"), 1)
    with pytest.raises(CalcError, match="settle"):
        c.compute("integral(1/x, x, 1, inf)")
    assert c.compute("sum(n^2, n, 1, 10)") == 385 and c.compute("prod(n, n, 1, 6)") == 720
    assert c.compute("sum(1/2^n, n, 1, 3)") == Fraction(7, 8)
    assert math.isclose(c.compute("sum(1/n^2, n, 1, 5000)"), math.pi**2 / 6, rel_tol=1e-3)
    c.evaluate("f(x) = 3*x^2")
    assert c.compute("integral(f(x), x, 0, 2)") == 8 and c.compute("integral(f'(t), t, 0, 1)") == 3


def test_solve():
    c = Calculator()
    roots = c.compute("solve(x^2 = 2, x)", rich=True)
    assert isinstance(roots, Roots) and [round(r, 12) for r in roots.values] == [round(-2**0.5, 12), round(2**0.5, 12)]
    assert c.compute("solve(2*x + 1 = 0, x)") == Fraction(-1, 2)  # exact when it is a simple fraction
    assert math.isclose(c.compute("solve(x^2 = 2, x, 1)"), 2**0.5)
    assert math.isclose(c.compute("solve(cos(x) = x, x)"), 0.7390851332151607)
    assert c.compute("solve((x-3)^2, x)") == 3  # touches zero without crossing
    assert [r for r in c.compute("solve(sin(x), x, 1, 7)", rich=True).values] == pytest.approx([math.pi, 2 * math.pi])
    with pytest.raises(CalcError, match="No solution"):
        c.compute("solve(1/x, x)")  # a pole is not a root
    with pytest.raises(CalcError, match="several"):
        c.compute("solve(x^2 = 2, x) + 1", rich=True)
    c.evaluate("f(x) = x^3 - x")
    assert len(c.compute("solve(f(x) = 0, x)", rich=True).values) == 3


@pytest.mark.parametrize("latex, expr", [
    (r"f(x)=x^3+2x", "f(x)=x^(3)+2*x"),
    (r"f\left(x\right)=x^2", "f(x)=x^(2)"),
    (r"g(x,y)=x^2y", "g(x,y)=x^(2)*y"),
    (r"f^{\prime}(2)", "f'(2)"),
    (r"f^{\prime}^{\prime}\left(x\right)", "f''(x)"),
    (r"f^{\prime\prime}(x)", "f''(x)"),
    (r"af(3)", "a*f(3)"),
    (r"\frac{d}{dx}\left(x^2\sin x\right)", "diff(x^(2)*sin(x), x)"),
    (r"\frac{d}{dx}x^2\sin x+1", "diff(x^(2)*sin(x), x)+1"),
    (r"\frac{d^2}{dx^2}\left(x^3\right)", "diff(x^(3), x, x)"),
    (r"\frac{df}{dx}(2)", "diff(f, x)(2)"),
    (r"\frac{\partial^2g}{\partial x\partial y}\left(1,2\right)", "diff(g, x, y)(1,2)"),
    (r"\int_0^1x^2dx", "integral(x^(2), x, 0, 1)"),
    (r"\int_{0}^{\pi}\sin\left(x\right)\,\mathrm{d}x+1", "integral(sin(x), x, 0, pi)+1"),
    (r"\sum_{n=1}^{10}\frac{1}{n}+1", "sum((1)/(n), n, 1, 10)+1"),
    (r"\prod\limits_{k=1}^{5}k", "prod(k, k, 1, 5)"),
    (r"\operatorname{solve}\left(x^2=2,x\right)", "solve(x^(2)=2,x)"),
])
def test_calculus_latex(latex, expr):
    assert latex_to_expr(latex, {"f", "g"}) == expr


def test_quiz_answers_read_latex_as_before():
    """Without the calculator's functions, LaTeX reads as the phone's port reads it."""
    assert latex_to_expr(r"f(x)") == "f*(x)"
    with pytest.raises(LatexError, match="doesn't know"):
        latex_to_expr(r"\int_0^1 x dx")


def test_formulas_read_back_into_the_math_field():
    c = Calculator()
    for expr in ["diff(x^2*sin(x)*cos(x), x)", "diff(tan(x)/x, x)", "diff(asinh(x) + abs(x) + ln(x), x)"]:
        formula = c.compute(expr, rich=True)
        again = Calculator()
        again.variables["x"] = Fraction(7, 10)
        expected = Calculator()
        expected.variables["x"] = Fraction(7, 10)
        assert math.isclose(again.compute(latex_to_expr(formula.latex, set())), expected.compute(expr))


@pytest.mark.parametrize("latex, expr", [
    (r"\lambda=0.5", "λ=0.5"), (r"\lambda t", "λ*t"), (r"2\pi\sigma", "2*pi*σ"), (r"\Delta t", "Δ*t"),
    (r"x\lambda", "x*λ"), (r"\sigma_{1}^2", "σ_1^(2)"), (r"\lambda e^{-\lambda t}", "λ*e^(-λ*t)"),
    (r"\vartheta+\varepsilon", "θ+ε"), ("ϑ+µ", "θ+μ"), ("2π", "2*pi"), (r"2\tau", "2*tau"),
    (r"f\left(\lambda\right)=\lambda^2", "f(λ)=λ^(2)"), (r"\phi(x,\theta)=x\theta", "φ(x,θ)=x*θ"),
    (r"\frac{d}{d\theta}\sin\theta", "diff(sin(θ), θ)"), (r"\int_0^{\pi}\sin\theta\,d\theta", "integral(sin(θ), θ, 0, pi)"),
    (r"\sum_{\nu=1}^{3}\nu", "sum(ν, ν, 1, 3)"),
])
def test_greek_letters_are_names_of_one_letter(latex, expr):
    assert latex_to_expr(latex, set()) == expr


def test_greek_names_work_and_are_written_back_as_commands():
    c = Calculator()
    for line in [r"\lambda=0.5", "t=2", r"g(t)=\lambda e^{-\lambda t}"]:
        name, value = c.evaluate(latex_to_expr(line, c.function_names()))
    assert math.isclose(c.compute(latex_to_expr(r"\lambda t", set())), 1.0)
    assert math.isclose(c.compute("g(1)"), 0.5 * math.exp(-0.5))
    assert c.derivative_latex(value) == r"g^{\prime}\left(t\right)=- \lambda^{2} e^{- t \lambda}"
    c.evaluate(latex_to_expr(r"h(\mu)=\mu^2\sigma", set()))
    formula = c.compute(latex_to_expr(r"h^{\prime}(\mu)", {"h"}), rich=True)
    assert formula.latex == r"2 \mu \sigma"
    assert latex_to_expr(formula.latex, set()) == "2*μ*σ"
    assert expr_to_latex("λ*t^2+σ_1") == r"\lambda*t^{2}+\sigma_1"
    with pytest.raises(LatexError, match="doesn't know"):
        latex_to_expr(r"\Alpha", set())  # looks Latin: A


@pytest.mark.parametrize("latex, expr", [
    (r"p_1=\$8", "p_1=8"),
    (r"\$8+\$2.50", "8+2.50"),
    (r"2\cdot\$8", "2*8"),
    ("€5", "5"),
    (r"\pounds 3x", "3*x"),
    (r"p=\$1{,}200", "p=1200"),
    (r"1{,}234{,}567.25", "1234567.25"),
    (r"12\,500+1", "12500+1"),
    (r"2\,x", "2*x"),
    (r"1{,}20", "1*(,)*20"),  # not a thousands separator: left as it was
    (r"1.5{,}200", "1.5*(,)*200"),
])
def test_calculator_reads_past_currency_signs(latex, expr):
    assert latex_to_expr(latex, set()) == expr
    c = Calculator()
    assert c.evaluate(latex_to_expr(r"p_1=\$8", set())) == ("p_1", 8)
    assert c.compute("p_1*3") == 24


def test_quiz_answers_still_refuse_currency_signs():
    """Quiz answers are read as the phone reads them (CalcLatex.kt), which knows no currency."""
    with pytest.raises(LatexError):
        latex_to_expr(r"\$8")
    assert latex_to_expr(r"1{,}200") == "1*(,)*200"


# -- the calculation-grading cases of Study Reader's quiz (its tests/test_quiz.py) ------------------------
def _quiz_grade(answer, latex: str, tolerance: float | None = None) -> str:
    """Study Reader's quiz.grade for a calculation question: the typed LaTeX read as the quiz reads it,
    then right within 1% of the answer unless the question gives an absolute tolerance. Raises
    LatexError or CalcError (an input error) when the answer can't be read."""
    if not latex.strip():
        raise CalcError("Enter a number")
    given = float(Calculator().compute(latex_to_expr(latex)))
    expected = float(Calculator().compute(str(answer)))
    tol = 0.01 * abs(expected) if tolerance is None else tolerance
    return "correct" if math.isclose(given, expected, rel_tol=0, abs_tol=tol + 1e-12) else "incorrect"


def test_quiz_calculation_grading():
    assert _quiz_grade("41", "41") == "correct"
    assert _quiz_grade("41", r"\frac{82}{2}") == "correct"
    assert _quiz_grade("41", "40.7") == "correct"  # within 1%
    assert _quiz_grade("41", "40") == "incorrect"
    assert _quiz_grade("41", "40", tolerance=1.5) == "correct"
    assert _quiz_grade("sqrt(2)/2", r"\frac{\sqrt{2}}{2}") == "correct"
    assert _quiz_grade("sqrt(2)/2", "0.7071") == "correct"
    with pytest.raises((LatexError, CalcError)):
        _quiz_grade("41", r"\frac{1}{")
    with pytest.raises(CalcError):
        _quiz_grade("41", "")


def test_a_calculation_answer_too_large_to_grade_is_an_input_error():
    with pytest.raises((CalcError, OverflowError)):
        _quiz_grade("2", "10^{400}")


# -- Margin's answers are read with the calculator's language ----------------------------------------------
from margin.util import NumberParseError, parse_number  # noqa: E402


@pytest.mark.parametrize("text, value", [
    ("3/8", 0.375), ("sqrt(2)/2", math.sqrt(2) / 2), ("2e-3", 0.002), ("1.5 × 10^3", 1500), ("6.02e23", 6.02e23),
    ("pi/4", math.pi / 4), ("-1/3", -1 / 3), ("2^-2", 0.25), ("0.1+0.2", 0.3), ("(1+sqrt(5))/2", (1 + math.sqrt(5)) / 2),
    ("ln(2)", math.log(2)), ("log(8, 2)", 3), ("log10(1000)", 3), ("100%7", 2), ("7//2", 3), ("10**-2", 0.01),
    ("3 ÷ 4", 0.75), ("−5", -5), (" 42 ", 42), ("1,000", 1000), ("round(2.5)", 3), ("round(-2.5)", -3),
    ("round(2.675, 2)", 2.68), ("gcd(8/2, 6)", 2), ("cbrt(-27)", -3), ("comb(52, 5)", 2598960), ("€5", 5), ("£3.50", 3.5),
    ("12.5%", 0.125), ("hypot(3, 4)", 5), ("max(1/3, 0.3)", 1 / 3), ("2 sqrt(2)", None),
])  # fmt: skip
def test_answers_read_the_calculators_language(text, value):
    if value is None:
        with pytest.raises(NumberParseError):
            parse_number(text)
    else:
        assert parse_number(text) == pytest.approx(value)


@pytest.mark.parametrize("latex, value", [
    (r"\frac{\sqrt{2}}{2}", math.sqrt(2) / 2), (r"\$1{,}250", 1250), (r"50\%", 0.5), (r"1.5\times10^{-3}", 0.0015),
    (r"\frac{3}{8}", 0.375), (r"2\pi", 2 * math.pi), (r"\exponentialE^{2}", math.exp(2)), (r"\sqrt[3]{27}", 3),
    (r"\log_{2}\left(8\right)", 3), (r"\left|-3\right|", 3), (r"5!", 120), (r"\operatorname{comb}\left(5,2\right)", 10),
    (r"1-\left(\frac{5}{6}\right)^4", 1 - (5 / 6) ** 4), (r"12\,500", 12500),
])  # fmt: skip
def test_answers_typed_in_the_math_field(latex, value):
    """The page converts what the math field holds with latex_to_expr (calculator mode, no functions of
    its own) before sending it: what reaches the server is a plain expression."""
    assert parse_number(latex_to_expr(latex, set())) == pytest.approx(value)


@pytest.mark.parametrize("text, message", [
    ("integral(x^2, x, 0, 1)", "can't use integral"), ("solve(x = 2, x)", "can't use solve"), ("diff(x^2, x)", "can't use diff"),
    ("sum(n, n, 1, 3)", "can't use sum"), ("abc", "Could not read “abc” as a number"), ("1 +", "Could not read"),
    ("ans", "No previous answer"), ("1/0", "Division by zero"), ("sqrt(-1)", "Outside the function's domain"),
    ("sin", "is a function"), ("10^400", "too large"), ("inf", "not a finite number"), ("x = 2", "Could not read"),
])  # fmt: skip
def test_answer_errors_say_what_is_wrong(text, message):
    with pytest.raises(NumberParseError, match=message):
        parse_number(text)
