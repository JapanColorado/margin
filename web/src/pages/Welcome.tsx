// The setup guide (/welcome): checks, a book, a little about the learner, a plan, and the way
// in. A first visit to / is sent here (see App.tsx) until the guide is finished or skipped. The
// server remembers the step and the chosen book, so leaving and coming back resumes it.
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, Book, Health, HealthCheck, Onboarding, OnboardingStep, Plan } from "../api";
import { BookUpload } from "../components/BookUpload";
import { Badge, ErrorNote, Spinner } from "../components/controls";
import { Term } from "../components/help";
import { PlanForm, planChapters } from "../components/PlanForm";
import { chapterList, StarterShelf } from "../components/StarterShelf";
import { PlanForecastLine } from "../components/summary";
import { plural } from "../lib/format";
import { useAsync } from "../lib/hooks";
import { setSettings } from "../lib/settings";
import "../styles/today.css";
import "../styles/welcome.css";

const STEPS: { key: OnboardingStep; label: string; title: string }[] = [
  { key: "setup", label: "Setup", title: "Welcome to Margin" },
  { key: "book", label: "Book", title: "Choose a book" },
  { key: "you", label: "You", title: "About you" },
  { key: "plan", label: "Plan", title: "Plan your time" },
  { key: "start", label: "Start", title: "Ready to start" },
];
const isStep = (s: string | null): s is OnboardingStep => STEPS.some((x) => x.key === s);

export function WelcomePage() {
  const ob = useAsync(() => api.onboarding(), []);
  if (ob.loading && !ob.data) return <Spinner />;
  if (ob.error || !ob.data)
    return (
      <div className="page-narrow" style={{ margin: "0 auto" }}>
        <ErrorNote error={ob.error ?? "The setup guide could not be loaded."} onRetry={ob.reload} />
        <p>
          <Link to="/">Go to the Library</Link>
        </p>
      </div>
    );
  return <Guide initial={ob.data} />;
}

function Guide({ initial }: { initial: Onboarding }) {
  const navigate = useNavigate();
  const books = useAsync(() => api.books(), []);
  const [step, setStep] = useState<OnboardingStep>(isStep(initial.step) ? initial.step : "setup");
  const [bookId, setBookId] = useState<number | null>(initial.book_id);
  // The book as the import or upload returned it, until the list of books has caught up.
  const [picked, setPicked] = useState<Book | null>(null);
  const [aboutSaved, setAboutSaved] = useState(false);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [leaving, setLeaving] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);

  // A book that has since been deleted is no longer chosen.
  const listed = bookId !== null ? (books.data?.find((b) => b.id === bookId) ?? null) : null;
  const book = listed ?? (picked && picked.id === bookId ? picked : null);
  const hasBook = bookId !== null && (!books.data || !!book);
  // The plan and the start need a book; without one the guide stays at "book".
  const current: OnboardingStep = (step === "plan" || step === "start") && !hasBook ? "book" : step;
  const idx = STEPS.findIndex((s) => s.key === current);

  // Where the guide is (the first of these also marks it as started).
  useEffect(() => {
    api.setOnboarding({ step: current }).catch(() => undefined);
  }, [current]);
  // A new step: its heading takes the focus, so a screen reader starts there.
  useEffect(() => {
    if (!moved.current) return;
    window.scrollTo(0, 0);
    heading.current?.focus();
  }, [current]);

  const go = (s: OnboardingStep) => {
    moved.current = true;
    setStep(s);
  };
  const next = () => go(STEPS[Math.min(STEPS.length - 1, idx + 1)].key);
  const back = () => go(STEPS[Math.max(0, idx - 1)].key);

  const choose = (id: number, b?: Book) => {
    setBookId(id);
    setPicked(b ?? null);
    setPlan(null);
    books.reload();
    api.setOnboarding({ book_id: id }).catch(() => undefined);
  };

  // Finishing and skipping both end the guide. If the server does not hear it, the guide simply
  // comes back on the next visit to /, so the learner is not held up by that.
  const finish = async (to: string) => {
    setLeaving(true);
    try {
      await api.setOnboarding({ completed: true });
    } catch {
      /* see above */
    }
    navigate(to);
  };

  return (
    <div className="page-narrow welcome" style={{ margin: "0 auto" }} data-step={current}>
      <ol className="steps welcome-steps" aria-label="Steps of the setup guide">
        {STEPS.map((s, i) => (
          <li key={s.key} className={i < idx ? "is-done" : i === idx ? "is-current" : ""} aria-current={i === idx ? "step" : undefined}>
            {s.label}
          </li>
        ))}
      </ol>
      <div className="page-head welcome-head">
        <div>
          <div className="crumbs">
            Setup guide · step {idx + 1} of {STEPS.length}
          </div>
          <h1 ref={heading} tabIndex={-1}>
            {STEPS[idx].title}
          </h1>
        </div>
        {current !== "start" && (
          <button className="btn btn-ghost btn-small" disabled={leaving} onClick={() => void finish("/")}>
            Skip setup
          </button>
        )}
      </div>

      {current === "setup" && <SetupStep />}
      {current === "book" && <BookStep books={books.data ?? null} chosen={book} onChoose={choose} />}
      {current === "you" && (
        <YouStep
          onSaved={() => {
            setAboutSaved(true);
            next();
          }}
        />
      )}
      {current === "plan" && bookId !== null && <PlanStep bookId={bookId} onSaved={setPlan} />}
      {current === "start" && book && <StartStep book={book} aboutSaved={aboutSaved} plan={plan} busy={leaving} onFinish={(to) => void finish(to)} />}
      {current === "start" && !book && <Spinner />}

      <div className="welcome-nav">
        {idx > 0 && (
          <button className="btn" onClick={back}>
            Back
          </button>
        )}
        {current === "setup" && (
          <button className="btn btn-primary" onClick={next}>
            Continue
          </button>
        )}
        {current === "book" && (
          <>
            <button className="btn btn-primary" disabled={!hasBook} onClick={next}>
              Continue
            </button>
            {!hasBook && <span className="muted small">Choose or add a book to continue.</span>}
          </>
        )}
        {current === "you" && (
          <button className="btn" onClick={next}>
            Skip for now
          </button>
        )}
        {current === "plan" &&
          (plan ? (
            <button className="btn btn-primary" onClick={next}>
              Continue
            </button>
          ) : (
            <button className="btn" onClick={next}>
              Continue without saving
            </button>
          ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- setup

/** Checks whose failure stops real use: what it stops, and what to do about it. */
function fixFor(c: HealthCheck, h: Health): { stops: string; fix: string } | null {
  if (c.ok) return null;
  const name = c.name.toLowerCase();
  const claude = "Needed before Margin can write or grade anything.";
  if (name === "auth" && h.auth_mode === "api_key") return { stops: claude, fix: "Margin is set to use an API key, and ANTHROPIC_API_KEY is not set. Set it in the environment that runs `margin serve`, then restart the server." };
  if (name.includes("claude") || name === "auth")
    return { stops: claude, fix: "Margin reaches Claude through Claude Code. To sign in, run `claude` in a terminal on this machine, type `/login` and sign in with your Claude account, then reload this page." };
  if (name === "node")
    return {
      stops: "Needed before Margin can write questions with drawings.",
      fix: "Install Node 20 or newer (from nodejs.org or your package manager) where `margin serve` can find it, then restart the server. Without it, no drawing Margin writes can be checked, so no question with one reaches you.",
    };
  return null;
}

/** `code` spans in a sentence. */
function Codeish({ text }: { text: string }) {
  return (
    <>
      {text.split(/(`[^`]+`)/).map((part, i) =>
        part.startsWith("`") && part.endsWith("`") ? <code key={i}>{part.slice(1, -1)}</code> : <span key={i}>{part}</span>,
      )}
    </>
  );
}

function SetupStep() {
  const health = useAsync(() => api.health(), []);
  const h = health.data;
  const failed = h ? h.checks.filter((c) => !c.ok) : [];
  const blocking = h ? failed.filter((c) => fixFor(c, h) !== null) : [];
  const plan = h?.auth_mode === "api_key" ? "your API key (billed per token)" : "your Claude plan";
  return (
    <>
      <section className="card welcome-how" aria-labelledby="welcome-how" data-testid="welcome-how">
        <h2 id="welcome-how">How Margin works</h2>
        <ul className="welcome-how-list">
          <li>
            It reads your book and draws a <Term k="map" /> of its <Term k="concept">concepts</Term>.
          </li>
          <li>
            Every question is <Term k="checked" /> before you see it.
          </li>
          <li>
            Each day you can read the next section of your book, and <Term k="practice">practise</Term>: <Term k="review">reviews</Term> of what you learned, and problems on what you have just read.
          </li>
          <li>
            <Term k="unseen_test">Unseen tests</Term> measure what stuck.
          </li>
        </ul>
        <p className="small">
          <Link to="/help">More on how it works</Link>
        </p>
      </section>
      <div className="card" data-testid="welcome-checks">
        <div className="card-head">
          <h2>Check this machine</h2>
          {h && <Badge tone={blocking.length ? "bad" : failed.length ? "warn" : "ok"}>{failed.length === 0 ? "all checks pass" : `${plural(failed.length, "check")} to look at`}</Badge>}
        </div>
        {health.loading && !h ? (
          <Spinner label="Running the checks…" />
        ) : health.error || !h ? (
          <ErrorNote error={health.error ?? "The checks could not be run."} onRetry={health.reload} />
        ) : (
          <>
            <ul className="checks welcome-checks">
              {h.checks.map((c) => {
                const fix = fixFor(c, h);
                return (
                  <li key={c.name} data-check={c.name} data-ok={c.ok ? "true" : "false"}>
                    <span className={c.ok ? "check-ok" : "check-bad"} aria-hidden="true">
                      {c.ok ? "✓" : "✗"}
                    </span>
                    <span>
                      {c.name}
                      <span className="visually-hidden">{c.ok ? ": passes" : ": does not pass"}</span>
                    </span>
                    <span className="muted">
                      <Codeish text={c.detail} />
                    </span>
                    {fix && (
                      <div className="check-fix" data-testid="check-fix">
                        <b>{fix.stops}</b> <Codeish text={fix.fix} />
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            {failed.length > 0 && blocking.length === 0 && <p className="muted small">Nothing here stops you from studying. Settings has these checks too.</p>}
          </>
        )}
      </div>
      <p>
        A starter textbook can be studied right away: its concept map, practice problems and unseen tests are already written and checked. The questions inside the reading are written on your machine as each chapter comes up, before you reach it. Anything new that Margin writes, for a book you add or for more of a starter, uses {plan}.
      </p>
      <p className="muted small">You can carry on whatever the checks say, and come back to them in Settings.</p>
    </>
  );
}

// ---------------------------------------------------------------- book

function BookStep({ books, chosen, onChoose }: { books: Book[] | null; chosen: Book | null; onChoose: (id: number, book?: Book) => void }) {
  const starters = useAsync(() => api.starters(), []);
  const starterBooks = new Set((starters.data ?? []).map((s) => s.book_id).filter((id): id is number => id !== null));
  // Books of one's own (a starter already in the library is chosen from its card).
  const own = (books ?? []).filter((b) => !starterBooks.has(b.id));
  return (
    <>
      <p className="welcome-lead">Pick what to study first. Other books can be added from the Library at any time.</p>
      {chosen && (
        <div className="note note-ok" role="status" data-testid="welcome-chosen">
          <span>
            Chosen: <b>{chosen.title}</b>
          </span>
        </div>
      )}

      <section className="section" aria-labelledby="welcome-starters">
        <h2 id="welcome-starters">Starter textbooks</h2>
        <p className="muted small">Free textbooks that come with their concept map, practice problems and unseen tests, so you can start straight away.</p>
        {starters.loading && !starters.data ? (
          <Spinner />
        ) : starters.error ? (
          <ErrorNote error={starters.error} onRetry={starters.reload} />
        ) : (
          <StarterShelf
            starters={starters.data ?? []}
            chosenBookId={chosen?.id ?? null}
            onChoose={onChoose}
            onImported={(r) => {
              onChoose(r.book.id, r.book);
              starters.reload();
            }}
          />
        )}
      </section>

      <section className="section" aria-labelledby="welcome-own">
        <h2 id="welcome-own">Or upload your own</h2>
        <p className="muted small">A PDF or EPUB of your own. Margin then maps its concepts and prepares its chapters, which uses your Claude plan and takes a while.</p>
        <BookUpload title="Add a textbook" primary={false} onUploaded={(b) => onChoose(b.id, b)} />
        {own.length > 0 && (
          <div className="welcome-own" role="radiogroup" aria-label="Books already in your library">
            <h3>Already in your library</h3>
            {own.map((b) => (
              <label key={b.id} className="check-row">
                <input type="radio" name="welcome-book" checked={chosen?.id === b.id} onChange={() => onChoose(b.id, b)} />
                <span>
                  {b.title}
                  <span className="muted small"> · {plural(b.chapters.length, "chapter")}</span>
                </span>
              </label>
            ))}
          </div>
        )}
      </section>
    </>
  );
}

// ---------------------------------------------------------------- about you

function YouStep({ onSaved }: { onSaved: () => void }) {
  const settings = useAsync(() => api.settings(), []);
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const value = text ?? settings.data?.interests ?? "";
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      setSettings(await api.saveSettings({ interests: value }));
      onSaved();
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  };
  return (
    <>
      <p className="welcome-lead">
        Optional. <Term k="apply">Missions</Term>, which ask you to use an idea outside the textbook, are set in your own work and interests, so a few lines about you make them yours.
      </p>
      {settings.loading && !settings.data ? (
        <Spinner />
      ) : settings.error ? (
        <ErrorNote error={settings.error} onRetry={settings.reload} />
      ) : (
        <div className="card">
          <label className="field">
            <span>
              Your <Term k="interests" />
            </span>
            <textarea className="input" rows={4} maxLength={2000} value={value} placeholder="For example: I work in hospital logistics, and I follow football and cooking." data-testid="welcome-interests" onChange={(e) => setText(e.target.value)} />
          </label>
          {error ? <ErrorNote error={error} /> : null}
          <div className="actions">
            <button className="btn btn-primary" disabled={busy} onClick={() => void save()} data-testid="welcome-interests-save">
              Save and continue
            </button>
          </div>
        </div>
      )}
      <p className="muted small">
        You can change this later in <Link to="/settings">Settings</Link>.
      </p>
    </>
  );
}

// ---------------------------------------------------------------- plan

function PlanStep({ bookId, onSaved }: { bookId: number; onSaved: (p: Plan) => void }) {
  const book = useAsync(() => api.book(bookId), [bookId]);
  const plan = useAsync(() => api.plan(bookId), [bookId]);
  if ((book.loading && !book.data) || (plan.loading && !plan.data)) return <Spinner />;
  if (book.error || !book.data) return <ErrorNote error={book.error ?? "Book not found"} onRetry={book.reload} />;
  if (plan.error || !plan.data) return <ErrorNote error={plan.error ?? "Plan not found"} onRetry={plan.reload} />;
  const offered = offeredChapters(book.data);
  return (
    <>
      <p className="welcome-lead">
        How much time you give <b>{book.data.title}</b>, and what to aim for. You can change all of it later from Today.
        {plan.data.is_default && offered && <> The goal starts with the chapters {offered.why}.</>}
      </p>
      <PlanForm key={bookId} bookId={bookId} chapters={planChapters(book.data)} initial={plan.data} defaultChapterIds={offered?.ids} onSaved={onSaved} todayLink={false} forecastAfterSave />
    </>
  );
}

/** The chapters with study material ready; failing that, the mapped ones (when not all are). */
function offeredChapters(book: Book): { ids: number[]; why: string } | null {
  const study = book.chapters.filter((c) => !c.matter);
  const ready = study.filter((c) => c.stage0.status === "ready" && c.condition !== "baseline");
  if (ready.length) return { ids: ready.map((c) => c.id), why: "that are ready to study" };
  const mapped = study.filter((c) => c.graph.status === "ready" && c.graph.n_nodes > 0);
  if (mapped.length && mapped.length < study.length) return { ids: mapped.map((c) => c.id), why: "that are on the concept map" };
  return null;
}

// ---------------------------------------------------------------- start

function StartStep({ book, aboutSaved, plan, busy, onFinish }: { book: Book; aboutSaved: boolean; plan: Plan | null; busy: boolean; onFinish: (to: string) => void }) {
  const loaded = useAsync(() => (plan ? Promise.resolve(plan) : api.plan(book.id)), [book.id, plan]);
  const p = loaded.data;
  const ready = book.chapters.filter((c) => c.stage0.status === "ready" && c.condition !== "baseline");
  const mapped = book.graph.status === "ready";
  const diagnostic = book.diagnostic_bank.n_items > 0;
  const goal = p ? (p.goal_chapter_ids.length === 0 && p.goal_node_ids.length === 0 ? "the whole book" : plural(p.goal_chapter_ids.length, "chapter")) : null;
  return (
    <>
      <div className="card" data-testid="welcome-summary">
        <h2>What is set up</h2>
        <dl className="kv kv-stack">
          <dt>Book</dt>
          <dd>
            <b>{book.title}</b>
            {book.author ? ` · ${book.author}` : ""}
          </dd>
          <dt>Ready to study</dt>
          <dd>
            {ready.length
              ? capitalise(chapterList(ready.map((c) => ({ number: c.number, title: c.title }))))
              : mapped
                ? "Nothing yet. The first chapter is prepared when you ask for it on Today."
                : "Nothing yet. Map the book’s concepts from the Library first; that uses your Claude plan."}
          </dd>
          <dt>
            <Term k="placement">Placement quiz</Term>
          </dt>
          <dd data-testid="welcome-placement">
            {diagnostic
              ? book.diagnostic_bank.taken
                ? "Taken."
                : "Ready, and optional: take it below before you start reading, or skip it."
              : "Not yet. Its questions are written with each chapter you prepare, and the book’s card in the Library offers the quiz once the first chapter is ready."}
          </dd>
          <dt>Plan</dt>
          <dd>
            {p ? (
              <>
                {p.daily_minutes} min a day, {plural(p.days_per_week, "day")} a week, {goal}
                {p.is_default ? " (the default plan)" : ""}
                <PlanForecastLine forecast={p.forecast} examDate={p.exam_date} />
              </>
            ) : loaded.error ? (
              "Could not be loaded."
            ) : (
              "…"
            )}
          </dd>
          <dt>Interests</dt>
          <dd>{aboutSaved ? "Saved." : "Skipped. Add them in Settings whenever you like."}</dd>
        </dl>
      </div>

      <h2>Your first day</h2>
      <p>
        Today has two doors. <b>Continue reading</b> opens the next section of the book, in the author's own words, with questions between its paragraphs (<Term k="read_book">reading the book</Term>). <b>Start practice</b> asks
        one question at a time on what you have read; from the next day on, <Term k="review">reviews</Term> of what you have learned come first.
      </p>
      <div className="actions welcome-go">
        <button className="btn btn-primary btn-large" disabled={busy} onClick={() => onFinish("/today")}>
          Open Today
        </button>
      </div>
      {(diagnostic || mapped) && (
        <div className="entries welcome-entries">
          {diagnostic && (
            <button className="entry" disabled={busy} onClick={() => onFinish(`/books/${book.id}/diagnostic`)}>
              <span className="entry-title">Take the placement quiz</span>
              <span className="entry-text">A short quiz that finds what you already know, so you are not taught it again.</span>
            </button>
          )}
          {mapped && (
            <button className="entry" disabled={busy} onClick={() => onFinish(`/books/${book.id}/graph`)}>
              <span className="entry-title">Open the concept map</span>
              <span className="entry-text">The book’s concepts and what each one needs first.</span>
            </button>
          )}
        </div>
      )}
      <p className="muted small">
        Margin can also be installed on your phone as an app: see “On your phone” in the README, and <Link to="/settings">Settings</Link> for notifications on that device.
      </p>
    </>
  );
}

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
