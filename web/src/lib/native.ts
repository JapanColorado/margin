// The Android app (`android/` in this repository) shows this UI in a WebView and gives the page
// `window.MarginNative`, a message channel to the app (WebViewCompat.addWebMessageListener).
// The app adds it only on its configured server's origin and answers only the top frame, so the
// page's frames never see it. In a browser it is absent and nothing here does
// anything: every caller keeps its browser behaviour.
//
// Messages are JSON strings both ways, `{type, ...}`:
//   page → app   notifications.state · notifications.test · open-settings
//   app → page   notifications.state {enabled, permission}
// (The app still answers the speech.* messages the oral examiner used; nothing sends them now.)

export interface NativeMessage {
  type: string;
  [key: string]: unknown;
}

interface NativePort {
  postMessage(message: string): void;
  addEventListener(type: "message", listener: (e: { data: unknown }) => void): void;
}

const port = (): NativePort | null => (window as unknown as { MarginNative?: NativePort }).MarginNative ?? null;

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
