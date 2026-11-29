// The book the learner last worked in: the bare /today and /progress routes go there.
const KEY = "crucible.lastBook";

export function rememberBook(bookId: number): void {
  try {
    localStorage.setItem(KEY, String(bookId));
  } catch {
    /* private mode: the redirect simply asks which book */
  }
}

export function lastBook(): number | null {
  try {
    const v = Number(localStorage.getItem(KEY));
    return Number.isInteger(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}
