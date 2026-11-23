// Where the text of a free-text answer comes from. Today it is typed; the oral examiner will
// add a speech-to-text source with the same shape, and nothing that uses a source has to change.
import { ComponentType, useEffect, useRef, useState } from "react";
import { fmtClock } from "../lib/format";
import { useNow } from "../lib/hooks";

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
}

export interface TranscriptSource {
  /** Sent as `spoken` with the answer: true when the text is a speech transcript. */
  spoken: boolean;
  Input: ComponentType<TranscriptInputProps>;
}

/** A plain textarea. With a time suggestion, a countdown starts at the first keystroke. */
function TypedInput({ value, onChange, disabled, seconds, placeholder, onSubmit, autoFocus }: TranscriptInputProps) {
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const stoppedAt = useRef<number | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const running = seconds !== null && startedAt !== null && !disabled;
  useNow(running);
  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus]);
  // The clock stops where it was when the answer is handed in.
  if (disabled && startedAt !== null && stoppedAt.current === null) stoppedAt.current = performance.now();
  const elapsed = startedAt === null ? 0 : ((stoppedAt.current ?? performance.now()) - startedAt) / 1000;
  const left = seconds === null ? 0 : Math.max(0, seconds - elapsed);
  return (
    <div className="transcript">
      {seconds !== null && (
        <div className="transcript-clock">
          <span className={`countdown${startedAt !== null && left === 0 ? " is-over" : ""}`} data-testid="countdown" aria-label="Time remaining">
            {fmtClock(left)}
          </span>
          <span className="muted small">
            {startedAt === null
              ? "The clock starts when you start typing."
              : left === 0
                ? "Time is up. Finish your sentence and hand it in."
                : "Typing is slower than speaking: the clock is a guide, not a cut-off."}
          </span>
        </div>
      )}
      <textarea
        ref={ref}
        className="input"
        rows={6}
        value={value}
        disabled={disabled}
        placeholder={placeholder ?? "In your own words…"}
        onChange={(e) => {
          if (startedAt === null && e.target.value.trim()) setStartedAt(performance.now());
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
