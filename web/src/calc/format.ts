// How the calculator writes numbers, exactly as engine.py does: format_value (12 significant digits,
// whole numbers in full below 10^15), store_value / parse_value (history), and the formatting
// Python's `format` would do for them (correctly rounded, halves to even).
import { Q, type Num, babs, exactQ, floatRepr, isQ, parseDecimal, ratToFloat } from "./num.ts";

/** |q| rounded half-even to `p` significant digits: [digits (a BigInt of p digits), decimal exponent of the first]. */
function roundSig(q: Q, p: number): [bigint, number] {
  const n = babs(q.n);
  const d = q.d;
  // First digit's exponent: 10^e <= n/d < 10^(e+1)
  let e = n.toString().length - d.toString().length;
  const ge = (k: number) => (k >= 0 ? n >= d * 10n ** BigInt(k) : n * 10n ** BigInt(-k) >= d);
  if (!ge(e)) e -= 1;
  else if (ge(e + 1)) e += 1;
  const shift = p - 1 - e;
  let num = n;
  let den = d;
  if (shift >= 0) num *= 10n ** BigInt(shift);
  else den *= 10n ** BigInt(-shift);
  let digits = num / den;
  const rest = num - digits * den;
  if (2n * rest > den || (2n * rest === den && digits % 2n === 1n)) digits += 1n;
  if (digits === 10n ** BigInt(p)) {
    digits /= 10n;
    e += 1;
  }
  return [digits, e];
}

/** Python's format(v, ".{p}g") for a finite float. */
export function formatG(v: number, p: number): string {
  if (Number.isNaN(v)) return "nan";
  if (!Number.isFinite(v)) return v > 0 ? "inf" : "-inf";
  const sign = v < 0 || Object.is(v, -0) ? "-" : "";
  if (v === 0) return `${sign}0`;
  const [digits, e] = roundSig(exactQ(Math.abs(v)), p);
  const s = digits.toString();
  if (e >= -4 && e < p) {
    let out: string;
    if (e >= 0) out = s.slice(0, e + 1) + "." + s.slice(e + 1);
    else out = "0." + "0".repeat(-e - 1) + s;
    out = out.replace(/0+$/, "").replace(/\.$/, "");
    return sign + out;
  }
  let mant = s[0] + "." + s.slice(1);
  mant = mant.replace(/0+$/, "").replace(/\.$/, "");
  return `${sign}${mant}e${e < 0 ? "-" : "+"}${String(Math.abs(e)).padStart(2, "0")}`;
}

/** Python's format(Decimal(x), ".{p}e"), Decimal's exponent unpadded. */
function decimalE(digits: bigint, e: number, negative: boolean, p: number): string {
  const s = digits.toString();
  const mant = p > 0 ? s[0] + "." + s.slice(1) : s;
  return `${negative ? "-" : ""}${mant}e${e < 0 ? "-" : "+"}${Math.abs(e)}`;
}

/** Rounds a decimal digit string half-even to `p` digits: [digits, carry into the exponent]. */
function roundDigits(s: string, p: number): [bigint, number] {
  if (s.length <= p) return [BigInt(s.padEnd(p, "0")), 0];
  let head = BigInt(s.slice(0, p));
  const rest = s.slice(p);
  const half = rest[0] > "5" || (rest[0] === "5" && (/[1-9]/.test(rest.slice(1)) || head % 2n === 1n));
  if (half) head += 1n;
  if (head === 10n ** BigInt(p)) return [head / 10n, 1];
  return [head, 0];
}

/** format_value in engine.py */
export function formatValue(value: Num): string {
  if (isQ(value)) {
    if (value.isInt) {
      const n = value.n;
      if (babs(n) < 10n ** 15n) return n.toString();
      const [digits, carry] = roundDigits(babs(n).toString(), 11);
      return decimalE(digits, babs(n).toString().length - 1 + carry, n < 0n, 10);
    }
    let f: number;
    try {
      f = ratToFloat(value.n, value.d);
    } catch {
      // Decimal(n) / Decimal(d) at Decimal's 28 digits, then shown to 11.
      const [d28, e] = roundSig(value, 28);
      const [digits, carry] = roundDigits(d28.toString(), 11);
      return decimalE(digits, e + carry, value.n < 0n, 10);
    }
    value = f;
  }
  if (!Number.isFinite(value) && !Number.isNaN(value)) return value > 0 ? "∞" : "-∞";
  if (Number.isInteger(value) && Math.abs(value) < 1e15) return exactQ(value).n.toString();
  return formatG(value, 12);
}

/** store_value: how a result is kept in the history, to be read back exactly. */
export function storeValue(value: Num): string {
  if (isQ(value)) return value.isInt ? value.n.toString() : `${value.n}/${value.d}`;
  return floatRepr(value);
}

/** parse_value, the inverse of storeValue. */
export function parseValue(text: string): Num {
  if (text.includes("/")) {
    const [n, d] = text.split("/");
    return Q.of(BigInt(n.trim()), BigInt(d.trim()));
  }
  if (/^[+-]?\d+$/.test(text.trim())) return Q.of(BigInt(text.trim()));
  const t = text.trim().toLowerCase();
  if (t === "inf" || t === "+inf") return Infinity;
  if (t === "-inf") return -Infinity;
  if (t === "nan") return NaN;
  return Number(text);
}

export { parseDecimal };
