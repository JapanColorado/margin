// The book's own figures a question names (ItemView.book_figures), shown with it: each one's
// picture, cut from the page as the Reader shows it, under its label. A picture that cannot be
// fetched (offline, one not kept with the batch) leaves the label and a short note.
import { useState } from "react";
import { api, BookFigureRef } from "../api";

export function BookFigures({ figures }: { figures: BookFigureRef[] | undefined }) {
  if (!figures?.length) return null;
  return (
    <>
      {figures.map((f) => (
        <BookFigure key={`${f.unit_id}-${f.block}`} figure={f} />
      ))}
    </>
  );
}

function BookFigure({ figure }: { figure: BookFigureRef }) {
  const [failed, setFailed] = useState(false);
  return (
    <figure className={`book-figure${failed ? " is-missing" : ""}`} data-testid="book-figure">
      {failed ? (
        <p className="book-figure-missing">{typeof navigator !== "undefined" && navigator.onLine === false ? "Picture not available offline" : "Picture could not be loaded"}</p>
      ) : (
        <img src={api.readerFigureUrl(figure.unit_id, figure.block)} alt={figure.label} onError={() => setFailed(true)} />
      )}
      <figcaption>{figure.label}</figcaption>
    </figure>
  );
}
