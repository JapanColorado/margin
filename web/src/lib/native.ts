// The Android app (`android/` in this repository) shows this UI in a WebView and gives the page
// `window.CrucibleNative`, a message channel to the app (WebViewCompat.addWebMessageListener).
// The app adds it only on its configured server's origin and answers only the top frame, so the
// sandboxed simulation frames never see it. In a browser it is absent and nothing here does
// anything: every caller keeps its browser behaviour.
//
// Messages are JSON strings both ways, `{type, ...}`:
//   page → app   speech.start {id, lang} · speech.stop {id} · speech.abort {id}
//                notifications.state · notifications.test · open-settings
//   app → page   speech.started / speech.speech / speech.partial {text} / speech.final {text} /
//                speech.error {error} / speech.end, each with the id of its start
//                notifications.state {enabled, permission}

export interface NativeMessage {
  type: string;
  [key: string]: unknown;
}

interface NativePort {
  postMessage(message: string): void;
  addEventListener(type: "message", listener: (e: { data: unknown }) => void): void;
}

const port = (): NativePort | null => (window as unknown as { CrucibleNative?: NativePort }).CrucibleNative ?? null;

/** Running inside the Android app. */
export const inApp = (): boolean => port() !== null;

const listeners = new Set<(m: NativeMessage) => void>();
let wired = false;

/** Listen to the app; returns the function that stops listening. */
export function onNative(fn: (m: NativeMessage) => void): () => void {
  const p = port();
  if (p && !wired) {
    wired = true;
    p.addEventListener("message", (e) => {
      let m: NativeMessage | null = null;
      try {
        m = JSON.parse(String(e.data)) as NativeMessage;
      } catch {
        return;
      }
      if (m && typeof m.type === "string") listeners.forEach((l) => l(m as NativeMessage));
    });
  }
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** Send to the app; false outside it. */
export function sendNative(m: NativeMessage): boolean {
  const p = port();
  if (!p) return false;
  p.postMessage(JSON.stringify(m));
  return true;
}

// ---------- speech recognition through the app (Android's SpeechRecognizer) ----------

type Result = { isFinal: boolean; 0: { transcript: string } };
/** What a SpeechRecognition result event carries (an array-like list). */
type ResultList = { length: number; [i: number]: Result };

/**
 * The subset of the Web Speech API's SpeechRecognition that `components/transcript.tsx` uses,
 * carried out by the app. The app listens continuously until stopped, as `continuous = true`
 * does in a browser, and reports interim and final text the same way.
 */
export class NativeRecognition {
  continuous = true;
  interimResults = true;
  lang = "";
  onstart: (() => void) | null = null;
  onspeechstart: (() => void) | null = null;
  onresult: ((e: { resultIndex: number; results: ResultList }) => void) | null = null;
  onerror: ((e: { error: string; message?: string }) => void) | null = null;
  onend: (() => void) | null = null;
  private readonly id = Math.random().toString(36).slice(2);
  private results: Result[] = [];
  private off: (() => void) | null = null;

  start(): void {
    if (this.off) throw new Error("already listening");
    this.results = [];
    this.off = onNative((m) => {
      if (m.id !== this.id) return;
      const text = typeof m.text === "string" ? m.text : "";
      switch (m.type) {
        case "speech.started":
          this.onstart?.();
          break;
        case "speech.speech":
          this.onspeechstart?.();
          break;
        case "speech.partial":
        case "speech.final": {
          const last = this.results[this.results.length - 1];
          const entry: Result = { isFinal: m.type === "speech.final", 0: { transcript: text } };
          if (last && !last.isFinal) this.results[this.results.length - 1] = entry;
          else this.results.push(entry);
          this.onresult?.({ resultIndex: this.results.length - 1, results: this.results });
          break;
        }
        case "speech.error":
          this.onerror?.({ error: typeof m.error === "string" ? m.error : "unknown" });
          break;
        case "speech.end":
          this.off?.();
          this.off = null;
          this.onend?.();
          break;
      }
    });
    if (!sendNative({ type: "speech.start", id: this.id, lang: this.lang })) {
      this.off();
      this.off = null;
      throw new Error("the app is not reachable");
    }
  }

  stop(): void {
    sendNative({ type: "speech.stop", id: this.id });
  }

  abort(): void {
    sendNative({ type: "speech.abort", id: this.id });
  }
}
