// The book the learner last worked in: Today and the Reader entry start from it.
const KEY = "margin.lastBook";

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
