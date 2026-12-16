// What a card's fields make, on the page: the cards a group makes and what practice shows of each
// (a port of cards/model.py's card_ords, card_data and fill_in_side), for the editor's live preview.
import { CardFields, CardType } from "../api";

export const TYPES: CardType[] = ["self_check", "both_ways", "fill_in", "image_labels", "choice", "truefalse", "calculation", "short_answer"];
export const TYPE_LABELS: Record<CardType, string> = {
  self_check: "Self-check",
  both_ways: "Self-check (both ways)",
  fill_in: "Fill-in-the-blank",
  image_labels: "Image labels",
  choice: "Multiple choice",
  truefalse: "True/false",
  calculation: "Calculation",
  short_answer: "Short answer",
  custom: "Note type",
};
/** Types a new card can be made as here (image labels come from Anki or Study Reader). */
export const WRITABLE: CardType[] = TYPES.filter((t) => t !== "image_labels");

const FILL_IN = /\{\{c(\d+)::((?:\\\(.*?\\\)|\\\[.*?\\\]|\$\$.*?\$\$|.)*?)(?:::((?:(?!\}\}).)*?))?\}\}/gs;
const MATH = /\$\$(.+?)\$\$|\\\[(.+?)\\\]|\\\((.+?)\\\)|(?<!\\)\$(?!\s)((?:\\.|[^$\\\n])+?)(?<![\s\\])\$(?!\d)/gs;

type Loose = Record<string, unknown>;

export function blanks(text: string): number[] {
  return [...new Set([...text.matchAll(FILL_IN)].map((m) => Number(m[1])).filter((n) => n > 0))].sort((a, b) => a - b);
}

/** The number a new blank gets (one past the highest). */
export const nextBlank = (text: string) => Math.max(0, ...blanks(text)) + 1;

/** Which cards the fields make: 0 the first, 1 a both-ways self-check's reverse, n-1 blank n. */
export function cardOrds(type: CardType, fields: CardFields): number[] {
  const f = fields as unknown as Loose;
  if (type === "both_ways") return String(f.back ?? "").trim() ? [0, 1] : [0];
  if (type === "fill_in") return blanks(String(f.text ?? "")).map((n) => n - 1);
  if (type === "image_labels") return [...new Set(((f.shapes as { ord: number }[]) ?? []).map((s) => Number(s.ord) - 1).filter((n) => n >= 0))].sort((a, b) => a - b);
  return [0];
}

function texText(s: string): string {
  return s.replace(/([#$%&_{}\\])/g, "\\$1");
}

/** A fill-in's text for blank `number`: hidden ([…] or [hint]) or revealed, marked; other blanks just show. */
export function fillInSide(text: string, number: number, revealed: boolean): string {
  const spans = [...text.matchAll(MATH)].map((m) => [m.index ?? 0, (m.index ?? 0) + m[0].length]);
  return text.replace(FILL_IN, (whole, num: string, content: string, hint: string | undefined, offset: number) => {
    if (Number(num) !== number) return content;
    const inMath = spans.some(([a, b]) => a < offset && offset < b);
    if (inMath) return `\\htmlClass{cloze}{${revealed ? content : `\\text{[${hint ? texText(hint) : "\\dots"}]}`}}`;
    void whole;
    return `<span class="cloze">${revealed ? content : `[${hint || "…"}]`}</span>`;
  });
}

/** What practice shows of card `ord` as written (cards.model.card_data). */
export function cardData(type: CardType, fields: CardFields, ord: number): Loose {
  const f = fields as unknown as Loose;
  if (type === "self_check" || type === "both_ways") {
    const [q, a] = ord === 1 ? [f.back, f.front] : [f.front, f.back];
    return { type: "self_check", question: q ?? "", answer: a ?? "", explanation: f.extra ?? "", html: true };
  }
  if (type === "fill_in") {
    const text = String(f.text ?? "");
    return { type: "fill_in", question: fillInSide(text, ord + 1, false), answer: fillInSide(text, ord + 1, true), explanation: f.extra ?? "", html: true };
  }
  if (type === "image_labels") return { type: "image_labels", question: f.header ?? "", image: f.image ?? "", shapes: f.shapes ?? [], active: ord + 1, explanation: f.extra ?? "", html: true };
  return { ...f, type };
}

/** Every card the fields make, as practice shows them. */
export const cardsOf = (type: CardType, fields: CardFields) => cardOrds(type, fields).map((o) => cardData(type, fields, o));
