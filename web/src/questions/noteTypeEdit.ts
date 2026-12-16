// The note type editor's state (NoteTypes.tsx), kept apart from the screen. Each field and template
// remembers where it came from in the saved note type (`from`: a field's saved name, a template's
// saved index; null for a new one), so a save sends from_name / from_index and notes keep their text
// under a renamed field and cards their history under a moved template (docs/api.md, "Note types").
import { NoteTypeDraft, NoteTypeRow } from "../api";
import { blank, type NoteValues } from "../lib/noteTemplate";

export interface EdField {
  /** For React only: stays with the field however it is renamed or moved. */
  key: number;
  name: string;
  from: string | null;
}
export interface EdTemplate {
  key: number;
  name: string;
  front: string;
  back: string;
  from: number | null;
}
export interface EdState {
  name: string;
  fields: EdField[];
  templates: EdTemplate[];
  css: string;
}

let nextKey = 1;
export const newKey = () => nextKey++;

/** A new note type before anything is written: two fields and one card, as Anki's Basic. */
export function starter(): EdState {
  return {
    name: "",
    fields: [
      { key: newKey(), name: "Front", from: null },
      { key: newKey(), name: "Back", from: null },
    ],
    templates: [{ key: newKey(), name: "Card 1", front: "{{Front}}", back: "{{FrontSide}}\n\n<hr id=answer>\n\n{{Back}}", from: null }],
    css: ".card {\n  text-align: center;\n}\n",
  };
}

/** A saved note type, each part coming from itself. */
export function fromRow(row: NoteTypeRow): EdState {
  return {
    name: row.name,
    fields: row.fields.map((name) => ({ key: newKey(), name, from: name })),
    templates: row.templates.map((t, i) => ({ key: newKey(), name: t.name, front: t.front, back: t.back, from: i })),
    css: row.css,
  };
}

/** What a save (or Claude, as `current`) is sent. */
export function toDraft(s: EdState): NoteTypeDraft {
  return {
    name: s.name.trim(),
    fields: s.fields.map((f) => ({ name: f.name.trim(), from_name: f.from })),
    templates: s.templates.map((t) => ({ name: t.name.trim(), front: t.front, back: t.back, from_index: t.from })),
    css: s.css,
  };
}

/** Claude's proposal as editor state. Its from_name / from_index name the fields and templates of
 * `base` (what was sent as `current`), so each part takes the origin that part of `base` had;
 * a part naming nothing in it, or one already taken, is new. */
export function fromDesign(d: NoteTypeDraft, base: EdState | null): EdState {
  const usedF = new Set<string>();
  const usedT = new Set<number>();
  return {
    name: d.name,
    fields: d.fields.map((f) => {
      const was = base && f.from_name ? base.fields.find((x) => x.name === f.from_name) : undefined;
      const from = was?.from ?? null;
      const free = from !== null && !usedF.has(from);
      if (free) usedF.add(from);
      return { key: was && free ? was.key : newKey(), name: f.name, from: free ? from : null };
    }),
    templates: d.templates.map((t) => {
      const was = base && t.from_index !== null && t.from_index !== undefined ? base.templates[t.from_index] : undefined;
      const from = was?.from ?? null;
      const free = from !== null && !usedT.has(from);
      if (free) usedT.add(from);
      return { key: was && free ? was.key : newKey(), name: t.name, front: t.front, back: t.back, from: free ? from : null };
    }),
    css: d.css ?? "",
  };
}

/** Whether two states would save the same. */
export const sameDraft = (a: EdState, b: EdState) => JSON.stringify(toDraft(a)) === JSON.stringify(toDraft(b));

/** The values a preview shows for each field: a real note's (by the field's saved name), else
 * the field's name in brackets. */
export function sampleValues(s: EdState, sample: NoteValues | null): NoteValues {
  return Object.fromEntries(
    s.fields.map((f) => {
      const real = sample && f.from !== null ? (sample[f.from] ?? "") : "";
      return [f.name.trim(), sample && f.from !== null ? real : `(${f.name.trim() || "field"})`];
    }),
  );
}

/** A real note's first field, for the preview's line saying where its text comes from. */
export function sampleTitle(sample: NoteValues | null, fields: string[]): string {
  if (!sample) return "";
  const first = fields.map((f) => sample[f] ?? "").find((v) => !blank(v)) ?? "";
  return first
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}

/** Move item i of a list by d places. */
export function moved<T>(list: T[], i: number, d: number): T[] {
  const j = i + d;
  if (j < 0 || j >= list.length) return list;
  const out = [...list];
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}
