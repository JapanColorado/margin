// Pages as last seen online, for browsing without the server: the answers to a short list of
// read-only calls (the Library, a book, a chapter and its sections, Today) are kept in IndexedDB
// as they arrive (api/index.ts stores each one), and given back, marked stale, when the server
// cannot be reached. Keeping a book for offline reading also stores its page and its kept
// chapters' pages (`storeViews`), so they open offline even if never visited here.
import type { Api } from "../api/types";
import { idbGet, idbPut } from "./idb";

/** The calls whose answers are kept. Each is read-only on the server (none starts a job for a chapter already cut). */
export const VIEWED: ReadonlySet<string> = new Set<keyof Api>(["books", "book", "chapter", "readerContents", "today", "rewards", "practiceScopes", "settings"]);

interface StoredView {
  key: string;
  stored_at: string;
  value: unknown;
}

const keyOf = (method: string, args: unknown[]) => `${method}:${JSON.stringify(args)}`;

export async function putView(method: string, args: unknown[], value: unknown): Promise<void> {
  await idbPut("views", { key: keyOf(method, args), stored_at: new Date().toISOString(), value } satisfies StoredView);
}

const STALE = Symbol("stale");

/** The answer as last seen, marked with when it was stored; undefined if none was. */
export async function getView(method: string, args: unknown[]): Promise<unknown> {
  const v = await idbGet<StoredView>("views", keyOf(method, args));
  if (!v || v.value === null || typeof v.value !== "object") return v?.value;
  Object.defineProperty(v.value, STALE, { value: v.stored_at, enumerable: false });
  return v.value;
}

/** When a page's data was stored, if it is the last-seen copy rather than the server's answer. */
export function staleSince(data: unknown): string | null {
  return data !== null && typeof data === "object" ? ((data as Record<symbol, string>)[STALE] ?? null) : null;
}

/** Store the pages of a book kept for offline reading: the Library, the book, its kept chapters. */
export async function storeViews(bookId: number, chapterIds: number[]): Promise<void> {
  const { serverApi } = await import("../api");
  await Promise.allSettled([serverApi.books(), serverApi.book(bookId), serverApi.today(), ...chapterIds.flatMap((c) => [serverApi.chapter(c), serverApi.readerContents(c)])]);
}
