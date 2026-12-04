// Migrate from Anki (/questions/anki): a collection, a collection package or a deck package is
// sent in pieces (Cloudflare refuses a request over 100 MB; a failed piece is tried again, and an
// interrupted upload carries on from what the server has when the same file is chosen again),
// read into a list of its decks, the decks picked with the options Study Reader's dialog offered,
// brought over by a job the page follows, and reported in plain sentences. Earlier imports are
// listed below, to open again or forget (docs/api.md, "Questions: migrating from Anki").
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { AnkiDeckSummary, AnkiImport, AnkiImportOptions, AnkiReport, AnkiSummary, api, ApiError } from "../api";
import { ErrorNote, Meter, Spinner } from "../components/controls";
import { Hint, MoreDetails, ScreenIntro, Term } from "../components/help";
import { errText, fmtDate, plural } from "../lib/format";
import { AsyncState, useAsync, useInterval } from "../lib/hooks";
import "../styles/anki.css";

const FILES = /\.(colpkg|apkg|anki2|anki21)$/i;
const NOT_ANKI = "That isn't an Anki file: choose a .colpkg, an .apkg or a collection.anki2.";
const DEFAULT_CHUNK = 16 * 1024 * 1024;
const CHUNK_KEY = "margin.anki.chunk"; // the piece size the server gave, for an upload carried on later
const TRIES = 4; // tries per piece before the upload stops

type Phase = "pick" | "uploading" | "reading" | "ready" | "importing" | "done" | "error";

const MiB = 1024 * 1024;
const mb = (n: number) => (n >= 10 * MiB ? String(Math.round(n / MiB)) : (n / MiB).toFixed(1));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const depth = (name: string) => name.split("::").length - 1;
const leaf = (name: string) => name.split("::").pop() ?? name;
const fresh = (d: AnkiDeckSummary) => Math.max(d.cards - d.already, 0);

function chunkSize(): number {
  try {
    return Number(window.localStorage.getItem(CHUNK_KEY)) || DEFAULT_CHUNK;
  } catch {
    return DEFAULT_CHUNK;
  }
}

function phaseOf(imp: AnkiImport): Phase {
  return imp.status === "ready" ? "ready" : imp.status === "importing" ? "importing" : imp.status === "done" ? "done" : imp.status === "error" ? "error" : "pick";
}

/** The search that finds what an import brought over: the parent deck if one was given, else its outermost decks. */
export function importedSearch(summary: AnkiSummary, options: AnkiImportOptions): string {
  // The whole term quoted ("deck:A::B"): the search reads it as one word, spaces and all.
  const term = (name: string) => `"deck:${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const parent = options.parent.trim();
  if (parent) return term(parent);
  const chosen = summary.decks.filter((d) => options.decks.includes(d.id));
  const roots = chosen.filter((d) => !chosen.some((p) => d.name.startsWith(p.name + "::")));
  return roots.map((d) => term(d.name)).join(" OR ");
}

export function AnkiImportPage() {
  const [phase, setPhase] = useState<Phase>("pick");
  const [imp, setImp] = useState<AnkiImport | null>(null);
  const [sent, setSent] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [resumable, setResumable] = useState(false);
  const [over, setOver] = useState(false);
  const file = useRef<File | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const live = useRef(true);
  const earlier = useAsync(() => api.ankiImports(), []);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const reset = () => {
    setPhase("pick");
    setImp(null);
    setSent(0);
    setError(null);
    setResumable(false);
    file.current = null;
    if (input.current) input.current.value = "";
    earlier.reload();
  };

  const failed = (e: unknown, canResume: boolean) => {
    if (!live.current) return;
    setError(errText(e));
    setResumable(canResume);
    setPhase("error");
    earlier.reload();
  };

  /** Send the file from what the server has, piece by piece, then have it read. */
  const send = async (f: File, current: AnkiImport, chunk: number) => {
    setImp(current);
    setError(null);
    setPhase("uploading");
    let offset = current.received;
    let misses = 0;
    setSent(offset);
    while (offset < f.size) {
      if (!live.current) return; // left the page: choosing the file again carries on
      try {
        offset = (await api.sendAnkiChunk(current.id, offset, f.slice(offset, Math.min(offset + chunk, f.size)))).received;
        misses = 0;
        setSent(offset);
      } catch (e) {
        misses += 1;
        if ((e instanceof ApiError && [404, 413, 422].includes(e.status)) || misses >= TRIES) return failed(e, !(e instanceof ApiError && e.status === 404));
        await sleep(700 * misses);
        try {
          offset = (await api.ankiImport(current.id)).received; // carry on from what arrived
        } catch {
          // keep the offset: the next try asks again
        }
      }
    }
    if (!live.current) return;
    setPhase("reading");
    try {
      const read = await api.finishAnkiImport(current.id);
      if (!live.current) return;
      setImp(read);
      setPhase("ready");
      earlier.reload();
    } catch (e) {
      failed(e, false);
    }
  };

  const choose = async (f: File | undefined) => {
    if (!f) return;
    setError(null);
    if (!FILES.test(f.name)) {
      setError(NOT_ANKI);
      if (input.current) input.current.value = "";
      return;
    }
    file.current = f;
    try {
      // The same file, partly sent before: carry on where it stopped.
      const list = await api.ankiImports().catch(() => [] as AnkiImport[]);
      const unfinished = list.find((m) => m.status === "uploading" && m.filename === f.name && m.size === f.size);
      if (unfinished) return await send(f, unfinished, chunkSize());
      const made = await api.createAnkiImport({ filename: f.name, size: f.size });
      const chunk = made.chunk_bytes ?? DEFAULT_CHUNK;
      try {
        window.localStorage.setItem(CHUNK_KEY, String(chunk));
      } catch {
        // the default is used next time
      }
      await send(f, made, chunk);
    } catch (e) {
      if (!live.current) return;
      setError(errText(e));
      setPhase("pick");
    }
  };

  const open = (m: AnkiImport) => {
    setImp(m);
    setError(m.error);
    setResumable(false);
    setPhase(phaseOf(m));
    window.scrollTo({ top: 0 });
  };

  // An import being brought over: follow it.
  useInterval(
    () => {
      if (!imp) return;
      api.ankiImport(imp.id).then(
        (m) => {
          if (!live.current || m.id !== imp.id) return;
          setImp(m);
          if (m.status !== "importing") {
            setError(m.error);
            setPhase(phaseOf(m));
            earlier.reload();
          }
        },
        () => undefined, // a missed poll: the next one asks again
      );
    },
    1000,
    phase === "importing",
  );

  return (
    <div className="anki-page" data-testid="anki-page">
      <div className="crumbs">
        <Link to="/questions" data-testid="anki-back">
          Back to Questions
        </Link>
      </div>
      <div className="page-head">
        <div>
          <h1>Migrate from Anki</h1>
        </div>
      </div>
      <ScreenIntro id="anki" title="Bring your Anki decks over">
        <p>
          Your Anki <Term k="deck">decks</Term> become decks here and their notes become <Term k="card">cards</Term>, with their tags, images, schedules and past attempts. Anki itself isn&apos;t changed: delete or suspend the decks there yourself once you are happy. Importing the
          same decks again skips the cards already here.
        </p>
        <p>
          In Anki, use File &gt; Export. An <b>Anki Collection Package</b> (.colpkg) holds everything; a <b>deck package</b> (.apkg) holds one deck and the decks under it. The collection.anki2 file in Anki&apos;s profile folder works too, but it holds no images.
        </p>
      </ScreenIntro>

      {phase === "pick" && (
        <div
          className={`dropzone anki-drop${over ? " is-over" : ""}`}
          data-testid="anki-pick"
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            void choose(e.dataTransfer.files[0]);
          }}
        >
          <div className="anki-drop-text">
            <b>Choose an Anki file</b>
            <div className="muted small">A .colpkg, an .apkg or a collection.anki2, of any size. It is sent in pieces; if sending stops, choose the same file again to carry on where it stopped.</div>
            {error && (
              <div className="field-error" role="alert" data-testid="anki-pick-error">
                {error}
              </div>
            )}
          </div>
          <div className="dropzone-actions">
            <input ref={input} type="file" accept=".colpkg,.apkg,.anki2,.anki21" hidden aria-label="Choose an Anki file" data-testid="anki-file" onChange={(e) => void choose(e.target.files?.[0])} />
            <button type="button" className="btn btn-primary" onClick={() => input.current?.click()}>
              Choose file
            </button>
          </div>
        </div>
      )}

      {phase === "uploading" && imp && (
        <div className="card stack" data-testid="anki-uploading">
          <b className="anki-filename">Sending {imp.filename}</b>
          <Meter value={sent} max={imp.size} />
          <div className="muted small" role="status" data-testid="anki-sent">
            {mb(sent)} of {mb(imp.size)} MB sent
          </div>
        </div>
      )}

      {phase === "reading" && imp && (
        <div className="card" data-testid="anki-reading">
          <Spinner label={`Reading ${imp.filename}…`} />
        </div>
      )}

      {phase === "ready" && imp?.summary && (
        <DeckChoice
          imp={imp}
          onStarted={(m) => {
            setImp(m);
            setPhase("importing");
            earlier.reload();
          }}
          onOther={async () => {
            await api.deleteAnkiImport(imp.id).catch(() => undefined);
            reset();
          }}
        />
      )}

      {phase === "importing" && imp && (
        <div className="card stack" data-testid="anki-importing">
          <b>Bringing the cards over</b>
          <Meter value={imp.job?.progress.done ?? 0} max={imp.job?.progress.total || 1} />
          <div className="muted small" role="status">
            {imp.job?.progress.detail ?? "Starting…"}
          </div>
          <div className="muted small">You can leave this page: the import carries on, and its report waits here under Earlier imports.</div>
        </div>
      )}

      {phase === "done" && imp?.report && (
        <div className="card stack" data-testid="anki-report">
          <h2 className="anki-filename">Brought over from {imp.filename}</h2>
          <Report report={imp.report} />
          <div className="actions">
            {imp.summary && imp.options && imp.report.cards + imp.report.already + imp.report.from_study_reader > 0 && (
              <Link className="btn btn-primary" to={`/questions?q=${encodeURIComponent(importedSearch(imp.summary, imp.options))}`} data-testid="anki-show">
                Open these decks in Questions
              </Link>
            )}
            <button type="button" className="btn" onClick={reset} data-testid="anki-another">
              Import another file
            </button>
          </div>
        </div>
      )}

      {phase === "error" && (
        <div className="card stack" data-testid="anki-error">
          <div className="note note-bad" role="alert">
            <span>{error ?? "The file couldn't be read."}</span>
          </div>
          <div className="actions">
            {resumable && file.current && imp && (
              <button type="button" className="btn btn-primary" onClick={() => file.current && void send(file.current, { ...imp, received: sent }, chunkSize())} data-testid="anki-resume">
                Carry on sending
              </button>
            )}
            <button type="button" className={resumable ? "btn" : "btn btn-primary"} onClick={reset} data-testid="anki-retry">
              Try another file
            </button>
          </div>
        </div>
      )}

      <Earlier list={earlier} current={phase === "pick" ? null : (imp?.id ?? null)} onOpen={open} />
    </div>
  );
}

/** The file's decks to pick from, and the options; "Bring N cards over" starts the import. */
function DeckChoice({ imp, onStarted, onOther }: { imp: AnkiImport; onStarted: (m: AnkiImport) => void; onOther: () => void }) {
  const summary = imp.summary!;
  const decks = summary.decks;
  // Ticked unless every card of the deck is here already.
  const [ticked, setTicked] = useState<Set<number>>(() => new Set(decks.filter((d) => fresh(d) > 0).map((d) => d.id)));
  const [history, setHistory] = useState(true);
  const [fsrs, setFsrs] = useState(false);
  const [parent, setParent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const chosen = decks.filter((d) => ticked.has(d.id));
  const cards = chosen.reduce((n, d) => n + fresh(d), 0);
  const here = chosen.reduce((n, d) => n + d.already, 0);

  // A deck's subdecks go with it.
  const toggle = (d: AnkiDeckSummary, on: boolean) => {
    const next = new Set(ticked);
    for (const x of decks) if (x.id === d.id || x.name.startsWith(d.name + "::")) (on ? next.add(x.id) : next.delete(x.id));
    setTicked(next);
  };

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      onStarted(await api.startAnkiImport(imp.id, { decks: chosen.map((d) => d.id), history, fsrs: summary.fsrs && fsrs, parent: parent.trim() }));
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  };

  return (
    <div className="card stack" data-testid="anki-decks">
      <div>
        <h2 className="anki-filename">The decks in {imp.filename}</h2>
        <p className="muted small">
          {plural(summary.cards, "card")} from {plural(summary.notes, "note")}, with {plural(summary.reviews, "past attempt")}
          {summary.format === "collection" ? " and no images (a collection file holds none)" : ` and ${plural(summary.media, "image")}`}. A deck brings its own cards; ticking it ticks the decks under it too.
        </p>
      </div>
      <div className="row anki-picks">
        <button type="button" className="btn btn-small" onClick={() => setTicked(new Set(decks.map((d) => d.id)))}>
          Select all
        </button>
        <button type="button" className="btn btn-small" onClick={() => setTicked(new Set())}>
          Select none
        </button>
        <span className="muted small" data-testid="anki-picked">
          {plural(chosen.length, "deck")} picked{here ? `; ${here} of their cards are here already` : ""}
        </span>
      </div>
      <ul className="anki-decks" aria-label="Decks">
        {decks.map((d) => (
          <li key={d.id} style={{ paddingLeft: `${depth(d.name) * 24}px` }}>
            <label className="check-row anki-deck" title={d.name + (d.note_types.length ? `\nNote types: ${d.note_types.join(", ")}` : "")} data-deck={d.id}>
              <input type="checkbox" checked={ticked.has(d.id)} onChange={(e) => toggle(d, e.target.checked)} />
              <span className="anki-deck-name">{leaf(d.name)}</span>
              <span className="anki-deck-count muted small">
                {plural(d.cards, "card")}
                {d.already ? <span className={d.already >= d.cards ? "anki-all-here" : undefined}> · {d.already >= d.cards ? "all here already" : `${d.already} here already`}</span> : null}
              </span>
            </label>
          </li>
        ))}
      </ul>
      <div className="anki-options">
        <label className="check-row">
          <input type="checkbox" checked={history} onChange={(e) => setHistory(e.target.checked)} data-testid="anki-history" />
          <span>Keep each card&apos;s schedule and past attempts</span>
        </label>
        {!history && <div className="field-hint anki-option-hint">Without them every card comes in new, as if never practised.</div>}
        {summary.fsrs && (
          <div className="anki-fsrs">
            <label className="check-row">
              <input type="checkbox" checked={fsrs} onChange={(e) => setFsrs(e.target.checked)} data-testid="anki-fsrs" />
              <span>Use Anki&apos;s FSRS parameters and desired retention</span>
            </label>
            <Hint
              text="Margin schedules cards with FSRS, as Anki does. Ticked, the parameters Anki fitted to your reviews replace the ones Margin uses for every card here, and Anki's desired retention replaces Margin's. Leave it off to keep Margin's own."
              label="What do Anki's FSRS parameters change?"
            />
          </div>
        )}
        <label className="field anki-parent">
          <span>Put the decks under (optional)</span>
          <input className="input" value={parent} placeholder="For example Anki; otherwise they keep their names" onChange={(e) => setParent(e.target.value)} data-testid="anki-parent" />
        </label>
      </div>
      {error !== null && <ErrorNote error={error} />}
      <div className="actions">
        <button type="button" className="btn btn-primary" disabled={busy || !chosen.length} onClick={() => void start()} data-testid="anki-start">
          {busy ? "Starting…" : `Bring ${plural(cards, "card")} over`}
        </button>
        <button type="button" className="btn btn-ghost" disabled={busy} onClick={onOther} data-testid="anki-other">
          Use another file
        </button>
      </div>
    </div>
  );
}

/** What an import brought over and what it left out, in sentences (after Study Reader's summary). */
function Report({ report: r }: { report: AnkiReport }) {
  const here = r.already + r.from_study_reader;
  const types = Object.entries(r.fallback_types);
  const shownMissing = r.missing_media.slice(0, 10);
  const moreMissing = r.missing_media_count - shownMissing.length;
  const moreErrors = r.error_count - r.errors.length;
  const withWhat = [r.reviews ? plural(r.reviews, "past attempt") : "", r.media_copied ? plural(r.media_copied, "image") : ""].filter(Boolean);
  return (
    <div className="anki-report">
      <p data-testid="anki-made">
        Made {plural(r.cards, "card")} from {plural(r.notes, "Anki note")}
        {withWhat.length ? `, with ${withWhat.join(" and ")}` : ""}
        {r.decks ? `, in ${plural(r.decks, "new deck")}` : ""}.{r.media_present ? ` ${plural(r.media_present, "other image")} ${r.media_present === 1 ? "was" : "were"} here already.` : ""}
      </p>
      {here > 0 && (
        <p data-testid="anki-already">
          {plural(here, "card")} {here === 1 ? "was" : "were"} here already and left as {here === 1 ? "it was" : "they were"}
          {r.from_study_reader ? ` (${r.from_study_reader} of them came from Anki through Study Reader)` : ""}.
        </p>
      )}
      {r.kept_anki_due > 0 && (
        <p>
          {plural(r.kept_anki_due, "learned card")} kept the due date Anki gave {r.kept_anki_due === 1 ? "it" : "them"}, where replaying the past attempts gave another day.
        </p>
      )}
      {r.schedule_only > 0 && (
        <p>
          {plural(r.schedule_only, "card")} learned in Anki without past attempts on record {r.schedule_only === 1 ? "keeps" : "keep"} Anki&apos;s schedule as it was.
        </p>
      )}
      {r.parameters && (
        <p data-testid="anki-fsrs-used">
          Using Anki&apos;s FSRS parameters{r.retention ? ` and its desired retention of ${Math.round(r.retention * 100)}%` : ""}.
        </p>
      )}
      {types.length > 0 && (
        <p data-testid="anki-fallback">
          Notes of these types were brought over as plain cards, the first field on the front and the rest on the back: {types.map(([name, n]) => `${name} (${plural(n, "note")})`).join(", ")}.
        </p>
      )}
      {r.sounds > 0 && (
        <p>
          {plural(r.sounds, "sound")} can&apos;t be played here: the cards show {r.sounds === 1 ? "its file name" : "their file names"} as text.
        </p>
      )}
      {r.missing_media_count > 0 && (
        <div className="anki-report-part">
          <p>
            {plural(r.missing_media_count, "image")} the cards show {r.missing_media_count === 1 ? "wasn't" : "weren't"} in the file.
          </p>
          {shownMissing.length > 0 && (
            <MoreDetails label="The missing images" testid="anki-missing">
              <ul className="anki-list">
                {shownMissing.map((m) => (
                  <li key={m}>{m}</li>
                ))}
              </ul>
              {moreMissing > 0 && <div className="muted small">and {moreMissing} more</div>}
            </MoreDetails>
          )}
        </div>
      )}
      {r.skipped > 0 && (
        <div className="anki-report-part">
          <p data-testid="anki-skipped">
            {plural(r.skipped, "card")} couldn&apos;t be brought over.
          </p>
          {r.errors.length > 0 && (
            <MoreDetails label="Why" testid="anki-errors">
              <ul className="anki-list">
                {r.errors.map((m, i) => (
                  <li key={i}>{m}</li>
                ))}
              </ul>
              {moreErrors > 0 && <div className="muted small">and {moreErrors} more</div>}
            </MoreDetails>
          )}
        </div>
      )}
      {r.hints.map((h) => (
        <div className="note note-info" key={h} data-testid="anki-hint">
          <span>{h}</span>
        </div>
      ))}
    </div>
  );
}

const STATUS_WORDS: Record<AnkiImport["status"], string> = {
  uploading: "not all sent: choose the same file to carry on",
  ready: "read, not brought over yet",
  importing: "being brought over",
  done: "brought over",
  error: "failed",
};

/** Earlier uploads: open one again (its decks, its progress or its report), or forget it. */
function Earlier({ list, current, onOpen }: { list: AsyncState<AnkiImport[]>; current: number | null; onOpen: (m: AnkiImport) => void }) {
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const rows = (list.data ?? []).filter((m) => m.id !== current);
  if (!rows.length) return null;
  const forget = async (m: AnkiImport) => {
    setBusy(m.id);
    setError(null);
    try {
      await api.deleteAnkiImport(m.id);
      list.reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="card anki-earlier" data-testid="anki-earlier">
      <h2>Earlier imports</h2>
      <ul className="anki-earlier-list">
        {rows.map((m) => (
          <li key={m.id} data-import={m.id}>
            <div className="anki-earlier-what">
              <b className="anki-filename">{m.filename}</b>
              <span className="muted small">
                {fmtDate(m.created_at)} · {STATUS_WORDS[m.status]}
                {m.status === "done" && m.report ? `, ${plural(m.report.cards, "card")}` : ""}
              </span>
            </div>
            <div className="anki-earlier-actions">
              {m.status !== "uploading" && (
                <button type="button" className="btn btn-small" onClick={() => onOpen(m)}>
                  {m.status === "done" ? "Report" : "Open"}
                </button>
              )}
              <button type="button" className="btn btn-small btn-ghost" disabled={busy === m.id || m.status === "importing"} onClick={() => void forget(m)} data-testid="anki-forget">
                Forget
              </button>
            </div>
          </li>
        ))}
      </ul>
      {error && <div className="field-error">{error}</div>}
      <p className="muted small">Forgetting an import deletes its file from the server. The cards it brought over stay.</p>
    </section>
  );
}
