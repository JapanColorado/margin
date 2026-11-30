// Light, dark, or whatever the device says. The choice is kept on this device only.
//
// "system" leaves <html> without a data-theme, so the stylesheet follows prefers-color-scheme;
// "light" and "dark" set data-theme, which the stylesheet honours over the device's setting.
// index.html applies the stored choice before the first paint (keep the key in step with it).

export type Theme = "system" | "light" | "dark";

const KEY = "crucible-theme";
const EVENT = "crucible-theme";
const BG = { light: "#f4f3ee", dark: "#14110e" }; // --bg in styles.css

export function getTheme(): Theme {
  try {
    const v = localStorage.getItem(KEY);
    return v === "light" || v === "dark" ? v : "system";
  } catch {
    return "system";
  }
}

/** The scheme actually on screen. */
export function shownScheme(): "light" | "dark" {
  const t = document.documentElement.dataset.theme;
  if (t === "light" || t === "dark") return t;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function apply(theme: Theme): void {
  const root = document.documentElement;
  if (theme === "system") delete root.dataset.theme;
  else root.dataset.theme = theme;
  // The browser's own bars: one meta per device scheme; a fixed choice sets both alike.
  for (const m of Array.from(document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'))) {
    const own = (m.media || "").includes("dark") ? "dark" : "light";
    m.content = BG[theme === "system" ? own : theme];
  }
}

export function setTheme(theme: Theme): void {
  try {
    if (theme === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, theme);
  } catch {
    // Private windows may refuse storage: the choice then lasts until the page is closed.
  }
  apply(theme);
  window.dispatchEvent(new Event(EVENT));
}

/** Calls back when the scheme on screen may have changed: the device's setting or the choice here. */
export function onSchemeChange(cb: () => void): () => void {
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  mq.addEventListener("change", cb);
  window.addEventListener(EVENT, cb);
  return () => {
    mq.removeEventListener("change", cb);
    window.removeEventListener(EVENT, cb);
  };
}
