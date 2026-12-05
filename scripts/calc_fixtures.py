"""Write tests/calc_cases.json: the Python calculator's own answers (src/margin/calc), so the page's
port (web/src/calc/*.ts, and lib/grading.ts on top of it) can be checked against them by
tests/test_calc_parity.py. Run it again after changing either engine's behaviour on purpose:

    pixi run python scripts/calc_fixtures.py

It records, for LaTeX as the math field writes it, latex_to_expr's expression in both modes (quiz
answers and the calculator) and the value; for plain expressions, Calculator().compute's value in
radians and degrees; for typed answers, util.parse_number's value or message; calculator sessions
(variables, functions, derivatives, integrals, sums, solve), step by step; and how values are
written (format_value, fraction_of, number_latex). The lists of LaTeX and expressions are Study
Reader's (android/scripts/grading_fixtures.py), whose Kotlin port was checked the same way; the
fuzzed cases use a fixed seed.
"""

from __future__ import annotations

import json
import math
import os
import random
import sys
import warnings
from fractions import Fraction
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from margin.calc import engine  # noqa: E402
from margin.calc.engine import CalcError, Calculator, Formula, Function, Roots, format_value, store_value  # noqa: E402
from margin.calc.latex import LatexError, fraction_latex, fraction_of, latex_to_expr, number_latex  # noqa: E402
from margin.util import NumberParseError, parse_number  # noqa: E402

OUT = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "tests" / "calc_cases.json"
SCALE = int(os.environ.get("CALC_FUZZ", "1"))
SEED = int(os.environ.get("CALC_SEED", "20261203"))
warnings.filterwarnings("ignore", category=SyntaxWarning)  # ast.parse on "2x" and the like

# -- LaTeX as the math field writes it -------------------------------------------------------
LATEX = [
    # from tests/test_calculator.py and tests/test_quiz.py
    r"\frac{1}{2+3}", r"\frac34x", r"2\pi r", r"3\left(x+1\right)", r"\sqrt{2}\cdot\sqrt[3]{8}", r"\sqrt[4]{16}",
    r"x^{10}+e^2", r"\sin2x", r"\sin^{-1}\left(1\right)", r"\sin^2\left(x\right)", r"\log_{2}\left(8\right)",
    r"\left|x\right|+|y|", r"\left\lfloor2.5\right\rfloor", r"5!", r"7\%2", r"\operatorname{comb}\left(5,2\right)",
    r"x_{1}=2.5e3", r"1.5\times10^{20}", r"\infty", r"\frac{\placeholder{}}{2}", r"\int x", r"!", r"r=\frac{3}{2}",
    r"2r", r"\frac{1}{\placeholder{}}", r"\frac{1}{3}", r"\frac{82}{2}", "41", "40.7", "40", r"\frac{\sqrt{2}}{2}",
    "0.7071", r"\frac{1}{",
    # fractions
    r"\frac{1}{2}", r"\frac{3}{8}", r"-\frac{3}{8}", r"\frac{-3}{8}", r"\frac{\frac{1}{2}}{\frac{3}{4}}",
    r"\frac{1}{1+\frac{1}{2}}", r"\dfrac{2}{3}", r"\tfrac12", r"\cfrac{1}{2+\cfrac{1}{2}}", r"\frac{1}{0}",
    r"\frac{0}{0}", r"\frac{2\pi}{3}", r"\frac{1}{2}x", r"\frac{1}{2}\left(3\right)", r"\frac12\frac34",
    r"\frac{a}{b}", r"\frac{}{2}", r"\frac{1}", r"\frac", r"\frac{1}{3}+\frac{1}{6}", r"\frac{0.1}{0.3}",
    r"\frac{22}{7}-\pi", r"\frac{1}{3}\cdot3", r"\frac{10^{20}+1}{10^{20}}",
    # roots
    r"\sqrt{16}", r"\sqrt{-1}", r"\sqrt[3]{27}", r"\sqrt[3]{-8}", r"\sqrt[4]{81}", r"\sqrt[n]{8}", r"\sqrt[]{9}",
    r"\sqrt[2]{9}", r"\sqrt9", r"\sqrt{\frac{9}{4}}", r"2\sqrt{2}", r"\sqrt{2}^2", r"\sqrt{2}\sqrt{8}", r"\sqrt{}",
    r"\sqrt", r"\sqrt[5]{-32}", r"\sqrt[0]{2}", r"\sqrt{10^{400}}", r"\sqrt{2}^{10000}",
    # powers
    r"2^{10}", r"2^10", r"2^{-1}", r"2^-1", r"(-8)^{\frac{1}{3}}", r"\left(-8\right)^{\frac{1}{3}}", r"10^{-3}",
    r"e^{i\pi}", r"e^{2}", r"e^2", r"2^{2^{3}}", r"2^{0.5}", r"0^0", r"0^{-1}", r"0.0^{-1}", r"9^{9^{9}}",
    r"2^{20000}", r"2^{1000}", r"2^{1024}", r"2^{1023}", r"10^{400}", r"10^{-400}", r"1.5^{2000}", r"x^2",
    r"2^", r"^2", r"2^{}", r"(-1)^{10^{100}}", r"1^{10^{100}}", r"0^{10^{100}}", r"(-2)^{0.5}", r"2^{\pi}",
    r"\left(\frac{1}{2}\right)^{-3}", r"\left(-\frac{2}{3}\right)^{-3}", r"1.0001^{10000}", r"e^{1000}",
    r"10^{308}\cdot10", r"10^{308}\cdot10.0", r"\sqrt{2}\cdot10^{308}\cdot10",
    # brackets
    r"\left(1+2\right)\left(3+4\right)", r"(1+2)(3+4)", r"2(3)", r"(2)3", r"\left[1+2\right]", r"[1+2]3",
    r"\lbrack 2\rbrack", r"\left\{1\right\}", r"\left.1+2\right|", r"\left(1+2", r"1+2\right)", r"(1+2", r"1+2)",
    r"\left(\right)", r"()", r"\left|-3\right|", r"|-3|", r"|-3|+|4|", r"\lvert -2\rvert", r"\vert -2\vert",
    r"\left\lceil2.1\right\rceil", r"\lceil 2.1\rceil", r"\lfloor -2.5\rfloor", r"\left\lfloor\frac{7}{2}\right\rfloor",
    r"\left\langle1\right\rangle", r"{1+2}3", r"{}", r"\left\lvert-5\right\rvert", r"\left\vert3\right\vert",
    r"\left[2\right)", r"\left(", r"\left", r"\right", r"\right)", r"]", r"1]", r"|", r"||",
    # operators
    r"2\cdot3", r"2\times3", r"6\div4", r"2\ast3", r"7\bmod3", r"7\mod3", r"7\%3", r"1-\left(-1\right)", r"--1",
    r"-1", r"+1", r"2--3", r"2+-3", r"1/2", r"1/0", r"2*3", r"2=3", r"1,2", r"\pm1", r"1\le2", r"2**3", r"2//3",
    r"-7\bmod3", r"7.5\bmod2", r"\sqrt{2}\bmod1", r"7\bmod0", r"7.5\%0", r"x=", r"=",
    # implied multiplication
    r"2\pi", r"\pi2", r"2e", r"2e3", r"2e-3", r"2e+3", r"2e-x", r"2\exponentialE", r"\exponentialE^{2}",
    r"\frac{1}{2}\pi", r"\pi\pi", r"\pi r^2", r"2\tau", r"2\infty", r"-\infty", r"\infty-\infty", r"0\infty",
    r"2(3)(4)", r"2|3|", r"ab", r"xy", r"ee", r"2ee", r"eee", r"3.5e", r"e2", r"e3x",
    # functions
    r"\sin\left(\frac{\pi}{6}\right)", r"\sin\frac{\pi}{6}", r"\sin \pi", r"\sin 2x", r"\sin2\pi", r"\sin x+1",
    r"\sin(x)", r"\sin(\pi)", r"\cos\pi", r"\cos 0", r"\tan\frac{\pi}{4}", r"\tan\left(\frac{\pi}{2}\right)",
    r"\sin^2\left(\frac{\pi}{4}\right)+\cos^2\left(\frac{\pi}{4}\right)", r"\sin^{-1}\left(0.5\right)",
    r"\cos^{-1}(0)", r"\tan^{-1}1", r"\sin^{\left(-1\right)}0.5", r"\arcsin\left(2\right)", r"\arccos\left(0.5\right)",
    r"\arctan\left(1\right)", r"\sinh\left(1\right)", r"\cosh 0", r"\tanh(1)", r"\sinh^{-1}\left(1\right)",
    r"\arsinh 1", r"\arcosh 2", r"\arcosh 0.5", r"\artanh 0.5", r"\artanh 1", r"\artanh -0.5", r"\ln\left(e\right)",
    r"\ln e", r"\ln 0", r"\ln\left(-1\right)", r"\ln", r"\ln 10^{400}", r"\log\left(100\right)", r"\log 8",
    r"\log_2 8", r"\log_{10}\left(1000\right)", r"\log_{2}(8)", r"\log_{1}8", r"\lg 100", r"\log10(100)",
    r"\exp\left(1\right)", r"\exp 1000", r"\exp(-1000)", r"\min\left(3,4\right)", r"\max(3,4,5)", r"\max 3",
    r"\max\left(\frac{1}{3},0.3333\right)", r"\min(2,2.0)", r"\max(\infty,1)", r"\min()", r"\gcd\left(12,18\right)",
    r"\gcd(2.5,5)", r"\gcd(\sqrt{4},2)", r"\deg(\pi)", r"\operatorname{lcm}\left(4,6\right)", r"\operatorname{lcm}()",
    r"\operatorname{gcd}()", r"\operatorname{perm}\left(5,2\right)", r"\operatorname{perm}(5)",
    r"\operatorname{perm}(-1)", r"\operatorname{perm}(3,5)", r"\operatorname{round}\left(2.5\right)",
    r"\operatorname{round}\left(3.5\right)", r"\operatorname{round}\left(-2.5\right)",
    r"\operatorname{round}\left(3.14159,2\right)", r"\operatorname{round}\left(1250,-2\right)",
    r"\operatorname{round}\left(\sqrt{2},3\right)", r"\operatorname{round}(2.675,2)", r"\operatorname{round}(\pi)",
    r"\operatorname{round}(2.5,1.5)", r"\operatorname{round}(2.5,-1.5)", r"\operatorname{round}()",
    r"\operatorname{abs}\left(-2\right)", r"\operatorname{floor}(2.7)", r"\operatorname{floor}(\infty)",
    r"\operatorname{ceil}(2.1)", r"\operatorname{ceil}(-\frac{7}{2})", r"\operatorname{trunc}(-2.7)",
    r"\operatorname{trunc}(\infty-\infty)", r"\operatorname{hypot}(3,4)", r"\operatorname{hypot}(1,2,2)",
    r"\operatorname{hypot}()", r"\operatorname{atan2}(1,1)", r"\operatorname{atan2}(1)",
    r"\operatorname{\mathrm{atan2}}(1,1)", r"\operatorname{cbrt}(27)", r"\operatorname{log2}(8)",
    r"\operatorname{log2}(10)", r"\operatorname{log10}(1000)", r"\operatorname{sqrt}(2)", r"\operatorname{rad}(180)",
    r"\operatorname{foo}(2)", r"\operatorname{2x}", r"\operatorname{}", r"\operatorname", r"\mathrm{e}",
    r"\mathrm{pi}", r"\text{ans}", r"\mathit{x}", r"\mathbf{y}", r"\textrm{inf}", r"\mathnormal{tau}",
    r"\mathrm{\alpha}", r"\operatorname{comb}(5)", r"\operatorname{comb}(-1,2)", r"\operatorname{comb}(5,-1)",
    r"\operatorname{comb}(2.5,1)", r"\operatorname{comb}(52,5)", r"\operatorname{factorial}(5)",
    r"\operatorname{factorial}(2.5)", r"\operatorname{factorial}(1001)", r"\operatorname{factorial}(-1)",
    r"\operatorname{factorial}(\sqrt{25})", r"\operatorname{factorial}(5,2)", r"\operatorname{sin}(1,2)",
    r"\operatorname{sinh}(1000)", r"\operatorname{cosh}(-1000)", r"\operatorname{acosh}(1)", r"\operatorname{asin}(-1)",
    r"\operatorname{exp}(709)", r"\operatorname{exp}(710)", r"\operatorname{exp}(\infty)", r"\operatorname{sqrt}(\infty)",
    r"\sin\infty", r"\sin^{2}", r"\sin^2x", r"\cos^{-1}\left(2\right)", r"\log_{\placeholder{}}8",
    r"\log_{x}(8)", r"\log_{2}", r"\ln^{2}\left(e\right)", r"\sin\left(30\right)", r"\sin 1e300",
    # names typed as letters
    r"sqrt(16)", r"sqrt{16}", r"log10(100)", r"log2(8)", r"atan2(1,1)", r"sin(pi/6)", r"sinx", r"sin x", r"pi",
    r"tau", r"inf", r"e", r"ans", r"x", r"x_1", r"x_{12}", r"x_{a+b}", r"sqrt_2", r"log_{2}(8)", r"log_2(8)",
    r"sin", r"max(1)", r"min(2.5)", r"max(\sqrt{2})", r"foo(1)", r"pi(1)", r"ans(1)", r"e(2)", r"lcm(4,6)",
    r"perm(5,2)", r"hypot(3,4)", r"trunc(2.5)", r"x_1^2", r"x_{1}_{2}", r"a_\alpha",
    # factorial
    r"0!", r"3!!", r"(3)!", r"\left(3\right)!", r"2.5!", r"-3!", r"1001!", r"170!", r"171!", r"20!/18!", r"+!",
    r"\frac{5!}{3!}", r"(-1)!", r"\infty!", r"(\infty-\infty)!", r"(\sqrt{4})!", r"!2",
    # percent
    r"50\%", r"50\%\cdot 2", r"10\%3", r"5\%", r"\%", r"10\%-3", r"-10\%3",
    # scientific notation and decimals
    r"1.5\times10^{-3}", r"1.5\cdot10^{3}", r"6.02\times10^{23}", r"1e5", r"1.5e-3", r"2.5e+3", r"1e", r"1e+",
    r"1E5", r"1.2.3", r"..5", r".5", r"5.", r"1,5", r"1{,}5", r"1\,000", r"1\ 000", r"0.1+0.2", r"0.1+0.2-0.3",
    r"1e400", r"1e-400", r"1e308\cdot10", r"123456789012345678901234567890", r"0.000001", r"1.5e3e2",
    r"3.14159265358979323846", r"1e5e", r"2e10x",
    # constants
    r"\pi", r"\tau", r"\exponentialE", r"\pi^2", r"\frac{\pi}{2}", r"\infty^0", r"1^\infty", r"\infty\cdot0",
    # spaces and formatting commands
    r"1 + 2", r" 1+2 ", r"1\,+\,2", r"1\;+\;2", r"1\quad+2", r"1\qquad+2", r"1\!+2", r"1\:+2",
    r"\displaystyle\frac{1}{2}", r"\textstyle 2", r"\sum_{i=1}^{3}i", r"\alpha", r"\theta", r"\placeholder{}",
    r"\placeholder", "\\\\", "\\", "", " ", "\\ ", "1\n+2", "1\t+\u00a02", "x²", "²", "½", "١٢", "π", "3×4", "−1",
    r"\frac{1}{2}\placeholder{}", r"\limits", r"\nolimits 2", r"\mathrm{x}_{1}", r"{}^2",
    # misc errors
    r"}", r"{", r"1}", r"&", r"#", r"_2", r"x_", r"\sin", r"\sin^", r"\sin_", r"\log_", r"x_{}",
    r"2^{\placeholder{}}", r"30^{\circ}", r"\deg 30", r"\operatorname{x y}", r"\operatorname x", r"\text{a'b}",
    r"\text{a\"b}", r"\text{\n}", r"\mathrm{é}", "\\operatorname{a\u00e9}", r"\$", r"\#", r"\{", r"a\_b",
]

# -- plain expressions (expected answers, older calculator input) ----------------------------
EXPRS = [
    "3/8", "sqrt(2)/2", "2e-3", "1.5 × 10^3", "6.02e23", "pi/4", "-1/3", "2^-2", "0.1+0.2", "1/3", "(1+sqrt(5))/2",
    "e^2", "ln(2)", "log(8, 2)", "log10(1000)", "100%7", "7//2", "10**-2", "3 ÷ 4", "−5", " 42 ", "1,000",
    "\\frac{3}{8}", "", "   ", "1/3 + 1/6", "gcd(8/2, 6)", "abs(-3)", "round(2.5)", "round(3.5)", "round(-2.5)",
    "round(2.675, 2)", "round(1234, -2)", "round(1250, -2)", "round(5/2)", "round(7/2, 0)", "round(7/3, 3)",
    "round(1e300, 2)", "round(sqrt(2), 400)", "round(sqrt(2), -400)", "round(123.456, -1)", "round(10^20+0.5)",
    # (round(2.5, 10^30) and round(5, -10^30) never finish in Python: it computes 10 ** 10^30.)
    "round(5, 10^30)", "round(1/3, 10)", "round(1/3, 30)", "round(5, -3)", "round(-5, -1)", "round(15, -1)",
    "2 + 3 ^ 2", "-2**2", "7 // 2 + 7 % 2", "sqrt(16) + log(8, 2) + ln(e)", "factorial(5) / comb(5, 2)",
    "sin(pi / 6)", "sin(pi)", "1/0", "sqrt(-1)", "(-8) ^ (1/3)", "9 ^ 9 ^ 9", "factorial(100000)",
    "__import__('os')", "x", "sin", "2 +", "(1).real", "[1, 2]", "True + 1", "abs(1, 2)", "6/3", "2^-2",
    "sqrt(2) * sin(pi/4) + 3^10 % 7", "log10(100) + 2**10 // 3", "sqrt(16)", "-7 // 2", "-7 % 3", "7 % -3",
    "-7.5 // 2", "7.5 % -2", "-sqrt(2) // 1", "sqrt(2) % -1", "inf % 2", "inf // 1", "2 % inf", "-2 % inf",
    "1 // inf", "-1 // inf", "inf - inf", "inf * 0", "0 * inf", "inf / inf", "1 / inf", "(inf-inf) ** 0",
    "(-inf) ** 0.5", "(-inf) ** 3", "(-inf) ** -3", "inf ** -1", "0.5 ** inf", "2 ** inf", "(-1) ** inf",
    "2 ** -inf", "(-2) ** 3.0", "(-2) ** 0.5", "0 ** 0", "0.0 ** 0", "0 ** -1", "0.0 ** -1", "0.0 ** -0.5",
    "sqrt(0) ** -2", "(-0.0) ** -1", "10.0 ** 400", "10 ** 400", "10 ** 4000", "10 ** 3000", "(10 ** 3000) ** 2",
    "10 ** 3000 * 10 ** 3000", "2 ** 13999", "2 ** 14000", "2 ** 14001", "(1/2) ** 7000", "(1/2) ** 7001",
    "3 ** 0.5", "4 ** (1/2)", "8 ** (1/3)", "27 ** (2/3)", "(1/4) ** (1/2)", "(-1) ** (10**100)",
    "(-1) ** (10**100 + 1)", "1 ** (10 ** 100)", "0 ** (10 ** 100)", "0 ** -(10 ** 100)", "2 ** 0.5 ** 2",
    "1e308 * 10", "1e308 * 10.5", "1e400", "-1e400", "1e-400", "1e-400 * 1e400", "float(1)", "1if 1 else 2",
    "2pi", "1_000", "1_000.5", "0x1F", "0X1f", "0x_1f", "0o17", "0b101", "0b2", "0o8", "0x", "01", "00", "0_0",
    "1__0", "1_", "1e", "1e+", "1e5", "1E5", "1.e5", ".5", "5.", "1.5j", "1j", "True", "None", "...", '"a"',
    "1/0 + 'a'", "[1]", "f(x=1)", "sin(1,2)", "atan2(1)", "ans", "ee", "eee", "pi(1)", "ans(2)", "foo(1/0)",
    "foo(1)", "sin(inf)", "tan(1e300)", "sin(1e300)", "cos(1e22)", "exp(709)", "exp(710)", "exp(-inf)",
    "exp(inf)", "log(0)", "log(-1)", "log(inf)", "log(-inf)", "log(10 ** 400)", "log(10 ** 400, 10)",
    "log10(10 ** 400)", "log2(2 ** 1100)", "log2(10 ** 400)", "log(2 ** 1100 + 1/2)", "log(1/10 ** 400)",
    "log(8, 1)", "log(8, 0)", "log(8, 2, 3)", "log()", "log2(0.1)", "log2(1024)", "log2(2 ** -1074 * 1.0)",
    "log10(0.001)", "hypot(1e308, 1e308)", "hypot(3e307, 4e307)", "hypot(inf, inf - inf)", "hypot(inf - inf, 1)",
    "hypot(-3)", "hypot(1, 2, 3, 4)", "hypot(10 ** 400)", "comb(-1, 2)", "comb(5, -1)", "comb(-1, -1)",
    "comb(-1, 2.5)", "comb(5, 7)", "comb(10 ** 30, 2)", "comb(1000, 500)", "comb(10 ** 6, 5 * 10 ** 5)",
    "perm(-1)", "perm(3, -1)", "perm(5)", "perm(5, 0)", "perm(2.5)", "perm(sqrt(4))", "perm()", "perm(5, 2, 1)",
    "perm(10 ** 6, 3)", "min(3)", "min(2.5)", "max(sqrt(2))", "min()", "max()", "min(1, 1.0)", "max(1.0, 1)",
    "min(inf - inf, 1)", "min(1, inf - inf)", "max(1/3, 0.3333333333333333)", "max(0.3333333333333333, 1/3)",
    "min(10 ** 400, inf)", "max(-inf, -10 ** 400)", "gcd(2.5, 1)", "gcd(sqrt(4), 2)", "gcd(-4, 6)", "gcd(0, 0)",
    "gcd()", "gcd(12)", "gcd(12, 18, 8)", "lcm()", "lcm(4, 6)", "lcm(0, 5)", "lcm(-4, 6)", "lcm(4, 2.5)",
    "round(2.5, 1.5)", "round(2.5, -1.5)", "round(2.5, sqrt(4))", "round(2.5, -sqrt(4))", "round(250.5, -sqrt(4))",
    "round(sqrt(2), 2.5)", "round(sqrt(2), 2)", "round(inf)", "round(inf - inf)", "round(inf, 2)",
    "round(1.7e308 * 10, -308)", "round(1.7e308, -308)", "round(sqrt(1.7e308)**2, -308)", "round()",
    "round(2.5, 1, 1)", "round(-0.5)", "round(0.5)", "round(1.5)", "round(-1.5)", "round(sqrt(6.25))",
    "floor(inf - inf)", "floor(inf)", "floor(-inf)", "floor(-2.5)", "floor(7/2)", "floor(-7/2)", "ceil(-7/2)",
    "ceil(sqrt(2))", "trunc(-7/2)", "trunc(-sqrt(2))", "trunc(inf - inf)", "floor(1e300)", "floor(2, 3)",
    "factorial(inf)", "factorial(inf - inf)", "factorial(2.5)", "factorial(5.0)", "factorial(sqrt(25))",
    "factorial(-1)", "factorial(1000)", "factorial(1001)", "factorial()", "factorial(170) * 1.0",
    "factorial(171) * 1.0", "atanh(1)", "atanh(-1)", "atanh(0.5)", "atanh(1e-20)", "asinh(1e-20)", "asinh(-2)",
    "asinh(1e300)", "acosh(0.5)", "acosh(1)", "acosh(1e300)", "acosh(1.5)", "sinh(1000)", "cosh(1000)",
    "tanh(1000)", "sinh(-inf)", "asin(2)", "acos(-1)", "atan(inf)", "atan2(0, -1)", "atan2(-0.0, -1)",
    "atan2(inf, inf)", "deg(1e308)", "deg(pi)", "rad(180)", "deg(10 ** 400)", "sqrt(10 ** 400)",
    "sqrt(1e308 * 10)", "cbrt(-27)", "cbrt(10 ** 400)", "sqrt()", "abs()", "abs(-2.5)", "abs(-inf)",
    "abs(-7/2)", "sqrt(2)^10000", "sqrt(2) ** 2000", "sqrt(2) ** 2047", "sqrt(2) ** 2048", "1.5e308 * 10",
    "(1e308 * 10) * 1.0", "10 ** 309 * 1.0", "10 ** 309 + 0.5", "10 ** 308 / 0.1", "1 / 10 ** 400 * 1.0",
    "1 / 10 ** 400", "x = 1", "1 # c", "# c", "(1\n+2)", "1\n+2", "1\n", "1\\\n+2", "1 \\", "'''a'''",
    "await 1", "lambda: 1", "lambda x, y=2: x", "1 if 2 else 3", "not 1", "1 and 2", "1 or 2", "a.b", "x[1]",
    "x[1:2]", "x[::2, 1]", "{1}", "{}", "{1: 2}", "{**a}", "{*a}", "()", "(1,)", "1,2", "1,", "*a", "*a, 1",
    "f(*a)", "f(**a)", "f(a, *b)", "f(1/0, *b)", "f(x=1, 2)", "f(**a, *b)", "f(x for x in y)",
    "f(x for x in y, 1)", "sin(x for x in y)", "[x for x in y]", "{x: 1 for x in y}", "(x for x in y if z)",
    "1 < 2", "1 < 2 < 3", "1 is not 2", "1 not in 2", "1 in 2", "yield", "(yield)", "(yield 1)",
    "(yield from x)", "x := 1", "(x := 1)", "f(x := 1)", "1/0 + (yield)", "1/0+[1+]", "1/0 + (1 < 2)",
    "(1 < 2) + 1/0", "1/0 @ 2", "2 @ 1/0", "1 @ 2", "~1", "-~1", "1 | 2", "1 & 2", "1 << 2", "1 >> 2",
    "b'a'", "b'é'", "f'a{1}'", "u'a'", "rb'a'", "'a' 'b'", "'a' b'b'", "'a", "'a\nb'", "'a\\'b'",
    "1andx", "1 and x", "1or 2", "1else", "1is 2", "1in x", "1not in x", "1for", "0x1for", "2x", "1abc",
    "1e5j", "1_2.3_4e1_0", "α", "x1", "_", "__debug__", "ｘ", "１", "ℯ", "π", "x²", "a²", "ﬁ",
    "1\x00", "1\u00a0+2", "\u00a01+2\u00a0", "\u20021", "1\x0b+2", "1\f+2", "1\t+2", "2 ** -1", "7 // 0",
    "7.5 % 0", "sqrt(2) % 0", "sqrt(2) // 0", "0 % 0", "1 / 0.0", "1.0 / 0", "0.0 / 0.0", "1 // 0.0",
    "1 % 0.0", "-(-1)", "+-+1", "--1", "- 1", "(((1)))", "(" * 200 + "1" + ")" * 200, "(" * 201 + "1" + ")" * 201,
    "-" * 300 + "1", "1" + "+1" * 300, "f(" * 50 + "1" + ")" * 50, "1)", "(1", "[1)", "1]", "1 2", "1 (2)",
    "2(3)", "(2)(3)", "sin(1)(2)", "(sin)(pi/2)", "((sin))(pi/2)", "sin (pi/2)", "sin\t(pi/2)", "sin.x",
    "$", "?", "`1`", "!1", "1!", "1 != 2", "1 <> 2", "1 -> 2", "1; 2", "1 = 2", "1 == 2", "1 += 2",
    "1 ^ 2", "1 ^^ 2", "1 ^* 2", "2 **", "** 2", "e ** 2", "e^-1", "pi^e", "tau/2 - pi", "inf - 1",
    "-inf", "1/inf", "0.1 + 0.2 - 0.3", "10 ** 20 + 1 - 10 ** 20", "1e20 + 1 - 1e20", "2 ** 0.5 * 2 ** 0.5",
    "1/3 * 3", "(1/3) ** -2", "(-2/3) ** -3", "0.5 ** -1", "(2/3) ** 0.5", "(-8) ** (1/3)", "(-8.0) ** 3",
    "(-1/8) ** (1/3)", "(-0.5) ** 2.5", "1 ** inf", "1.0 ** (inf - inf)", "(inf - inf) ** 1",
    "hypot(1.7e308, 1.7e308)", "hypot(5e-324, 5e-324)", "hypot(3, 4, 12)", "hypot(pi, 8 * pi)", "cbrt(5e-324)",
    "cbrt(-1e-310)", "cbrt(44.22)", "cbrt(sinh(67.65))", "cbrt(-inf)", "log2(80)", "log2(1.0000001)",
    "log2(0.7)", "log2(5e-324)", "log2(3 * 2 ** 1000)", "(-2) ** 1e10", "(-2) ** 1e10.5", "(-2) ** 10000.5",
    "(-0.5) ** 10000.5", "(-589) ^ 1e3.5", "(-1.5) ** 1750.5", "(-1.5) ** 1751.5",
]


# -- fuzzing ----------------------------------------------------------------------------------
LATEX_TOKENS = [
    *"0123456789", "0", "1", "2", "3", ".", "x", "e", "e", "a", "+", "-", "-", "\\cdot", "\\times", "\\div", "^",
    "^{", "_", "{", "}", "}", "(", ")", "\\left(", "\\right)", "\\frac{", "\\sqrt{", "\\sqrt[3]{", "\\sqrt[",
    "]", "[", "\\pi", "\\sin", "\\cos", "\\tan", "\\ln", "\\log", "\\log_{", "|", "\\left|", "\\right|", "!",
    "\\%", "\\infty", "\\exponentialE", "\\operatorname{", "comb", ",", "\\lfloor", "\\rfloor", " ", "\\,", "E",
    "=", "\\placeholder{}", "\\mathrm{", "\\tau", "\\sinh", "\\arcsin", "\\lceil", "\\rceil", "\\lbrack",
    "\\rbrack", "\\vert", "\\right.", "\\left.", "\\bmod", "\\gcd", "\\max", "\\min", "\\exp", "\\lg", "\\deg",
    "\\text{", "sin", "pi", "sqrt", "log", "10", "2", "^{-1}", "^2", "\\right", "\\left", "\\lvert", "\\rvert",
]
PLAIN_TOKENS = [
    *"0123456789", "1", "2", "10", "0.5", "1.5", "1e3", "2e-2", ".5", "x", "e", "pi", "tau", "inf", "ans", "+",
    "-", "-", "*", "/", "//", "%", "**", "^", "(", ")", "(", ")", ",", " ", "sqrt(", "sin(", "cos(", "log(",
    "ln(", "exp(", "abs(", "floor(", "ceil(", "round(", "factorial(", "gcd(", "lcm(", "comb(", "perm(", "min(",
    "max(", "hypot(", "atan2(", "asin(", "acosh(", "atanh(", "trunc(", "deg(", "×", "÷", "−", "0x1f", "1_0",
    "True", "'s'", "<", "==", "[", "]", "j", "1j", "lambda", ":", "if", "else", "not", ".", "e5",
]


def fuzz_latex_tokens(rng: random.Random) -> str:
    return "".join(rng.choice(LATEX_TOKENS) for _ in range(rng.randint(1, 10)))


def fuzz_plain(rng: random.Random) -> str:
    while True:
        s = "".join(rng.choice(PLAIN_TOKENS) for _ in range(rng.randint(1, 10)))
        # Python can take forever on these (round(0.5, 10**10) computes 10 ** 10**10)
        if not (any(f in s for f in ("round(", "perm(", "comb(")) and ("**" in s or "^" in s)):
            return s


def gen_latex(rng: random.Random, depth: int = 0) -> str:
    """A well-formed expression as the math field writes it."""
    if depth > 3 or rng.random() < 0.3:
        return rng.choice([
            str(rng.randint(0, 20)), str(rng.randint(0, 999)), f"{rng.randint(0, 99)}.{rng.randint(0, 99)}",
            "\\pi", "e", "\\tau", "\\exponentialE", f"{rng.randint(1, 9)}\\pi", f"{rng.randint(1, 9)}.{rng.randint(0, 9)}e-{rng.randint(1, 5)}",
            f"{rng.randint(1, 9)}\\times10^{{{rng.randint(-5, 5)}}}", f"{rng.randint(0, 12)}!", "\\infty",
        ])
    a = gen_latex(rng, depth + 1)
    b = gen_latex(rng, depth + 1)
    f = rng.choice(["\\sin", "\\cos", "\\tan", "\\ln", "\\log", "\\exp", "\\sqrt", "\\arctan", "\\sinh", "\\lg"])
    return rng.choice([
        f"{a}+{b}", f"{a}-{b}", f"{a}\\cdot{b}", f"{a}\\times{b}", f"{a}\\div{b}", f"\\frac{{{a}}}{{{b}}}",
        f"\\sqrt{{{a}}}", f"\\sqrt[3]{{{a}}}", f"\\sqrt[{rng.randint(2, 5)}]{{{a}}}", f"{a}^{{{rng.randint(-3, 4)}}}",
        f"\\left({a}\\right)^{{{b}}}", f"\\left({a}\\right)", f"{rng.randint(2, 9)}\\left({a}\\right)",
        f"{f}\\left({a}\\right)", f"{f} {a}", f"{f}^{{-1}}\\left({a}\\right)", f"{f}^2\\left({a}\\right)",
        f"\\left|{a}\\right|", f"\\left\\lfloor{a}\\right\\rfloor", f"\\left\\lceil{a}\\right\\rceil", f"-{a}",
        f"{a}\\%", f"\\log_{{{rng.randint(2, 10)}}}\\left({a}\\right)", f"{a}\\bmod{b}",
        f"\\operatorname{{{rng.choice(['round', 'floor', 'ceil', 'abs', 'trunc', 'cbrt', 'log2', 'log10'])}}}\\left({a}\\right)",
        f"\\max\\left({a},{b}\\right)", f"\\min\\left({a},{b}\\right)", f"\\operatorname{{hypot}}\\left({a},{b}\\right)",
        f"\\operatorname{{round}}\\left({a},{rng.randint(-2, 3)}\\right)", f"\\frac{{{a}}}{{{b}}}{rng.choice(['x', '\\pi', ''])}",
    ])


def gen_plain(rng: random.Random, depth: int = 0) -> str:
    if depth > 3 or rng.random() < 0.3:
        return rng.choice([
            str(rng.randint(0, 20)), str(rng.randint(0, 999)), f"{rng.randint(0, 99)}.{rng.randint(0, 99)}",
            "pi", "e", "tau", f"{rng.randint(1, 9)}e{rng.randint(-5, 5)}", f"{rng.randint(1, 9)}.{rng.randint(0, 9)}e-{rng.randint(1, 5)}",
        ])
    a = gen_plain(rng, depth + 1)
    b = gen_plain(rng, depth + 1)
    f = rng.choice(["sin", "cos", "tan", "ln", "log", "exp", "sqrt", "atan", "sinh", "log10", "log2", "abs", "floor",
                    "ceil", "round", "trunc", "cbrt", "asinh", "deg", "rad"])
    return rng.choice([
        f"{a} + {b}", f"{a} - {b}", f"{a} * {b}", f"{a} / {b}", f"{a} // {b}", f"{a} % {b}", f"({a}) ** {rng.randint(-3, 4)}",
        f"({a}) ^ ({b})", f"{f}({a})", f"-{a}", f"({a})", f"log({a}, {b})", f"max({a}, {b})", f"min({a}, {b})",
        f"hypot({a}, {b})", f"atan2({a}, {b})", f"round({a}, {rng.randint(-2, 3)})", f"factorial({rng.randint(0, 25)})",
        f"comb({rng.randint(0, 30)}, {rng.randint(0, 30)})", f"gcd({rng.randint(0, 99)}, {rng.randint(0, 99)})",
        f"{a} × {b}", f"{a} ÷ {b}", f"{a} − {b}",
    ])



# -- typed answers (Margin's own cases, then answers as people type them) ----------------------
ANSWERS = [
    "0.3", ".3", "3/10", "30%", "1 - (5/6)^4", "$1,250", "2*sqrt(9)", "−0.5", "exp(-0.5)", "ln(2)", "log(1000)", "log2(8)",
    "sin(pi/6)", "atan(1)*4", "2*pi", "e^2", "abs(-3)/4", "comb(5, 2)/2^5", "comb(120,119)", "comb(3, 5)", "factorial(5)",
    "perm(5,2)", "perm(2, 5)", "1e3", "-2^2", "2^-1", "2^3^2", "1,250,000/4", "", "abc", "1/0", "x+1", "ln(0)", "sqrt(-1)",
    "comb(2.5, 1)", "factorial(500)", "exp(1, 2)", "pi()", "sin", "2pi", "asin(2)", "toString(2)", "constructor", "9**9**9",
    "__import__('os')", "1;2", "os.system(1)", "exp(x=1)", "1,000", "1,000,000", "12,5", "1,2,3", "gcd(12,18)", "max(1,2)",
    "max(1,000, 2)", "€5", "£3.50", "¥100", "$ 12", "50 %", "50%%", "%", "1/3", "2/3", "-1/3", "  7  ", "0.1+0.2",
    "1e-9", "1e300", "1e400", "10^400", "-0", "+5", "--5", "3 × 4", "8 ÷ 2", "2–1", "1.5 x 10^3", "x", "e", "pi", "tau",
    "inf", "-inf", "ans", "integral(x, x, 0, 1)", "sum(n, n, 1, 3)", "solve(x=1, x)", "diff(x^2, x)", "prod(n, n, 1, 3)",
    "round(2.5)", "round(2.675, 2)", "7//2", "7 % 3", "7%3", "50%3", "log(8, 2)", "sqrt(2)/2", "(1+sqrt(5))/2", "1" * 201,
    "1" + "+1" * 99, "0x1F", "1_000", "2**0.5", "(-8)^(1/3)", "-8^(1/3)", "cbrt(-8)", "x = 2", "f(x) = 1", "2 = 2",
]


def enc(v):
    if isinstance(v, float):
        if math.isnan(v):
            return "nan"
        if math.isinf(v):
            return "inf" if v > 0 else "-inf"
    return v


def number(v) -> dict:
    out = {"value": store_value(v), "text": format_value(v)}
    if isinstance(v, float):
        out["float"] = True
    return out


def result(value) -> dict:
    if isinstance(value, Function):
        return {"function": value.signature}
    if isinstance(value, Formula):
        return {"formula": value.text}
    if isinstance(value, Roots):
        return {"roots": [store_value(v) for v in value.values], "more": value.more}
    return number(value)


def computed(expr: str, degrees: bool = False) -> dict:
    try:
        return result(Calculator(degrees=degrees).compute(expr))
    except CalcError as e:
        return {"error": str(e)}
    except (RecursionError, ValueError, MemoryError) as e:
        return {"crash": type(e).__name__}


def latex_case(latex: str) -> dict:
    case: dict = {"latex": latex}
    for mode, functions in (("quiz", None), ("calc", set())):
        try:
            case[mode] = latex_to_expr(latex, functions)
        except LatexError as e:
            case[mode] = {"error": str(e)}
    if isinstance(case["quiz"], str):
        case["value"] = computed(case["quiz"])
    return case


def answer_case(text: str) -> dict:
    try:
        return {"text": text, "value": enc(parse_number(text))}
    except NumberParseError as e:
        return {"text": text, "error": str(e)}


# -- calculator sessions ---------------------------------------------------------------------
SESSIONS: list[tuple[bool, list[str]]] = [
    (False, ["x = 2.5", "2*x", "ans + 1", "ans/3", "y = x^2", "xy", "x*y", "sinx", "sin x", "xe", "pi*x", "z", "2*z", "x = 3", "xy",
             "a_1 = 4", "a_1^2", "rate = 0.05", "1000*(1+rate)^10", "ans", "pi = 3", "sin = 2", "ans = 5", "q = sin", "q = (1, 2)",
             "q = solve(t^2 = 4, t)", "x^2 - 2*x"]),
    (False, ["f(x) = x^3 + 2*x", "f(2)", "f'(2)", "f''(2)", "f'''(2)", "f''''(2)", "f'(x)", "f''(x)", "x = 1.5", "f'(x)", "f(x)",
             "diff(f, x)", "diff(f, x)(3)", "diff(f, x, 2)(3)", "diff(f, x, x)(3)", "diff(f, y)", "diff(f)", "diff(f, 2)",
             "diff(x^2*sin(x), x)", "diff(x^3, x, 2)", "diff(x*y, x, y)", "f(1, 2)", "f()", "f", "f(f(1))", "f'(f(1))",
             "g(x, y) = x^2*y + y^3", "g(1, 2)", "diff(g, x)", "diff(g, x)(1, 2)", "diff(g, y)(1, 2)", "diff(g, x, y)(1, 2)",
             "diff(g, y, 2)(1, 2)", "g'(1, 2)", "diff(g, x)(1)", "h(t) = sqrt(t)*ln(t)", "h'(4)", "h''(4)", "h'(-1)", "h'(0)",
             "k(t) = t^2 + c", "k(2)", "k'(2)", "k'(t)", "c = 3", "k(2)", "k'(t)", "t = 2", "k'(t)"]),
    (False, ["f(u) = sin(u)", "f'(1)", "f''(1)", "g(u) = cos(u)^2 + sin(u)^2", "g'(1)", "h(u) = tan(u)", "h'(0.5)",
             "a(u) = asin(u)", "a'(0.5)", "b(u) = acos(u)", "b'(0.5)", "c(u) = atan(u)", "c'(2)", "d(u) = sinh(u)", "d'(1)",
             "m(u) = cosh(u)", "m'(1)", "n(u) = tanh(u)", "n'(1)", "p(u) = asinh(u)", "p'(1)", "q(u) = acosh(u)", "q'(2)",
             "r(u) = atanh(u)", "r'(0.5)", "s(u) = exp(2*u)", "s'(1)", "v(u) = ln(u^2 + 1)", "v'(1)", "w(u) = log(u)", "w'(10)",
             "l2(u) = log2(u)", "l2'(8)", "l10(u) = log10(u)", "l10'(10)", "lb(u) = log(u, 3)", "lb'(9)", "cb(u) = cbrt(u)",
             "cb'(8)", "cb'(-8)", "hy(u) = hypot(u, 3)", "hy'(4)", "dg(u) = deg(u)", "dg'(1)", "rd(u) = rad(u)", "rd'(1)",
             "at(u) = atan2(u, 2)", "at'(1)", "pw(u) = u^u", "pw'(2)", "ex(u) = 2^u", "ex'(3)", "ab(u) = abs(u)", "ab'(-2)",
             "ab'(3)", "sg(u) = sign(u)", "sg'(1)", "fl(u) = floor(u)", "fl'(1.5)", "ce(u) = ceil(u)", "ce'(1.5)",
             "fa(u) = factorial(u)", "fa'(3)", "mx(u) = max(u, 2)", "mx'(3)", "mn(u) = min(u, 2)", "mn'(1)",
             "rn(u) = round(u)", "rn'(1)", "md(u) = u % 2", "md'(1)", "fd(u) = u // 2", "fd'(1)", "gc(u) = gcd(u, 4)",
             "gc'(2)", "qu(u) = u/(u + 1)", "qu'(1)", "qu''(1)", "ch(u) = sin(u^2)*exp(-u)", "ch'(1)", "ch''(1)", "ch'''(1)",
             "e2(u) = e^u", "e2'(1)", "pi2(u) = pi*u^2", "pi2'(2)", "inv(u) = 1/u", "inv'(2)", "inv'(0)", "sq(u) = sqrt(u)",
             "sq'(4)", "sq'(0)", "sq'(-1)", "nest(u) = sq(u^2 + 1)", "nest'(2)", "self(u) = self(u) + 1", "self(1)",
             "self'(1)", "loop(u) = loop2(u)", "loop2(u) = loop(u)", "loop(1)", "sm(u) = sum(u*n, n, 1, 3)", "sm'(1)",
             "sm(2)", "pr(u) = prod(u + n, n, 1, 2)", "pr'(1)", "it(u) = integral(t*u, t, 0, 1)", "it(2)", "it'(2)",
             "so(u) = solve(t^2 = u, t, 1)", "so(4)", "so'(4)"]),
    (False, ["integral(x^2, x, 0, 1)", "integral(x^2, x, 1, 0)", "integral(x^3 - 2*x, x, -1, 2)", "integral((x+1)^5, x, 0, 1)",
             "integral(0.5*x, x, 0, 1)", "integral(x, x, 0, 0.5)", "integral(x, x, 0, sqrt(2))", "integral(sin(x), x, 0, pi)",
             "integral(exp(-x^2), x, -inf, inf)", "integral(exp(-x), x, 0, inf)", "integral(1/x^2, x, 1, inf)",
             "integral(1/x, x, 1, inf)", "integral(1/x, x, 0, 1)", "integral(1/sqrt(x), x, 0, 1)", "integral(ln(x), x, 0, 1)",
             "integral(sqrt(x), x, -1, 1)", "integral(1/(x-1), x, 0, 2)", "integral(x^2, y, 0, 1)", "integral(x^2, x, 0)",
             "integral(x^2, 2, 0, 1)", "integral(x^2, pi, 0, 1)", "integral(t*a, t, 0, 1)", "a = 2", "integral(t*a, t, 0, 1)",
             "integral(t^a, t, 0, 1)", "integral(1/(1+x^2), x, -inf, inf)", "integral(sin(x)/x, x, 1, 100)",
             "integral(x^201, x, 0, 1)", "integral(abs(x), x, -1, 1)", "integral(floor(x), x, 0, 3)",
             "integral(x, x, -inf, 0)", "integral(exp(x), x, -inf, 0)", "integral(1, x, 0, 10^400)"]),
    (False, ["sum(n, n, 1, 100)", "sum(1/n^2, n, 1, 100)", "sum(1/n^2, n, 1, 1000)", "sum(1/n, n, 1, 10)", "prod(n, n, 1, 20)",
             "prod(1 + 1/n, n, 1, 10)", "sum(n, n, 5, 1)", "prod(n, n, 5, 1)", "sum(n, n, 1, inf)", "sum(n, n, 1.5, 3)",
             "sum(n, n, 1, 2*10^6)", "sum(0.1, n, 1, 10)", "sum(sin(n), n, 1, 10)", "sum(n^2, n, -3, 3)", "prod(2, n, 1, 20000)",
             "sum(n, n, 1)", "sum(n, 2, 1, 3)", "sum(n*m, n, 1, 3)", "m = 2", "sum(n*m, n, 1, 3)", "sum(1/n, n, 0, 3)",
             "prod(n, n, -2, 2)", "sum(sum(n*k, k, 1, n), n, 1, 4)"]),
    (False, ["solve(x^2 = 2, x)", "solve(x^2 = 2, x, 1)", "solve(x^2 = 2, x, -1)", "solve(x^2 = 2, x, 0, 5)", "solve(x^2 = 4, x)",
             "solve(x^2 - 4, x)", "solve(x^3 - x = 0, x)", "solve(sin(x) = 0.5, x)", "solve(sin(x) = 0.5, x, 0, 3)",
             "solve(sin(x), x, 3)", "solve(x^2 = -1, x)", "solve(x^2 = -1, x, 0, 1)", "solve(x^2 = -1, x, 1)",
             "solve(exp(x) = 10, x)", "solve(1/x = 0, x)", "solve(x - 1/x = 0, x)", "solve((x-1)^2 = 0, x)",
             "solve(x^2 = 2, y)", "solve(x^2 = 2, 2)", "solve(x^2 = 2)", "solve(x < 2, x)", "solve(x = 1 = 2, x)",
             "solve(x^2 = 2, pi)", "solve(x^2 = 2, x, 1, 2, 3)", "solve(ln(x) = 1, x)", "solve(x^3 = 8, x, 1)",
             "solve(x/3 = 1/7, x)", "solve(1000*x = 1, x)", "solve(x^2 = 1e6, x)", "solve(cos(x) = x, x)", "2*solve(x^2=4, x, 1)",
             "solve(x^2 = 4, x) + 1", "r = solve(x^2 = 9, x, 1)", "r", "solve(tan(x) = 0, x, 1, 2)", "solve(abs(x) = 0, x)",
             "solve(x^2 = c, x)", "c = 9", "solve(x^2 = c, x)", "solve(x + 1 == 2, x)"]),
    (True, ["sin(30)", "cos(60)", "tan(45)", "asin(0.5)", "acos(0.5)", "atan(1)", "atan2(1, 1)", "sin(pi)", "sin(180)", "deg(pi)",
            "f(x) = sin(x)", "f(30)", "f'(30)", "f'(90)", "f''(30)", "diff(sin(x), x)", "x = 60", "diff(sin(x), x)", "diff(sin(x)*x, x)",
            "g(x) = asin(x)", "g(0.5)", "g'(0.5)", "h(x) = atan2(x, 1)", "h'(1)", "integral(sin(x), x, 0, 180)",
            "solve(sin(x) = 0.5, x, 0, 90)", "sum(sin(n), n, 1, 3)", "sinx", "k(x) = sin(x) + cos(x)", "k'(x)", "y = 1", "k'(y)"]),
    (False, ["f(x) = x == 1", "f(x) = x < 1", "sin(x) = 2", "f(sin) = 2", "f(x, x) = 1", "f(f) = 1", "ans(x) = 1", "f'(x) = 1",
             "f(x) =", "f(x) = )", "f(x) = 2*x", "f = 3", "f(2)", "f(x) = 2*x", "f(1, 2)", "f'(1, 2)", "g(x, y) = x*y", "g'(1)",
             "g''(1, 2)", "diff(g, z)", "diff(g, x)(1)", "diff(f, x)(1)(2)", "diff(2, x)", "diff(x^2, 2)", "diff(x^2, x, 0)",
             "diff(x^2, x, 11)", "diff(x^2, x, 10)", "diff(x^2, x, x, x, x, x, x, x, x, x, x, x)", "diff(x^2, x, 1.5)",
             "diff(x^2, x, 2.0)", "diff(floor(x), x)", "diff(x % 2, x)", "diff(gcd(x, 4), x)", "diff(x, ans)", "diff(ans, x)",
             "1+1", "diff(ans*x, x)", "diff(1/x, x)", "x = 0", "diff(1/x, x)", "diff(x^x, x)", "diff(sqrt(x), x)",
             "diff(f(x), x)", "diff(f(x)^2, x)", "diff(g(x, 2), x)", "p(t) = q(t)", "p(1)", "q(t) = t", "p(1)", "p'(1)",
             "diff(sum(x^n, n, 1, 3), x)", "diff(prod(x+n, n, 1, 2), x)", "diff(integral(x*t, t, 0, 1), x)",
             "diff(sum(x^n, n, 1, 300), x)", "diff(max(x, 2), x)", "diff(abs(x), x)", "diff(sign(x), x)", "diff(factorial(x), x)",
             "diff(round(x), x)", "diff(x^2, x)(2)", "diff(sin, x)", "diff(sinx, x)", "diff(xy, x)", "y = 3", "diff(xy, x)"]),    # Greek letters as names (what the math field's \lambda, \sigma_1 … become)
    (False, ["λ = 0.5", "t = 2", "λ*t", "λt", "2*pi*λ", "g(t) = λ*e^(-λ*t)", "g(1)", "g'(1)", "g''(1)", "g'(t)", "diff(g, t)(1)",
             "λ = 2", "g(1)", "σ_1 = 3", "2*pi*σ_1", "f(θ) = sin(θ)*cos(θ)", "f'(0)", "f'(θ)", "θ = 1", "f'(θ)", "f''(θ)",
             "h(μ, σ) = exp(-(t-μ)^2/(2*σ^2))", "h(1, 2)", "diff(h, μ)(1, 2)", "diff(h, σ)(1, 2)", "diff(h, μ, σ)(1, 2)",
             "φ(x) = x^2", "φ(3)", "φ'(3)", "Δ = 4", "Δ*t", "Δt", "integral(θ^2, θ, 0, 1)", "integral(exp(-λ*u), u, 0, inf)",
             "sum(ν, ν, 1, 4)", "prod(κ, κ, 1, 5)", "solve(ω^2 = 2, ω, 1)", "solve(ω^2 = 2, ω)", "ε = 0.01", "ε", "ς = 2", "ς*ε",
             "Ω = 10", "Γ = 2", "Ω/Γ", "diff(α^2*β, α)", "α = 3", "diff(α^2*β, α)", "β = 2", "diff(α^2*β, α)", "sin = λ",
             "π = 3", "λ(x) = 1", "λ(2)", "λ", "ψ(ψ) = 1", "χ(x, x) = 1", "ρ_a = 1.5", "ρ_a^2"]),
    (True, ["θ = 30", "sin(θ)", "f(θ) = sin(θ)", "f'(θ)", "f'(90)", "solve(sin(φ) = 0.5, φ, 0, 90)"]),
]


def session_case(degrees: bool, steps: list[str]) -> dict:
    calc = Calculator(degrees=degrees)
    out = []
    for text in steps:
        try:
            name, value = calc.evaluate(text)
            step = {"input": text, "name": name, **result(value)}
            if isinstance(value, Function):
                step["derivative"] = calc.derivative_latex(value) is not None
        except CalcError as e:
            step = {"input": text, "error": str(e)}
        except (RecursionError, ValueError, MemoryError) as e:
            step = {"input": text, "crash": type(e).__name__}
        out.append(step)
    return {"degrees": degrees, "steps": out}


# -- how values are written ------------------------------------------------------------------
VALUES = [
    0, 1, -1, 7, 10**15 - 1, 10**15, -(10**15), 2**60, 10**100, -(10**400), 12345678901234567890, 5 * 10**15 + 5 * 10**4,
    Fraction(1, 3), Fraction(-2, 3), Fraction(22, 7), Fraction(1, 10**20), Fraction(10**400, 3), Fraction(-(10**400), 7),
    Fraction(1, 10**400), Fraction(123456789, 1000), Fraction(10**13 + 1, 10**13), Fraction(3, 8),
    0.0, -0.0, 0.1, 0.5, 1.5, -2.25, 1e15, 1e14 + 0.5, 123456789012.5, 1.23456789012345e14, 1e16, 1.5e300, -1.5e-300, 5e-324,
    math.pi, math.e, math.sqrt(2), 1 / 3, 2 / 3, 0.30000000000000004, 1e-5, 0.0001, 123456.7890123, 999999999999.5,
    9.999999999995e-5, 0.70710678118654757, 1.7976931348623157e308, math.inf, -math.inf, 0.333333333333, 0.142857142857,
    0.125, 0.3333333333333333, 1.4142135623730951, 0.6666666666666666, 0.1 + 0.2, 2.5e-7, 1e-12,
]


def value_case(v) -> dict:
    out = {"value": store_value(v), "text": format_value(v)}
    if isinstance(v, float):
        out["float"] = True
    f = fraction_of(v)
    out["fraction"] = None if f is None else f"{f.numerator}/{f.denominator}"
    if f is not None:
        out["fraction_latex"] = fraction_latex(f)
    out["latex"] = number_latex(out["text"])
    return out


def main() -> None:
    rng = random.Random(SEED)
    latex = list(LATEX)
    latex += [
        r"1{,}200", r"1\,200", r"1{,}200{,}000", r"1{,}20", r"1{,}2000", r"\$8", r"\$1{,}250", r"\pounds 3", r"€5", r"£2.50",
        r"f\left(x\right)=x^2+1", r"f\left(x,y\right)=xy", r"f(x)=2x", r"g_1\left(t\right)=t", r"f'\left(2\right)", r"f''(x)",
        r"f^{\prime}\left(2\right)", r"f^{\prime\prime}(2)", r"\frac{d}{dx}\left(x^2\right)", r"\frac{d}{dx}x^2+1",
        r"\frac{d^2}{dx^2}\sin x", r"\frac{df}{dx}\left(2\right)", r"\frac{df}{dx}", r"\frac{\partial g}{\partial x}",
        r"\frac{\partial^2g}{\partial x\partial y}\left(1,2\right)", r"\frac{\partial^{2}g}{\partial x^{2}}",
        r"\int_0^1x^2dx", r"\int_{0}^{1}x^2\,dx", r"\int_0^{\infty}e^{-x}\mathrm{d}x", r"\int_0^1 x", r"\int x dx",
        r"\int_{-1}^{1}\left|x\right|dx", r"\sum_{n=1}^{10}n^2", r"\sum_{n=1}^{10}\frac{1}{n}+1", r"\prod_{k=1}^{5}k",
        r"\sum_{n=1}^{}n", r"\sum n", r"\sum_{1}^{2}n", r"\operatorname{solve}\left(x^2=2,x\right)", r"\operatorname{sign}(-2)",
        r"af\left(x\right)", r"2f(3)", r"\frac{d}{dt}\left(t^3\right)", r"\frac{d}{dx}", r"\int_0^1", r"x^{\prime}",
        # Greek letters: one-letter names, never part of a longer one; \pi and \tau stay the constants
        r"\lambda=0.5", r"\lambda t", r"2\pi\sigma", r"\Delta t", r"\Delta t=0.1", r"\sigma_1", r"\sigma_{x}^2", r"x\lambda",
        r"\lambda e^{-\lambda t}", r"g\left(t\right)=\lambda e^{-\lambda t}", r"f(\lambda)=\lambda^2", r"\phi\left(x\right)=x^2",
        r"\phi'(2)", r"f\left(x,\theta\right)=x\theta", r"f(\theta x)=1", r"f(x\theta)=1", r"\frac{d}{d\theta}\sin\theta",
        r"\frac{d\phi}{dx}", r"\frac{\partial^2 g}{\partial\mu\partial\sigma}", r"\int_0^{\pi}\sin\theta\,d\theta",
        r"\int_0^1\theta^2d\theta", r"\sum_{\nu=1}^{3}\nu", "λ+μ", "ϑ", "µ", "ϕ", "ϖ", "2τ", "Α", r"\vartheta+\theta",
        r"\varepsilon\epsilon", r"\varsigma", r"\varphi\phi", r"\varrho", r"\mathrm{\lambda}", r"\operatorname{\Delta t}",
        r"\Alpha", r"\omicron", r"\varpi", r"x_{\lambda}", r"\Gamma\Omega", r"\Pi", r"\Sigma", r"\sin\theta",
        r"\sin^2\theta", r"2\theta^2", r"\lambda2", r"\mu_{1}-\mu_{2}", r"\frac{x-\mu}{\sigma}", r"\lambda!",
        r"\sqrt{\lambda}", r"\left|\Delta\right|", r"1{,}200\lambda", r"\alpha\beta\gamma\delta\zeta\eta\iota\kappa",
        r"\xi\rho\upsilon\chi\psi\omega\Theta\Lambda\Xi\Upsilon\Phi\Psi",
    ]
    latex += [gen_latex(rng) for _ in range(500 * SCALE)]
    latex += [fuzz_latex_tokens(rng) for _ in range(500 * SCALE)]
    exprs = list(EXPRS)
    exprs += [gen_plain(rng) for _ in range(500 * SCALE)]
    exprs += [fuzz_plain(rng) for _ in range(500 * SCALE)]
    answers = list(ANSWERS) + list(EXPRS)
    for s in LATEX:
        try:
            answers.append(latex_to_expr(s, set()))
        except LatexError:
            pass
    answers += [gen_plain(rng) for _ in range(300 * SCALE)]
    data = {
        "latex": [latex_case(s) for s in dict.fromkeys(latex)],
        "compute": [{"expr": s, **computed(s)} for s in dict.fromkeys(exprs)],
        "degrees": [{"expr": s, **computed(s, True)} for s in dict.fromkeys(exprs[: len(EXPRS)])],
        "answers": [answer_case(s) for s in dict.fromkeys(answers)],
        "sessions": [session_case(d, steps) for d, steps in SESSIONS],
        "values": [value_case(v) for v in VALUES],
    }
    OUT.write_text(json.dumps(data, ensure_ascii=False, indent=0) + "\n", encoding="utf-8")
    counts = ", ".join(f"{len(v)} {k}" for k, v in data.items())
    print(f"wrote {OUT.relative_to(ROOT) if OUT.is_relative_to(ROOT) else OUT}: {counts}")


if __name__ == "__main__":
    main()
