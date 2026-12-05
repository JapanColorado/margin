// The Reader's read-aloud (the player is readAloud.ts): a Read aloud button under the title, and
// while reading, a bar at the foot of the screen (play and pause, the sentence before and after,
// the speed, Skip silence, close), the sentence and the word being read highlighted in the book's
// text (the CSS Custom Highlight API, so the text is never rewritten), and the page kept on the
// sentence. Tapping a sentence of the text while reading reads from there.
import { useEffect, useMemo, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { type NarrationSentence, type ReaderTextBlock, type ReaderUnit } from "../api";
import { indexBlocks, reduce } from "../chat/text";
import { jumpTo, openingUnit, pause, readState, readUnit, resume, setReadNavigate, setSkip, setSpeed, skipSentence, stopReading, useReadAloud } from "./readAloud";
import "../styles/readaloud.css";

/** The Read aloud button, for the row under the section's title; gone while this unit is being read. */
export function ReadAloudButton({ unit }: { unit: ReaderUnit }) {
  const st = useReadAloud();
  if (st.phase !== "idle" && st.unit?.id === unit.id) return null;
  return (
    <button type="button" className="btn btn-small btn-ghost read-aloud-btn" onClick={() => void readUnit(unit)} data-testid="read-aloud">
      <SpeakerIcon /> Read aloud
    </button>
  );
}

/** Everything else while this unit is being read: the highlight and the bar. */
export function ReadAloud({ unit }: { unit: ReaderUnit }) {
  const st = useReadAloud();
  const navigate = useNavigate();
  useEffect(() => {
    setReadNavigate((p) => navigate(p));
    return () => setReadNavigate(null);
  }, [navigate]);
  // Another section opened by hand stops the reading; one the player turned to goes on.
  useEffect(() => {
    const s = readState();
    if (s.phase !== "idle" && s.unit && s.unit.id !== unit.id && openingUnit() !== unit.id) stopReading();
  }, [unit.id]);
  // Leaving the Reader stops it.
  useEffect(
    () => () => {
      setTimeout(() => {
        if (!/^\/read\//.test(window.location.pathname)) stopReading();
      }, 0);
    },
    [],
  );
  const mine = st.phase !== "idle" && st.unit?.id === unit.id;
  useEffect(() => {
    document.documentElement.classList.toggle("reading-aloud", st.phase !== "idle");
  }, [st.phase]);
  useEffect(() => () => document.documentElement.classList.remove("reading-aloud"), []);

  return (
    <>
      {mine && <ReadMarks unit={unit} />}
      {st.phase !== "idle" && st.unit && <ReadBar />}
    </>
  );
}

// ---------- the bar ----------

function ReadBar() {
  const st = useReadAloud();
  const playing = st.phase === "playing";
  const n = st.narration;
  const count = n?.sentences.length ?? 0;
  // The voice by its name alone ("Heart", not "Heart (US)"): the bar is narrow on a phone.
  const voice = n?.audio?.voice ?? st.voice;
  const who = st.mode === "audio" ? `Kokoro, ${(VOICE_NAME[voice] ?? voice).replace(/ \(.*\)$/, "")}` : st.mode ? "this device's voice" : "";
  return (
    <div className="read-bar" role="region" aria-label="Reading aloud" data-testid="read-bar" data-phase={st.phase} data-mode={st.mode ?? ""} data-sentence={st.sentence} data-word={st.word}>
      <div className="read-bar-inner">
        <div className="read-bar-what">
          <span className="read-bar-title">{st.unit?.title}</span>
          <span className="muted small" data-testid="read-bar-status">
            {st.phase === "loading"
              ? "Loading…"
              : st.error
                ? st.error
                : st.note
                  ? st.note
                  : `${count ? `Sentence ${Math.max(1, st.sentence + 1)} of ${count}` : ""}${who ? ` · ${who}` : ""}`}
          </span>
        </div>
        <div className="read-bar-controls">
          <button type="button" className="read-btn" onClick={() => skipSentence(-1)} disabled={!n} aria-label="The sentence before" data-testid="read-prev">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M6 5h2v14H6zM20 5v14L9 12z" />
            </svg>
          </button>
          <button type="button" className="read-btn read-play" onClick={() => (playing ? pause() : resume())} aria-label={playing ? "Pause" : "Play"} data-testid="read-play">
            {playing ? (
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M7 5h4v14H7zM13 5h4v14h-4z" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M8 5v14l11-7z" />
              </svg>
            )}
          </button>
          <button type="button" className="read-btn" onClick={() => skipSentence(1)} disabled={!n} aria-label="The sentence after" data-testid="read-next">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M16 5h2v14h-2zM4 5v14l11-7z" />
            </svg>
          </button>
          <span className="read-speed" role="group" aria-label="Speed">
            <button type="button" className="read-btn read-btn-text" onClick={() => setSpeed(st.speed - 0.1)} aria-label="Slower" data-testid="read-slower">
              −
            </button>
            <span className="read-speed-value" data-testid="read-speed">
              {st.speed.toFixed(1)}×
            </span>
            <button type="button" className="read-btn read-btn-text" onClick={() => setSpeed(st.speed + 0.1)} aria-label="Faster" data-testid="read-faster">
              +
            </button>
          </span>
        </div>
        <div className="read-bar-extra">
          {st.mode === "audio" && (
            <button type="button" className={`read-btn read-btn-text read-skip${st.skip ? " is-on" : ""}`} aria-pressed={st.skip} onClick={() => setSkip(!st.skip)} data-testid="read-skip">
              Skip silence
            </button>
          )}
          <button type="button" className="read-btn" onClick={() => stopReading()} aria-label="Stop reading aloud" data-testid="read-close">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M6.4 5 12 10.6 17.6 5 19 6.4 13.4 12 19 17.6 17.6 19 12 13.4 6.4 19 5 17.6 10.6 12 5 6.4z" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}

/** Kokoro's voices by their names (config.py, KOKORO_VOICES). */
export const VOICE_NAME: Record<string, string> = {
  af_heart: "Heart (US)", af_bella: "Bella (US)", af_nicole: "Nicole (US)", af_sarah: "Sarah (US)",
  am_michael: "Michael (US)", am_fenrir: "Fenrir (US)", am_puck: "Puck (US)", bf_emma: "Emma (UK)",
  bf_isabella: "Isabella (UK)", bm_george: "George (UK)", bm_fable: "Fable (UK)",
}; // prettier-ignore

function SpeakerIcon() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" style={{ verticalAlign: "-3px" }}>
      <path fill="currentColor" d="M4 9v6h4l5 4V5L8 9zm12.5 3a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z" />
    </svg>
  );
}

// ---------- the highlight ----------

interface Located {
  sentence: Range | null;
  words: (Range | null)[];
}

/** Where each sentence and word of the narration is in the page (null where it cannot be found). */
function locate(article: Element, sentences: NarrationSentence[], blocks: Map<number, string>): Located[] {
  const out: Located[] = sentences.map(() => ({ sentence: null, words: [] }));
  const byBlock = new Map<number, number[]>();
  sentences.forEach((s, k) => {
    if (!s.held) byBlock.set(s.block, [...(byBlock.get(s.block) ?? []), k]);
  });
  for (const [i, ks] of byBlock) {
    const el = article.querySelector(`.reader-flow [data-i="${i}"]`);
    const md = blocks.get(i);
    if (!el || el.closest(".reader-stop") || md === undefined) continue;
    const idx = indexBlocks([el]);
    let cursor = 0;
    for (const k of ks) {
      const s = sentences[k];
      const q = reduce(md.slice(s.start, s.end));
      const at = q ? idx.text.indexOf(q, cursor) : -1;
      if (at < 0) {
        // Not found word for word (a table, say): the whole block.
        const r = document.createRange();
        r.selectNodeContents(el);
        out[k].sentence = r;
        continue;
      }
      const z = at + q.length - 1;
      const r = document.createRange();
      r.setStart(...idx.starts[at]);
      r.setEnd(...idx.ends[z]);
      out[k].sentence = r;
      cursor = z + 1;
      let wc = at;
      out[k].words = s.words.map(([, , ws, we]) => {
        const wq = reduce(md.slice(ws, we));
        const p = wq ? idx.text.indexOf(wq, wc) : -1;
        if (p < 0 || p + wq.length - 1 > z) return null;
        wc = p + wq.length;
        const wr = document.createRange();
        wr.setStart(...idx.starts[p]);
        wr.setEnd(...idx.ends[p + wq.length - 1]);
        return wr;
      });
    }
  }
  return out;
}

const SUPPORTED = typeof CSS !== "undefined" && "highlights" in CSS;

/** Paints the sentence and word being read, keeps the page on them, and reads from a tapped sentence. */
function ReadMarks({ unit }: { unit: ReaderUnit }) {
  const st = useReadAloud();
  const blocks = useMemo(() => new Map(unit.blocks.filter((b): b is ReaderTextBlock => b.type !== "hidden").map((b) => [b.i, b.md])), [unit.blocks]);
  const cache = useRef<{ key: string; located: Located[] } | null>(null);
  const userScrolled = useRef(0);
  const lastSentence = useRef(-1);

  // The page changes (a question answered, a passage unfolded): find everything again.
  useEffect(() => {
    const art = document.querySelector(`article.reader[data-unit="${unit.id}"]`);
    if (!art) return;
    const mo = new MutationObserver(() => (cache.current = null));
    mo.observe(art, { childList: true, subtree: true, characterData: true });
    const mark = () => (userScrolled.current = Date.now());
    window.addEventListener("wheel", mark, { passive: true });
    window.addEventListener("touchmove", mark, { passive: true });
    return () => {
      mo.disconnect();
      window.removeEventListener("wheel", mark);
      window.removeEventListener("touchmove", mark);
    };
  }, [unit.id]);

  // Tapping a sentence while reading reads from there (a selection is left alone).
  useEffect(() => {
    const art = document.querySelector(`article.reader[data-unit="${unit.id}"]`);
    const n = st.narration;
    if (!art || !n) return;
    const onClick = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (!target?.closest(".reader-flow [data-i]") || target.closest(".reader-stop, button, a, summary, input")) return;
      if (window.getSelection()?.isCollapsed === false) return;
      const located = cache.current?.located;
      if (!located) return;
      const k = located.findIndex((l) => l.sentence && Array.from(l.sentence.getClientRects()).some((r) => e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom));
      if (k >= 0) jumpTo(k);
    };
    art.addEventListener("click", onClick as EventListener);
    return () => art.removeEventListener("click", onClick as EventListener);
  }, [unit.id, st.narration]);

  useEffect(() => {
    const n = st.narration;
    const art = document.querySelector(`article.reader[data-unit="${unit.id}"]`);
    if (!n || !art) return;
    const key = `${unit.id}|${n.key}`;
    if (!cache.current || cache.current.key !== key) cache.current = { key, located: locate(art, n.sentences, blocks) };
    const at = cache.current.located[st.sentence];
    if (SUPPORTED) {
      if (at?.sentence) CSS.highlights.set("margin-read", new Highlight(at.sentence));
      else CSS.highlights.delete("margin-read");
      const w = st.word >= 0 ? at?.words[st.word] : null;
      if (w) {
        const h = new Highlight(w);
        h.priority = 1;
        CSS.highlights.set("margin-read-word", h);
      } else CSS.highlights.delete("margin-read-word");
    }
    // Keep the sentence in view: when it starts, if it is out of the reading band (and the page was not just scrolled by hand).
    if (at?.sentence && st.sentence !== lastSentence.current && Date.now() - userScrolled.current > 5000) {
      const r = at.sentence.getBoundingClientRect();
      const bar = document.querySelector(".read-bar")?.getBoundingClientRect().top ?? window.innerHeight;
      if (r.height > 0 && (r.top < 64 || r.bottom > bar - 24)) window.scrollBy({ top: r.top - Math.max(80, window.innerHeight * 0.28), behavior: "smooth" });
    }
    lastSentence.current = st.sentence;
  }, [st.narration, st.sentence, st.word, unit.id, blocks]);

  useEffect(
    () => () => {
      if (SUPPORTED) {
        CSS.highlights.delete("margin-read");
        CSS.highlights.delete("margin-read-word");
      }
    },
    [],
  );
  return null;
}
