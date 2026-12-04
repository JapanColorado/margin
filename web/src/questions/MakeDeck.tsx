// Make a deck with Claude and Improve with Claude (Study Reader's deck_maker_dialog.py): what to
// ask for. Either starts a draft, written by a job, and opens its page (Drafts.tsx); nothing
// changes in the learner's cards until the draft is saved there.
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, DraftSourceBook } from "../api";
import { ErrorNote, Modal } from "../components/controls";
import { Term } from "../components/help";
import { plural } from "../lib/format";

const MAX_IMPROVE = 400;

export function MakeDeckDialog({ onClose, parent: startParent = "" }: { onClose: () => void; parent?: string }) {
  const navigate = useNavigate();
  const [description, setDescription] = useState("");
  const [from, setFrom] = useState<"none" | "text" | "book">("none");
  const [material, setMaterial] = useState("");
  const [books, setBooks] = useState<DraftSourceBook[] | null>(null);
  const [book, setBook] = useState<number | null>(null);
  const [chapter, setChapter] = useState<number | null>(null);
  const [section, setSection] = useState<number | null>(null);
  const [parent, setParent] = useState(startParent);
  const [decks, setDecks] = useState<string[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.decks().then((ds) => setDecks(ds.map((d) => d.name)), () => undefined);
  }, []);
  useEffect(() => {
    if (from === "book" && books === null)
      api.draftSources().then(
        (b) => {
          setBooks(b);
          if (b.length && book === null) setBook(b[0].id);
        },
        setError,
      );
  }, [from, books, book]);
  const theBook = books?.find((b) => b.id === book) ?? null;
  const theChapter = theBook?.chapters.find((c) => c.id === chapter) ?? null;
  const ready = description.trim() !== "" || (from === "text" && material.trim() !== "") || (from === "book" && chapter !== null);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const d = await api.createDraft({
        mode: "new",
        description: description.trim(),
        material: from === "text" ? material : "",
        chapter_id: from === "book" && section === null ? chapter : null,
        unit_id: from === "book" ? section : null,
        parent: parent.trim(),
      });
      navigate(`/questions/drafts/${d.id}`);
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  };
  return (
    <Modal title="Make a deck with Claude" onClose={onClose} wide>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) void submit();
        }}
        data-testid="make-deck"
      >
        <p className="muted">
          Claude writes the cards into a draft. You look over each one, keep, change or drop it, and only then are they added. Calculation and multiple-choice cards are <Term k="checked" /> first, and one that fails is marked and left unticked.
        </p>
        <label className="field">
          <span>What do you want to learn?</span>
          <textarea className="input" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="e.g. The main results of chapter 4, with calculations on each; or: Spanish verbs in the past tense" data-testid="make-description" />
        </label>
        <fieldset className="qfieldset">
          <legend className="field-label">Material to draw on (optional)</legend>
          <div className="qradio-row" role="radiogroup">
            {(
              [
                ["none", "None"],
                ["text", "Text I paste"],
                ["book", "A book in the library"],
              ] as const
            ).map(([v, label]) => (
              <label key={v} className="check-row">
                <input type="radio" name="make-from" checked={from === v} onChange={() => setFrom(v)} data-testid={`make-from-${v}`} />
                <span>{label}</span>
              </label>
            ))}
          </div>
          {from === "text" && <textarea className="input" rows={6} value={material} onChange={(e) => setMaterial(e.target.value)} placeholder="Paste a passage, notes or a list" data-testid="make-material" />}
          {from === "book" &&
            (books === null ? (
              <p className="muted small">Loading the library…</p>
            ) : books.length === 0 ? (
              <p className="muted small">There are no books in the library yet.</p>
            ) : (
              <div className="qsource">
                <label className="field">
                  <span>Book</span>
                  <select className="input" value={book ?? ""} onChange={(e) => (setBook(Number(e.target.value)), setChapter(null), setSection(null))} data-testid="make-book">
                    {books.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.title}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>Chapter</span>
                  <select className="input" value={chapter ?? ""} onChange={(e) => (setChapter(e.target.value ? Number(e.target.value) : null), setSection(null))} data-testid="make-chapter">
                    <option value="">Choose a chapter</option>
                    {theBook?.chapters.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.number !== null ? `${c.number}. ` : ""}
                        {c.title}
                      </option>
                    ))}
                  </select>
                </label>
                {theChapter && theChapter.sections.length > 0 && (
                  <label className="field">
                    <span>Section</span>
                    <select className="input" value={section ?? ""} onChange={(e) => setSection(e.target.value ? Number(e.target.value) : null)} data-testid="make-section">
                      <option value="">The whole chapter</option>
                      {theChapter.sections.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.title}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <p className="muted small">The cards are linked to the book, with the section's tag, so they can be practised with it.</p>
              </div>
            ))}
        </fieldset>
        <label className="field">
          <span>Put the deck under (optional)</span>
          <input className="input" list="make-decks" value={parent} onChange={(e) => setParent(e.target.value)} placeholder="Claude names the deck itself" data-testid="make-parent" />
          <datalist id="make-decks">
            {decks.map((d) => (
              <option key={d} value={d} />
            ))}
          </datalist>
        </label>
        {error !== null && <ErrorNote error={error} />}
        <div className="actions">
          <button className="btn btn-primary" type="submit" disabled={!ready || busy} data-testid="make-start">
            {busy ? "Starting…" : "Make the deck"}
          </button>
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function ImproveDialog({ cardIds, onClose }: { cardIds: number[]; onClose: () => void }) {
  const navigate = useNavigate();
  const [instructions, setInstructions] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const tooMany = cardIds.length > MAX_IMPROVE;
  return (
    <Modal title={`Improve ${plural(cardIds.length, "card")} with Claude`} onClose={onClose}>
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            const d = await api.createDraft({ mode: "improve", card_ids: cardIds, instructions: instructions.trim() });
            navigate(`/questions/drafts/${d.id}`);
          } catch (err) {
            setError(err);
            setBusy(false);
          }
        }}
        data-testid="improve"
      >
        <p className="muted">
          Claude proposes a better type for each card (a calculation for a number to work out, a choice between ideas easily confused), splits cards that ask several things, and keeps those that already work. A rewritten card keeps its deck, schedule and past attempts, and a rewrite can be undone from the card.
        </p>
        <label className="field">
          <span>Anything Claude should know (optional)</span>
          <textarea className="input" rows={3} value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="e.g. make them harder; keep the Japanese cards as they are; add a few on the cases they miss" data-testid="improve-instructions" />
        </label>
        {tooMany && <p className="field-error">Improve at most {MAX_IMPROVE} cards at a time: select fewer.</p>}
        {error !== null && <ErrorNote error={error} />}
        <div className="actions">
          <button className="btn btn-primary" type="submit" disabled={busy || tooMany} data-testid="improve-start">
            {busy ? "Starting…" : "Ask Claude"}
          </button>
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Modal>
  );
}
