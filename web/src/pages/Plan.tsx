// The plan for one book: what to learn (the whole book or chosen chapters), how many minutes
// on how many days, and an optional exam date. The forecast is the server's.
import { useEffect } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../api";
import { ErrorNote, Spinner } from "../components/controls";
import { ScreenIntro } from "../components/help";
import { PlanForm, planChapters } from "../components/PlanForm";
import { rememberBook } from "../lib/book";
import { useAsync } from "../lib/hooks";

export function PlanPage() {
  const bookId = Number(useParams().id);
  const book = useAsync(() => api.book(bookId), [bookId]);
  const loaded = useAsync(() => api.plan(bookId), [bookId]);
  useEffect(() => rememberBook(bookId), [bookId]);

  if ((book.loading && !book.data) || (loaded.loading && !loaded.data)) return <Spinner />;
  if (book.error || !book.data) return <ErrorNote error={book.error ?? "Book not found"} onRetry={book.reload} />;
  if (loaded.error || !loaded.data) return <ErrorNote error={loaded.error ?? "Plan not found"} onRetry={loaded.reload} />;

  return (
    <div className="page-narrow" style={{ margin: "0 auto" }}>
      <div className="crumbs">
        <Link to="/">Library</Link> / <Link to={`/books/${bookId}/today`}>{book.data.title}</Link>
      </div>
      <div className="page-head">
        <div>
          <h1>Plan</h1>
        </div>
      </div>
      <ScreenIntro id="plan" title="Your plan" help="plan">
        <p>Choose what you want to learn and how much time you can give it. Each day's session is sized to fit, and the finish date below follows from your own pace so far.</p>
        <p>Changing the plan never loses anything: a missed day or a smaller goal is simply planned around.</p>
      </ScreenIntro>
      <PlanForm key={bookId} bookId={bookId} chapters={planChapters(book.data)} initial={loaded.data} />
    </div>
  );
}
