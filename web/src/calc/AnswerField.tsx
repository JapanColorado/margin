// The numeric answer box as a math field (Study Reader's answers): typed like the calculator, with
// MathLive's math keyboard on a touch screen. What it holds is turned into the plain expression the
// server reads (1/4 for a stacked fraction, sqrt(2) for a root) before it reaches the page, so the
// answer is sent as text, as before. A lazy chunk: controls.tsx shows a plain box until it loads.
import { useEffect, useRef } from "react";
import { exprToLatex, latexToExpr } from "./latex";
import MathField, { setFieldValue } from "./MathField";
import { touchScreen, type MathfieldElement } from "./mathlive";

export interface AnswerFieldProps {
  value: string;
  onChange: (v: string) => void;
  onEnter?: () => void;
  disabled?: boolean;
  invalid?: boolean;
  placeholder?: string;
  autoFocus?: boolean;
}

/** The plain expression for what the field holds. LaTeX that can't be read is passed on as it is, for
 * the answer check to say so. */
export function answerText(latex: string): string {
  if (!latex.trim()) return "";
  try {
    return latexToExpr(latex, []);
  } catch {
    return latex.trim();
  }
}

/** LaTeX for text put into the box from outside (a calculator result, a scene's value). */
function answerLatex(text: string): string {
  if (!text) return "";
  try {
    return exprToLatex(text);
  } catch {
    return text;
  }
}

export default function AnswerField({ value, onChange, onEnter, disabled, invalid, placeholder, autoFocus }: AnswerFieldProps) {
  const field = useRef<MathfieldElement | null>(null);
  const emitted = useRef(value); // the text this field last handed up
  const setting = useRef(false);

  useEffect(() => {
    const mf = field.current;
    if (!mf || value === emitted.current) return;
    emitted.current = value;
    setting.current = true;
    setFieldValue(mf, answerLatex(value));
    setting.current = false;
  }, [value]);

  // On a touch screen a field that takes focus by itself would bring up the math keyboard over the question.
  useEffect(() => {
    if (autoFocus && !touchScreen()) field.current?.focus();
  }, [autoFocus]);

  return (
    <MathField
      shortcuts="answer"
      field={field}
      initial={answerLatex(value)}
      label="Your answer"
      className={`input input-answer${invalid ? " is-bad" : ""}`}
      hostClassName="answer-math"
      placeholder={placeholder}
      disabled={disabled}
      invalid={invalid}
      onInput={(latex) => {
        if (setting.current) return;
        const text = answerText(latex);
        if (text === emitted.current) return;
        emitted.current = text;
        onChange(text);
      }}
      onKeyDown={(e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        e.stopPropagation();
        onEnter?.();
      }}
      onCommit={() => onEnter?.()}
    />
  );
}
