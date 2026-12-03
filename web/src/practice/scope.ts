// What Practice covers (api PracticeScope), as the page's query, as rows picked in the picker, and
// as the choice remembered on this device.
import type { PracticeScope } from "../api";

const KEY = "margin.practice.scope";
const nums = (q: URLSearchParams, k: string) => q.getAll(k).filter((v) => /^\d+$/.test(v)).map(Number);

/** The scope a /practice query names (?deck=&book=&chapter=&tag=&node=, each repeatable); null when it names none. */
export function scopeFromQuery(q: URLSearchParams): PracticeScope | null {
  const s: PracticeScope = { decks: nums(q, "deck"), books: nums(q, "book"), chapters: nums(q, "chapter"), tags: q.getAll("tag").filter(Boolean), nodes: nums(q, "node") };
  return isEmpty(s) ? null : tidy(s);
}

export function scopeQuery(s: PracticeScope): string {
  const q = new URLSearchParams();
  for (const d of s.decks ?? []) q.append("deck", String(d));
  for (const b of s.books ?? []) q.append("book", String(b));
  for (const c of s.chapters ?? []) q.append("chapter", String(c));
  for (const t of s.tags ?? []) q.append("tag", t);
  for (const n of s.nodes ?? []) q.append("node", String(n));
  return q.toString();
}

export const isEmpty = (s: PracticeScope) => !(s.decks?.length || s.books?.length || s.chapters?.length || s.tags?.length || s.nodes?.length);

/** Only the keys that hold something (so two scopes compare by their JSON). */
export function tidy(s: PracticeScope): PracticeScope {
  const out: PracticeScope = {};
  if (s.decks?.length) out.decks = [...new Set(s.decks)];
  if (s.books?.length) out.books = [...new Set(s.books)];
  if (s.chapters?.length) out.chapters = [...new Set(s.chapters)];
  if (s.tags?.length) out.tags = [...new Set(s.tags)];
  if (s.nodes?.length) out.nodes = [...new Set(s.nodes)];
  return out;
}

export const scopeKey = (s: PracticeScope) => JSON.stringify(tidy(s));

/** The picker's last choice on this device (nothing: everything). */
export function rememberedScope(): PracticeScope {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return v && typeof v === "object" ? tidy(v as PracticeScope) : {};
  } catch {
    return {};
  }
}

export function rememberScope(s: PracticeScope): void {
  try {
    localStorage.setItem(KEY, scopeKey(s));
  } catch {
    /* private mode: the choice lasts for this visit */
  }
}

/** A row of the picker: a deck, a book, a chapter of a book, or a card section (a tag). */
export type Pick = { kind: "deck"; id: number } | { kind: "book"; id: number } | { kind: "chapter"; id: number } | { kind: "section"; tag: string };

export const pickKey = (p: Pick) => (p.kind === "section" ? `s:${p.tag}` : `${p.kind[0]}:${p.id}`);

export function picksOf(s: PracticeScope): Pick[] {
  return [
    ...(s.decks ?? []).map((id) => ({ kind: "deck" as const, id })),
    ...(s.books ?? []).map((id) => ({ kind: "book" as const, id })),
    ...(s.chapters ?? []).map((id) => ({ kind: "chapter" as const, id })),
    ...(s.tags ?? []).map((tag) => ({ kind: "section" as const, tag })),
  ];
}

export function scopeOf(picks: Pick[], keep: PracticeScope = {}): PracticeScope {
  return tidy({
    decks: picks.flatMap((p) => (p.kind === "deck" ? [p.id] : [])),
    books: picks.flatMap((p) => (p.kind === "book" ? [p.id] : [])),
    chapters: picks.flatMap((p) => (p.kind === "chapter" ? [p.id] : [])),
    tags: picks.flatMap((p) => (p.kind === "section" ? [p.tag] : [])),
    nodes: keep.nodes,
  });
}
