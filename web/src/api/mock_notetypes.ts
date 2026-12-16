// Mock of the note types API (docs/api.md, "Note types"; api/note_types.py): the note types live
// in mock_cards.ts beside the cards ("Timeline" is seeded there), and their cards are remade as the
// server remakes them. Claude's part is canned: a design takes its fields from the request's words
// ("word, reading and meaning"), a restyle keeps everything and adds to the style sheet, and a fill
// splits a card's text at its line breaks, leaving out lines that ask a question, so it moves the
// card's words and never adds one.
import { Api, CardFields, CardType, NOTE_FILL_BATCH, NoteFill, NoteTypeChange, NoteTypeDraft, NoteTypeRow, QuestionFields } from "./types";
import { delay, fail } from "./mock";
import { cardStore, type MockCard, type MockNoteType } from "./mock_cards";
import { blank, cardOrds, type NoteValues } from "../lib/noteTemplate";

const { cards, noteTypes, noteTypeOf, cleanNoteFields, remake, plain } = cardStore;

const MAX_FIELDS = 30;
const MAX_TEMPLATES = 10;
const MAX_TEMPLATE_CHARS = 20_000;
const MAX_CSS_CHARS = 50_000;
const RESERVED = new Set(["frontside", "tags", "deck", "subdeck", "type", "card", "cardflag", "cardid"]);

const words = (s: unknown) => String(s ?? "").split(/\s+/).filter(Boolean).join(" ");

/** notetypes.py: clean_css. */
function cleanCss(css: string): string {
  if (css.length > MAX_CSS_CHARS) fail(422, `The style is too long (at most ${MAX_CSS_CHARS.toLocaleString("en")} characters).`);
  return css.replace(/@import[^;]*;?/gi, "").replace(/url\(\s*(['"]?)([\s\S]*?)\1\s*\)/gi, (_m, _q, ref: string) => {
    const r = ref.trim();
    const name = r.startsWith("/api/media/") ? r.slice("/api/media/".length) : r;
    return name && !name.includes("/") && !name.includes(":") && !name.startsWith(".") && !name.includes("\\") ? `url("/api/media/${name}")` : "none";
  });
}

/** notetypes.py: clean (422 with the server's words). */
function cleanDraft(body: NoteTypeDraft): Omit<MockNoteType, "id" | "source_ref" | "updated"> {
  const name = words(body.name);
  if (!name) fail(422, "A note type needs a name.");
  const names = (body.fields ?? []).map((f) => words(f.name));
  if (!names.length) fail(422, "A note type needs at least one field.");
  if (names.length > MAX_FIELDS) fail(422, `At most ${MAX_FIELDS} fields.`);
  const seen = new Set<string>();
  for (const f of names) {
    if (!f) fail(422, "A field needs a name.");
    if (/[{}:#^/"]/.test(f)) fail(422, `A field's name can't hold { } : # ^ / or quotes: '${f}'.`);
    if (RESERVED.has(f.toLowerCase())) fail(422, `'${f}' is a name the templates use for something else.`);
    if (seen.has(f.toLowerCase())) fail(422, `Two fields are called '${f}'.`);
    seen.add(f.toLowerCase());
  }
  const templates = (body.templates ?? []).map((t, i) => {
    const front = String(t.front ?? "");
    const back = String(t.back ?? "");
    if (front.length + back.length > MAX_TEMPLATE_CHARS) fail(422, `Card ${i + 1}'s template is too long.`);
    if (!front.trim()) fail(422, `Card ${i + 1}'s front is empty.`);
    return { name: words(t.name) || `Card ${i + 1}`, front, back };
  });
  if (!templates.length) fail(422, "A note type needs at least one card template.");
  if (templates.length > MAX_TEMPLATES) fail(422, `At most ${MAX_TEMPLATES} card templates.`);
  return { name, fields: names, templates, css: cleanCss(String(body.css ?? "")) };
}

/** The note type's card groups: each group's id and fields (from its first card). */
function groupsOf(nt: MockNoteType): Map<number, MockCard> {
  const out = new Map<number, MockCard>();
  for (const c of cards) if (c.type === "custom" && c.note_type_id === nt.id && !out.has(c.group_id)) out.set(c.group_id, c);
  return out;
}

function rowOf(nt: MockNoteType): NoteTypeRow {
  const mine = cards.filter((c) => c.type === "custom" && c.note_type_id === nt.id);
  return structuredClone({ id: nt.id, name: nt.name, fields: nt.fields, templates: nt.templates, css: nt.css, notes: new Set(mine.map((c) => c.group_id)).size, cards: mine.length, source_ref: nt.source_ref, updated_at: nt.updated / 1000 });
}

const noteTypeOr404 = (id: number) => noteTypeOf(id) ?? fail(404, "note type not found");

/** api/note_types.py: _edit. */
function editOf(id: number, body: NoteTypeDraft) {
  const old = noteTypeOr404(id);
  const next = cleanDraft(body);
  const fieldFrom = body.fields.map((f) => (f.from_name && old.fields.includes(f.from_name) ? f.from_name : null));
  const templateFrom = body.templates.map((t) => (t.from_index !== null && t.from_index !== undefined && t.from_index >= 0 && t.from_index < old.templates.length ? t.from_index : null));
  const named = fieldFrom.filter((f): f is string => f !== null);
  const moved = templateFrom.filter((t): t is number => t !== null);
  if (new Set(named).size !== named.length || new Set(moved).size !== moved.length) fail(422, "Two fields (or templates) come from the same one.");
  // store.py: note_type_change
  const change: NoteTypeChange = { fields_emptied: {}, cards_deleted: 0, reviewed_deleted: 0, loses: false };
  const groups = groupsOf(old);
  for (const f of old.fields) {
    if (named.includes(f)) continue;
    const n = [...groups.values()].filter((c) => !blank(String((c.fields as unknown as NoteValues)[f] ?? ""))).length;
    if (n) change.fields_emptied[f] = n;
  }
  const gone = cards.filter((c) => c.type === "custom" && c.note_type_id === id && !moved.includes(c.ord));
  change.cards_deleted = gone.length;
  change.reviewed_deleted = gone.filter((c) => c.reviews.length).length;
  change.loses = Object.keys(change.fields_emptied).length > 0 || change.cards_deleted > 0;
  return { old, next, fieldFrom, templateFrom, change, groups };
}

/** What a card group holds as text (notetype_ai.py: note_text), each part a string or a list. */
function noteText(c: MockCard): Record<string, string | string[]> {
  const f = c.fields as unknown as Record<string, unknown>;
  let out: Record<string, string | string[]>;
  if (c.type === "custom") out = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, String(v ?? "")]));
  else if (["choice", "truefalse", "calculation", "short_answer"].includes(c.type)) {
    const q = c.fields as QuestionFields;
    out = { question: String(q.question ?? "") };
    if (c.type === "choice") {
      out.choices = [...(q.choices ?? [])];
      const right = q.choices?.[Number(q.answer)];
      if (right !== undefined) out.answer = right;
    } else if (c.type === "truefalse") out.answer = q.answer ? "True" : "False";
    else if (q.answer !== undefined && q.answer !== null) out.answer = String(q.answer);
    for (const k of ["unit", "explanation", "rubric"] as const) out[k] = String(q[k] ?? "");
  } else {
    const keys: Record<string, string[]> = { self_check: ["front", "back", "extra"], both_ways: ["front", "back", "extra"], fill_in: ["text", "extra"], image_labels: ["header", "extra"] };
    out = Object.fromEntries((keys[c.type] ?? []).map((k) => [k, String(f[k] ?? "")]));
  }
  return Object.fromEntries(Object.entries(out).filter(([, v]) => (Array.isArray(v) ? v.length : v !== "")));
}

/** A card's text as one line (notetype_ai.py: before). */
const beforeOf = (text: Record<string, string | string[]>) =>
  Object.values(text)
    .map((v) => (Array.isArray(v) ? v.map((x) => plain(x, true)).join(" / ") : plain(v, true)))
    .filter(Boolean)
    .join(" · ");

/** The canned fill: the card's lines in order, those asking a question left out, one a field;
 * the last field takes what is left. Only the card's own words. */
function split(nt: MockNoteType, text: Record<string, string | string[]>): Record<string, string> {
  const lines = Object.values(text)
    .flatMap((v) => (Array.isArray(v) ? v : [v]))
    .flatMap((v) => v.split(/<br\s*\/?>|\n/i))
    .map((l) => l.trim())
    .filter(Boolean);
  const statements = lines.filter((l) => !/\?\s*$/.test(plain(l)));
  const use = statements.length ? statements : lines;
  const out: Record<string, string> = {};
  nt.fields.forEach((f, i) => {
    out[f] = i < nt.fields.length - 1 ? (use[i] ?? "") : use.slice(i).join("<br>");
  });
  return out;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "field";
const title = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Fields named in a request: "… with word, reading and meaning" gives Word, Reading, Meaning. */
function fieldsFrom(request: string): string[] {
  const list = /([\p{L}\p{N}' -]+(?:,\s*[\p{L}\p{N}' -]+)*,?\s+(?:and|&)\s+[\p{L}\p{N}' -]+)/u.exec(request.replace(/[.;:!?]+$/, ""));
  if (!list) return ["Front", "Back", "Extra"];
  const items = list[1]
    .split(/,\s*|\s+(?:and|&)\s+/)
    .map((x) => x.trim().split(/\s+/))
    .map((w, i) => (i === 0 && w.length > 2 ? w.slice(-1) : w).join(" "))
    .map((x) => title(x.replace(/[{}:#^/"]/g, "").trim()))
    .filter((x) => x && !RESERVED.has(x.toLowerCase()));
  const out = [...new Map(items.map((x) => [x.toLowerCase(), x])).values()].slice(0, 8);
  return out.length >= 2 ? out : ["Front", "Back", "Extra"];
}

function restyled(request: string, css: string): { css: string; did: string[] } {
  const r = request.toLowerCase();
  const rules: string[] = [];
  const did: string[] = [];
  if (/bigger|larger|large/.test(r)) (rules.push(".card { font-size: 1.15em; }"), did.push("larger text"));
  else if (/smaller|compact/.test(r)) (rules.push(".card { font-size: 0.92em; }"), did.push("smaller text"));
  if (/sans/.test(r)) (rules.push('.card { font-family: system-ui, "Segoe UI", sans-serif; }'), did.push("a sans-serif face"));
  else if (/serif/.test(r)) (rules.push('.card { font-family: Georgia, "Iowan Old Style", serif; }'), did.push("a serif face"));
  if (/left/.test(r)) (rules.push(".card { text-align: left; }"), did.push("text to the left"));
  const colours: [RegExp, string, string, string][] = [
    [/blue/, "#2f5f9e", "#8fb4e8", "blue"],
    [/green/, "#2f7a4f", "#86c9a0", "green"],
    [/red/, "#a8392f", "#ec9a8f", "red"],
    [/purple|violet/, "#6b4aa0", "#c0a6ec", "purple"],
    [/warm|orange|amber/, "#a3591c", "#f0b47a", "warm"],
  ];
  const colour = colours.find(([re]) => re.test(r));
  if (colour) {
    rules.push(`.card b, .card strong, .card h1, .card h2, .card h3 { color: ${colour[1]}; }`, `.night_mode b, .night_mode strong, .night_mode h1, .night_mode h2, .night_mode h3 { color: ${colour[2]}; }`);
    did.push(`${colour[3]} headings and bold text`);
  }
  if (!rules.length) (rules.push(".card { line-height: 1.55; letter-spacing: 0.005em; }"), did.push("more room between lines"));
  return { css: `${css.trim()}\n\n${rules.join("\n")}\n`.trimStart(), did };
}

/** A canned design for a new note type: its fields from the request, a card asking the first and
 * showing the rest (and its reverse when the request says both ways), a quiet style sheet. */
function designed(request: string): NoteTypeDraft {
  const fields = fieldsFrom(request);
  const called = /(?:called|named)\s+["“]?([^"”,.]+)["”]?/i.exec(request);
  const shown = (skip: number) =>
    fields
      .map((f, i) => (i === skip ? "" : `{{#${f}}}<div class="${slug(f)}">{{${f}}}</div>{{/${f}}}`))
      .filter(Boolean)
      .join("\n");
  const templates = [{ name: `${fields[0]} → ${fields[1]}`, front: `<div class="${slug(fields[0])}">{{${fields[0]}}}</div>`, back: `{{FrontSide}}\n<hr id=answer>\n${shown(0)}`, from_index: null }];
  if (/both ways|reverse|backwards/i.test(request)) templates.push({ name: `${fields[1]} → ${fields[0]}`, front: `{{#${fields[1]}}}<div class="${slug(fields[1])}">{{${fields[1]}}}</div>{{/${fields[1]}}}`, back: `{{FrontSide}}\n<hr id=answer>\n${shown(1)}`, from_index: null });
  const css = [
    ".card {\n  text-align: center;\n  line-height: 1.45;\n}",
    `.${slug(fields[0])} {\n  font-size: 1.5rem;\n  font-weight: 600;\n}`,
    ...fields.slice(1).map((f, i) => `.${slug(f)} {\n  margin-top: 8px;\n  font-size: ${i === 0 ? "1.15rem" : "0.95rem"};\n  color: ${i === 0 ? "inherit" : "#6b6358"};\n}`),
    `.night_mode ${fields
      .slice(2)
      .map((f) => `.${slug(f)}`)
      .join(", .night_mode ") || ".card"} {\n  color: #b5aa9a;\n}`,
  ].join("\n");
  return { name: called ? words(called[1]) : `${fields[0]} card`, fields: fields.map((name) => ({ name, from_name: null })), templates, css };
}

export const mockNoteTypes: Pick<Api, "noteTypes" | "noteType" | "createNoteType" | "checkNoteTypeEdit" | "editNoteType" | "deleteNoteType" | "designNoteType" | "fillNoteType" | "convertToNoteType"> = {
  noteTypes: () => delay({ note_types: [...noteTypes].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id - b.id).map(rowOf) }),
  noteType: (id) => delay(rowOf(noteTypeOr404(id))),
  createNoteType: (body) => {
    const nt: MockNoteType = { ...cleanDraft(body), id: cardStore.newNoteTypeId(), source_ref: null, updated: Date.now() };
    noteTypes.push(nt);
    return delay(rowOf(nt));
  },
  checkNoteTypeEdit: (id, body) => delay(structuredClone(editOf(id, body).change)),
  editNoteType: (id, body) => {
    const { old, next, fieldFrom, templateFrom, change, groups } = editOf(id, body);
    if (change.loses && !body.confirm) fail(409, "This edit removes text or cards. Check it, then send it again with confirm.");
    // Every note's new fields first: nothing is saved if one would make no card.
    const renamed = new Map<number, CardFields>();
    for (const [gid, c] of groups) {
      const values = c.fields as unknown as NoteValues;
      const fields = Object.fromEntries(next.fields.map((f, i) => [f, fieldFrom[i] !== null ? String(values[fieldFrom[i]!] ?? "") : ""]));
      if (!cardOrds(next, fields).length) fail(422, `A note would make no card: '${plain(Object.values(values).join(" ")).slice(0, 60)}'. Every card's front is empty for it.`);
      renamed.set(gid, fields as unknown as CardFields);
    }
    const before = structuredClone({ fields: old.fields, templates: old.templates });
    Object.assign(old, next, { updated: Date.now() });
    const ordMap = new Map(templateFrom.flatMap((src, j) => (src === null ? [] : [[src, j] as [number, number]])));
    for (const [gid, fields] of renamed) remake(gid, "custom", fields, id, { ordMap, oldNt: before });
    return delay(rowOf(old));
  },
  deleteNoteType: (id) => {
    noteTypeOr404(id);
    if (cards.some((c) => c.type === "custom" && c.note_type_id === id)) fail(409, "Cards still use this note type. Delete them or change their note type first.");
    noteTypes.splice(
      noteTypes.findIndex((n) => n.id === id),
      1,
    );
    return delay({ deleted: 1 });
  },
  designNoteType: (body) => {
    if (!body.request.trim()) fail(422, "Say what the note type should be like.");
    if (body.note_type_id !== null && body.note_type_id !== undefined) noteTypeOr404(body.note_type_id);
    if (body.current) {
      const cur = body.current;
      const { css, did } = restyled(body.request, cur.css ?? "");
      const note_type: NoteTypeDraft = {
        name: cur.name,
        fields: cur.fields.map((f) => ({ name: f.name, from_name: f.name })),
        templates: cur.templates.map((t, i) => ({ name: t.name, front: t.front, back: t.back, from_index: i })),
        css,
      };
      return delay({ note_type, summary: `Restyled with ${did.join(", ")}; fields and templates as they were.` }, 1200);
    }
    const note_type = designed(body.request);
    return delay({ note_type, summary: `${note_type.fields.length} fields (${note_type.fields.map((f) => f.name).join(", ")}) and ${note_type.templates.length === 1 ? "one card" : `${note_type.templates.length} cards`} per note.` }, 1200);
  },
  fillNoteType: (id, body) => {
    const nt = noteTypeOr404(id);
    const groups = new Map<number, MockCard>();
    for (const cid of body.card_ids) {
      const c = cards.find((x) => x.id === cid);
      if (c && !groups.has(c.group_id)) groups.set(c.group_id, c);
    }
    if (groups.size > NOTE_FILL_BATCH) fail(422, `At most ${NOTE_FILL_BATCH} notes at a time.`);
    const notes: NoteFill[] = [...groups.values()].map((c) => {
      const text = noteText(c);
      const entry: NoteFill = { group_id: c.group_id, card_ids: cards.filter((x) => x.group_id === c.group_id).map((x) => x.id), type: c.type as CardType, before: beforeOf(text), fields: null, problem: null };
      if (c.type === "custom" && c.note_type_id === id) entry.problem = "Already of this note type.";
      else if (c.type === "image_labels") entry.problem = "Image-label cards can't be moved into a note type: their masks would be lost.";
      else if (!Object.keys(text).length) entry.problem = "This card has no text to move.";
      else {
        const fields = split(nt, text);
        if (cardOrds(nt, fields).length) entry.fields = fields;
        else entry.problem = "These fields make no card: every card's front is empty.";
      }
      return entry;
    });
    return delay({ notes: structuredClone(notes) }, 1500);
  },
  convertToNoteType: (id, body) => {
    const nt = noteTypeOr404(id);
    const plan = body.notes.map((n) => {
      if (!cards.some((c) => c.group_id === n.group_id)) fail(404, "card group not found");
      const fields = cleanNoteFields(nt, n.fields as unknown as CardFields);
      if (!cardOrds(nt, fields as unknown as NoteValues).length) fail(422, `These fields make no card: every card's front is empty (${plain(Object.values(n.fields).join(" ")).slice(0, 60) || "a note with nothing in it"}).`);
      return [n.group_id, fields] as const;
    });
    for (const [gid, fields] of plan) remake(gid, "custom", fields, id);
    return delay({ converted: plan.length });
  },
};
