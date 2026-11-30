// Where the text of a free-text answer comes from: typed, or spoken and transcribed by the
// browser (Web Speech API), or inside the Android app by the phone's own speech recognition
// (lib/native.ts). All sources have the same shape, so nothing that uses one has to know which it is.
import { ComponentType, useCallback, useEffect, useRef, useState } from "react";
import { fmtClock } from "../lib/format";
import { useNow } from "../lib/hooks";
import { inApp, NativeRecognition } from "../lib/native";

export interface TranscriptInputProps {
  value: string;
  onChange: (text: string) => void;
  disabled: boolean;
  /** Suggested length of the answer in seconds (an oral explanation: 90); null for no clock. */
  seconds: number | null;
  placeholder?: string;
  /** Ctrl/Cmd + Enter in the field. */
  onSubmit?: () => void;
  autoFocus?: boolean;
  /** Told whether the text now in the field came from speech recognition. */
  onSpoken?: (spoken: boolean) => void;
}

export interface TranscriptSource {
  /** Whether this source can produce a speech transcript at all (`spoken` is sent only then). */
  spoken: boolean;
  Input: ComponentType<TranscriptInputProps>;
}

// ---------- the clock both sources share ----------

/**
 * Counts down from `seconds` once started. It may run over: then it counts the overtime up,
 * and nothing is cut off. It stops where it was when the answer is handed in.
 */
function useSpeakingClock(seconds: number | null, disabled: boolean) {
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const stoppedAt = useRef<number | null>(null);
  useNow(seconds !== null && startedAt !== null && !disabled, 500);
  if (disabled && startedAt !== null && stoppedAt.current === null) stoppedAt.current = performance.now();
  const elapsed = startedAt === null ? 0 : ((stoppedAt.current ?? performance.now()) - startedAt) / 1000;
  const start = useCallback(() => setStartedAt((t) => t ?? performance.now()), []);
  return { started: startedAt !== null, elapsed, left: seconds === null ? 0 : seconds - elapsed, start };
}

function Clock({ seconds, clock, hint }: { seconds: number | null; clock: ReturnType<typeof useSpeakingClock>; hint: string }) {
  if (seconds === null) return null;
  const over = clock.started && clock.left <= 0;
  return (
    <div className="transcript-clock">
      <span className={`countdown${over ? " is-over" : ""}`} data-testid="countdown" aria-label={over ? "Time over the suggestion" : "Time remaining"}>
        {over ? `+${fmtClock(-clock.left)}` : fmtClock(clock.left)}
      </span>
      <span className="muted small" data-testid="clock-hint">
        {over ? "Over the suggested time. Finish your thought; nothing is cut off." : hint}
      </span>
    </div>
  );
}

// ---------- typed ----------

/** A plain textarea. With a time suggestion, a countdown starts at the first keystroke. */
function TypedInput({ value, onChange, disabled, seconds, placeholder, onSubmit, autoFocus }: TranscriptInputProps) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const clock = useSpeakingClock(seconds, disabled);
  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus]);
  return (
    <div className="transcript">
      <Clock seconds={seconds} clock={clock} hint={clock.started ? "Typing is slower than speaking: the clock is a guide, not a cut-off." : "The clock starts when you start typing."} />
      <textarea
        ref={ref}
        className="input"
        rows={6}
        value={value}
        disabled={disabled}
        placeholder={placeholder ?? "In your own words…"}
        onChange={(e) => {
          if (e.target.value.trim()) clock.start();
          onChange(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && onSubmit) onSubmit();
        }}
      />
    </div>
  );
}

export const typedSource: TranscriptSource = { spoken: false, Input: TypedInput };

// ---------- spoken: the browser's speech recognition ----------

// The parts of the Web Speech API used here (it is not in TypeScript's DOM library).
interface RecognitionResultList {
  length: number;
  [i: number]: { isFinal: boolean; 0: { transcript: string } };
}
interface Recognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onstart: (() => void) | null;
  onspeechstart: (() => void) | null;
  onresult: ((e: { resultIndex: number; results: RecognitionResultList }) => void) | null;
  onerror: ((e: { error: string; message?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

function recognitionCtor(): (new () => Recognition) | null {
  if (inApp()) return NativeRecognition;
  const w = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

type SpeechState = "idle" | "starting" | "listening";

/** Why speech input is not available right now, in plain words. */
const SPEECH_ERRORS: Record<string, string> = {
  "not-allowed": "The microphone is blocked for this site. Allow it in the browser's site settings to speak your answer, or type it below.",
  "service-not-allowed": "This browser does not allow speech recognition here. Type your answer below.",
  "audio-capture": "No microphone was found. Type your answer below.",
  network: "The browser could not reach its speech service. Type your answer below.",
  "language-not-supported": "The browser's speech service does not support this device's language. Type your answer below.",
};

/** The same, inside the Android app, where the phone rather than a browser does the listening. */
const APP_SPEECH_ERRORS: Record<string, string> = {
  "not-allowed": "Crucible is not allowed to use the microphone. Allow it in the phone's settings for the Crucible app to speak your answer, or type it below.",
  "service-not-allowed": "This phone has no speech recognition service. Type your answer below.",
  "audio-capture": "The microphone could not be used. Type your answer below.",
  network: "The phone could not reach its speech service. Type your answer below.",
  "language-not-supported": "The phone's speech service does not support this language. Type your answer below.",
};
const speechErrors = (): Record<string, string> => (inApp() ? APP_SPEECH_ERRORS : SPEECH_ERRORS);

const join = (...parts: string[]) =>
  parts
    .map((p) => p.trim())
    .filter(Boolean)
    .join(" ");

/**
 * Speak, watch the words appear, fix what was misheard, hand it in. Typing into the same field
 * is always possible. `spoken` is reported only while recognition has produced the text.
 */
function SpeechInput({ value, onChange, disabled, seconds, placeholder, onSubmit, onSpoken }: TranscriptInputProps) {
  const Ctor = useRef(recognitionCtor()).current;
  const [state, setState] = useState<SpeechState>("idle");
  const [interim, setInterim] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  // "blocked": the microphone or the service cannot be used at all, so the control goes away.
  const [blocked, setBlocked] = useState(false);
  const rec = useRef<Recognition | null>(null);
  const base = useRef(""); // the text in the field when this stretch of listening began
  const finals = useRef(""); // what recognition has settled on since then
  const stoppedByUser = useRef(false);
  const clock = useSpeakingClock(seconds, disabled);
  const latest = useRef({ onChange, onSpoken });
  latest.current = { onChange, onSpoken };

  const stop = useCallback(() => {
    stoppedByUser.current = true;
    try {
      rec.current?.stop();
    } catch {
      /* already stopped */
    }
  }, []);

  // Handing the answer in, or leaving the screen, ends the listening.
  useEffect(() => {
    if (disabled && rec.current) stop();
  }, [disabled, stop]);
  useEffect(
    () => () => {
      const r = rec.current;
      rec.current = null;
      if (r) {
        r.onresult = r.onerror = r.onend = r.onstart = r.onspeechstart = null;
        try {
          r.abort();
        } catch {
          /* nothing to abort */
        }
      }
    },
    [],
  );

  const start = () => {
    if (!Ctor || disabled || state !== "idle") return;
    setProblem(null);
    const r = new Ctor();
    r.continuous = true;
    r.interimResults = true;
    r.lang = navigator.language || "en-US";
    base.current = value;
    finals.current = "";
    stoppedByUser.current = false;
    r.onstart = () => setState("listening");
    r.onspeechstart = () => clock.start();
    r.onresult = (e) => {
      clock.start();
      let live = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        if (res.isFinal) finals.current = join(finals.current, res[0].transcript);
        else live = join(live, res[0].transcript);
      }
      setInterim(live);
      if (finals.current) {
        latest.current.onChange(join(base.current, finals.current));
        latest.current.onSpoken?.(true);
      }
    };
    r.onerror = (e) => {
      if (e.error === "aborted") return;
      if (e.error === "no-speech") {
        setProblem("Nothing was heard. Check the microphone and start again, or type your answer.");
        return;
      }
      const errors = speechErrors();
      setProblem(errors[e.error] ?? `Speech recognition stopped (${e.error}). Type your answer below, or start again.`);
      if (e.error in errors) setBlocked(true);
    };
    r.onend = () => {
      rec.current = null;
      setInterim("");
      setState("idle");
      if (!stoppedByUser.current) setProblem((p) => p ?? "The browser stopped listening. Start again to carry on; what you said is kept.");
    };
    rec.current = r;
    setState("starting");
    try {
      r.start();
    } catch (err) {
      rec.current = null;
      setState("idle");
      setProblem(`Speech recognition could not start (${err instanceof Error ? err.message : String(err)}). Type your answer below.`);
    }
  };

  const listening = state !== "idle";
  const shown = listening ? join(value, interim) : value;

  return (
    <div className="transcript transcript-speech" data-speech={!Ctor ? "unsupported" : blocked ? "blocked" : state}>
      <Clock
        seconds={seconds}
        clock={clock}
        hint={clock.started ? "A guide, not a cut-off." : Ctor && !blocked ? "The clock starts when you start speaking." : "The clock starts when you start typing."}
      />
      {!Ctor ? (
        <div className="note" data-testid="speech-unsupported">
          <span>This browser has no speech recognition (Firefox and most desktop Safari do not). Type what you would say instead.</span>
        </div>
      ) : (
        !blocked && (
          <div className="speech-control">
            <button
              type="button"
              className={`speech-btn${listening ? " is-on" : ""}`}
              onClick={listening ? stop : start}
              disabled={disabled || state === "starting"}
              aria-pressed={listening}
              data-testid="speech-toggle"
            >
              <span className="speech-dot" aria-hidden="true" />
              {state === "starting" ? "Starting…" : listening ? "Stop" : value.trim() ? "Speak some more" : "Start speaking"}
            </button>
            <p className="muted small speech-privacy" data-testid="speech-privacy">
              {inApp()
                ? "The phone's speech service turns the speech into text, and may send the audio to its provider to do that. Crucible receives only the text."
                : "Your browser turns the speech into text, and to do that it sends the audio to its own speech service. Crucible receives only the text."}
            </p>
          </div>
        )
      )}
      {problem && (
        <div className="note note-warn" role="status" data-testid="speech-problem">
          <span>{problem}</span>
        </div>
      )}
      <label className="transcript-label" htmlFor="transcript-text">
        {listening ? "Listening. The words appear here." : Ctor && !blocked ? "Transcript. Fix anything misheard, or type instead." : "Your explanation"}
      </label>
      <textarea
        id="transcript-text"
        className={`input${listening ? " is-live" : ""}`}
        rows={6}
        value={shown}
        readOnly={listening}
        disabled={disabled}
        placeholder={placeholder ?? (Ctor && !blocked ? "Nothing yet. Speak, or type what you would say." : "Type what you would say…")}
        data-testid="transcript-text"
        onChange={(e) => {
          if (listening) return;
          if (e.target.value.trim()) clock.start();
          // Emptying the field throws the transcript away: what is typed next is typed.
          if (e.target.value === "") onSpoken?.(false);
          onChange(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && onSubmit) onSubmit();
        }}
      />
    </div>
  );
}

/** Speech where the browser has it; the same field takes typing where it does not. */
export const speechSource: TranscriptSource = { spoken: true, Input: SpeechInput };
