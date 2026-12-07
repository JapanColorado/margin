// MathLive, set up once for the calculator and for typed answers (Study Reader's mathfield.js).
// Only lazy chunks import this file: MathLive is large, and pages without a math field never
// load it. Its fonts are KaTeX's, which the app's stylesheet already brings (bundled, so they
// work offline): MathLive is told not to fetch its own, and to make no sounds.
import { MathfieldElement, type InlineShortcutDefinitions } from "mathlive";

MathfieldElement.fontsDirectory = null;
MathfieldElement.soundsDirectory = null;
MathfieldElement.plonkSound = null;
MathfieldElement.keypressSound = null;
// MathLive would take the focus back into the last field it lost whenever the window regains
// it, even one the app left on purpose (the answer box steps out so that 1, 2 or 3 pick how
// sure you are, not type digits), and on a phone its keyboard would come back up with it.
MathfieldElement.restoreFocusWhenDocumentFocused = false;

export { MathfieldElement };

const op = (name: string) => `\\operatorname{${name}}`;

/** Desmos-like typing: names turn into functions and symbols, and nothing exotic (\in, \times for xx, …). */
const MATH_SHORTCUTS: Record<string, string> = {
  pi: "\\pi", tau: "\\tau", inf: "\\infty", infty: "\\infty", infinity: "\\infty",
  sqrt: "\\sqrt{#?}", cbrt: "\\sqrt[3]{#?}", nthroot: "\\sqrt[#?]{#?}", frac: "\\frac{#?}{#?}",
  abs: "\\left|#?\\right|", floor: "\\left\\lfloor#?\\right\\rfloor", ceil: "\\left\\lceil#?\\right\\rceil",
  sin: "\\sin", cos: "\\cos", tan: "\\tan", sinh: "\\sinh", cosh: "\\cosh", tanh: "\\tanh",
  asin: "\\arcsin", acos: "\\arccos", atan: "\\arctan", arcsin: "\\arcsin", arccos: "\\arccos", arctan: "\\arctan",
  asinh: op("asinh"), acosh: op("acosh"), atanh: op("atanh"), atan2: op("atan2"),
  ln: "\\ln", log: "\\log", log10: op("log10"), log2: op("log2"), exp: "\\exp", deg: "\\deg", rad: op("rad"),
  min: "\\min", max: "\\max", gcd: "\\gcd", lcm: op("lcm"), comb: op("comb"), perm: op("perm"),
  hypot: op("hypot"), round: op("round"), trunc: op("trunc"), factorial: op("factorial"), mod: "\\bmod",
  "*": "\\cdot",
};

// Greek letters by name. The short names that hide in longer ones (the eta in beta, the psi in epsilon,
// x then i) turn into the letter only when no letter comes before them, as in MathLive's own shortcuts.
const NOT_AFTER_LETTER = "nothing+digit+function+frac+surd+binop+relop+punct+array+openfence+closefence+space+text";
const greek = (names: string, after?: string): InlineShortcutDefinitions =>
  Object.fromEntries(names.split(" ").map((n) => [n, after ? { after, value: `\\${n}` } : `\\${n}`]));

/** The calculator's extra typing: calculus, solve and Greek letters (λ, σ_1 … as names). Answers don't get these. */
const CALC_SHORTCUTS: InlineShortcutDefinitions = {
  ...MATH_SHORTCUTS,
  ...greek("alpha beta gamma Gamma delta Delta epsilon varepsilon zeta theta vartheta Theta iota kappa lambda Lambda sigma Sigma varsigma"),
  ...greek("upsilon Upsilon varphi chi varrho omega Omega Pi"),
  ...greek("eta mu nu xi Xi rho phi Phi psi Psi", NOT_AFTER_LETTER),
  int: "\\int_{#?}^{#?}", sum: "\\sum_{#?}^{#?}", prod: "\\prod_{#?}^{#?}",
  ddx: "\\frac{d}{dx}", ddy: "\\frac{d}{dy}", ddt: "\\frac{d}{dt}", partial: "\\partial", solve: "\\operatorname{solve}",
};

export type Shortcuts = "calc" | "answer";

/** The typing a field gets: the calculator's (only where it allows calculus), or an answer's. */
export const shortcutsFor = (shortcuts: Shortcuts): InlineShortcutDefinitions => (shortcuts === "calc" ? CALC_SHORTCUTS : MATH_SHORTCUTS);

/** A new math field. Its options can only be set once it is in the page: see `configureMathField`. */
export function makeMathField(): MathfieldElement {
  const mf = new MathfieldElement();
  mf.setAttribute("math-virtual-keyboard-policy", "auto"); // MathLive's math keyboard comes up on a touch screen
  return mf;
}

/** The calculator's typing, for a field that is in the page. */
export function configureMathField(mf: MathfieldElement, shortcuts: Shortcuts): void {
  mf.mathVirtualKeyboardPolicy = "auto";
  mf.inlineShortcuts = shortcutsFor(shortcuts);
  mf.smartSuperscript = false; // stay in the exponent until → (2^10, not 2^1 then 0)
  mf.mathModeSpace = "\\,";
  mf.menuItems = [];
}

/** The gap before each group of three digits in a field: about a thin space (\,). */
export const DIGIT_GAP = "0.18em";

const isDigit = (el: Element): boolean => el.hasAttribute("data-atom-id") && el.childElementCount === 0 && /^[0-9]$/.test(el.textContent ?? "");

/** Space a field's long numbers as Desmos does while typing (1234567 shows as 1 234 567; 1234 stays,
 * as in the calculator's results), by padding on the rendered digits only: the field's value, what is
 * copied and where the caret goes are unchanged. Not after a decimal point, nor in a sub- or
 * superscript. MathLive draws each digit as its own span among its siblings, the caret as a span
 * between them. */
export function groupDigits(root: ParentNode): void {
  const parents = new Set<Element>();
  for (const el of root.querySelectorAll("[data-atom-id]")) {
    if (el.parentElement && isDigit(el)) parents.add(el.parentElement);
  }
  for (const parent of parents) {
    if (parent.closest(".ML__msubsup")) continue;
    let run: HTMLElement[] = [];
    let afterPoint = false;
    const close = () => {
      if (!afterPoint && run.length >= 5) run.forEach((d, i) => i > 0 && (run.length - i) % 3 === 0 && (d.style.paddingLeft = DIGIT_GAP));
      run = [];
    };
    for (const child of parent.children) {
      if (child.classList.contains("ML__caret")) continue;
      if (child instanceof HTMLElement && isDigit(child)) {
        child.style.removeProperty("padding-left");
        run.push(child);
        continue;
      }
      close();
      afterPoint = child.textContent === ".";
    }
    close();
  }
}

/** Keep a field's digits grouped (`groupDigits`) through every render. Returns the function that stops. */
export function watchDigitGroups(mf: MathfieldElement): () => void {
  const root = mf.shadowRoot;
  if (!root) return () => undefined;
  groupDigits(root);
  const observer = new MutationObserver(() => groupDigits(root)); // only children change in a render; the padding is a style
  observer.observe(root, { childList: true, subtree: true, characterData: true });
  return () => observer.disconnect();
}

/** Whether this is a touch screen, where MathLive's keyboard comes up on a tap (and a field should not take focus by itself). */
export const touchScreen = (): boolean => typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;

/**
 * Keep `el` clear of MathLive's on-screen keyboard: `onHeight` is told its height whenever it is
 * shown, hidden or resized (0 when hidden). Returns the function that stops listening.
 */
export function watchKeyboard(onHeight: (px: number) => void): () => void {
  const kb = window.mathVirtualKeyboard;
  if (!kb) return () => undefined;
  let timer = 0;
  const update = () => onHeight(kb.visible ? Math.round(kb.boundingRect.height) : 0);
  // Its visibility settles after the events (it slides): look again once it has.
  const soon = () => {
    update();
    window.clearTimeout(timer);
    timer = window.setTimeout(update, 400);
  };
  const before = (e: Event) => {
    if ((e as CustomEvent<{ visible?: boolean }>).detail?.visible === false) onHeight(0);
  };
  kb.addEventListener("geometrychange", soon);
  kb.addEventListener("virtual-keyboard-toggle", soon);
  kb.addEventListener("before-virtual-keyboard-toggle", before);
  update();
  return () => {
    window.clearTimeout(timer);
    kb.removeEventListener("geometrychange", soon);
    kb.removeEventListener("virtual-keyboard-toggle", soon);
    kb.removeEventListener("before-virtual-keyboard-toggle", before);
  };
}
