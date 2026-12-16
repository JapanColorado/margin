// Note types' templates on the page: a port of src/margin/cards/notetypes.py's rendering (render,
// blank, card_ords, card_data, strip_marks, fields_used), line for line, so the mock and the note
// type editor's live preview show what the server stores. No React and no DOM here.
//
// Anki's template language: {{Field}}; {{#Field}}…{{/Field}} shown when the field is filled and
// {{^Field}}…{{/Field}} when it is blank; {{FrontSide}} (the rendered front, on the back);
// filters {{text:Field}} (the field's plain text), hint: and the rest (the field itself), type: and
// tts: (nothing); the special fields (Tags, Deck, …) give nothing. Each field value is wrapped in
// FIELD_OPEN … FIELD_CLOSE (U+E040, U+E041) for components/NoteFace.tsx to render as card text.

export const FIELD_OPEN = "\ue040";
export const FIELD_CLOSE = "\ue041";

/** A note type's card template (types.ts's NoteTemplate). */
export interface Template {
  name: string;
  front: string;
  back: string;
}
/** What render and the rest need of a note type. */
export interface NoteTypeLike {
  fields: string[];
  templates: Template[];
}
export type NoteValues = Record<string, string>;

const SECTION = /\{\{([#^])\s*([^}]+?)\s*\}\}([\s\S]*?)\{\{\/\s*\2\s*\}\}/g;
const REPLACEMENT = /\{\{(?![#^/!])\s*([^}]+?)\s*\}\}/g;
const MARKS = /[\ue040\ue041]/g;
// Python's \w is Unicode's letters, digits and underscore.
const EMPHASIS = /(?<![\\\p{L}\p{N}_])(\*\*|__|\*|_|~~|`)(?=\S)(.+?)(?<=\S)\1(?![\p{L}\p{N}_])/gu;

export function stripMarks(text: string): string {
  return (text || "").replace(MARKS, "");
}

/** Whether a field (or a rendered side) shows nothing: no text and no image. */
export function blank(value: string): boolean {
  const v = stripMarks(value || "");
  if (/<img\b|!\[/i.test(v)) return false;
  return !v.replace(/<[^>]*>|&nbsp;|\s/g, "");
}

/** One side of a template filled in (notetypes.py: render). With marks, each field value is
 * wrapped in FIELD_OPEN … FIELD_CLOSE. */
export function render(template: string, values: NoteValues, front = "", { marks = true }: { marks?: boolean } = {}): string {
  const value = (raw: string): string => {
    const name = raw.trim();
    if (Object.hasOwn(values, name)) return values[name] ?? "";
    const key = Object.keys(values).find((k) => k.toLowerCase() === name.toLowerCase());
    return key === undefined ? "" : (values[key] ?? "");
  };

  let s = (template || "").replace(/<!--[\s\S]*?-->/g, "");
  for (;;) {
    const inner = s.replace(SECTION, (_m, kind: string, name: string, body: string) => (blank(value(name.split(":").pop() ?? "")) === (kind === "^") ? body : ""));
    if (inner === s) break;
    s = inner;
  }

  return s
    .replace(REPLACEMENT, (_m, inside: string) => {
      const parts = inside.split(":");
      const name = parts.pop() ?? "";
      const filters = parts.map((f) => f.trim());
      if (name.trim() === "FrontSide" && !filters.length) return front;
      if (filters.some((f) => f === "type" || f.startsWith("tts"))) return "";
      let v = value(name);
      if (filters.includes("text")) {
        // plain text: tags and Markdown's emphasis marks gone
        v = v.replace(/<[^>]*>/g, "");
        v = v.replace(EMPHASIS, "$2");
      }
      if (!v) return "";
      return marks ? `${FIELD_OPEN}${v}${FIELD_CLOSE}` : v;
    })
    .trim();
}

/** The templates whose front shows something with these fields (Anki's rule). */
export function cardOrds(nt: NoteTypeLike, fields: NoteValues): number[] {
  return nt.templates.flatMap((t, i) => (blank(render(t.front, fields)) ? [] : [i]));
}

/** What a card of this type shows (notetypes.py: card_data): the template's two sides rendered. */
export function cardData(nt: NoteTypeLike, fields: NoteValues, ord: number): { type: "custom"; question: string; answer: string; template: string; html: true } {
  const t = ord >= 0 && ord < nt.templates.length ? nt.templates[ord] : { name: "", front: "", back: "" };
  const front = render(t.front, fields);
  const back = t.back.trim() ? render(t.back, fields, front) : front;
  return { type: "custom", question: front, answer: back, template: t.name, html: true };
}

/** The fields a template names (lower case). */
export function fieldsUsed(template: string): Set<string> {
  const out = new Set<string>();
  for (const m of (template || "").matchAll(REPLACEMENT)) out.add((m[1].split(":").pop() ?? "").trim().toLowerCase());
  for (const m of (template || "").matchAll(SECTION)) out.add((m[2].split(":").pop() ?? "").trim().toLowerCase());
  out.delete("frontside");
  return out;
}
