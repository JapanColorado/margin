// The names the calculator knows, shared by the engine, its symbolic side and the LaTeX reader.
import { CONSTANTS, FUNCTIONS, INVERSE_TRIG, TRIG } from "./pymath.ts";

/** U+02B9, a letter Python allows in names: f'(x) is read as fʹ(x). */
export const PRIME = "ʹ";
/** Forms whose arguments aren't all values: diff, integral, sum, prod, solve. */
export const SPECIAL = new Set(["diff", "integral", "sum", "prod", "solve"]);
export const CALLABLE = new Set([...Object.keys(FUNCTIONS), ...Object.keys(TRIG), ...Object.keys(INVERSE_TRIG)]);
export const RESERVED = new Set([...Object.keys(CONSTANTS), ...CALLABLE, ...SPECIAL, "ans"]);
/** Function names, longest first (sinhx is sinh(x), not sin(hx)). */
export const BY_LENGTH = [...CALLABLE].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));

export const stripPrimes = (name: string): string => name.replace(/ʹ+$/u, "");
export const label = (name: string): string => name.replaceAll(PRIME, "'");
