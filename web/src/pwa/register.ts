// Registers the service worker (public/sw.js) and talks to it.
//
// Only a production build registers it: under `vite dev` a worker caching the shell would
// fight hot reloading. The mock build does not register it either, unless the smoke tests ask
// (`?sw=1`, remembered in localStorage as crucible.sw). Where it is not wanted, a worker left
// over from another build on the same origin is removed.
import { MOCK } from "../api";

const flag = (): boolean => {
  try {
    const q = new URLSearchParams(location.search).get("sw");
    if (q === "1") localStorage.setItem("crucible.sw", "1");
    if (q === "0") localStorage.removeItem("crucible.sw");
    return localStorage.getItem("crucible.sw") === "1";
  } catch {
    return false;
  }
};

export const serviceWorkerWanted = (): boolean => "serviceWorker" in navigator && import.meta.env.PROD && (!MOCK || flag());

/** Route inside the app without a reload (a click on a notification asks for this). */
function routeTo(url: string) {
  if (location.pathname + location.search === url) return;
  history.pushState(null, "", url);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function registerServiceWorker(): void {
  if (!("serviceWorker" in navigator)) return;
  if (!serviceWorkerWanted()) {
    navigator.serviceWorker.getRegistrations().then(
      (regs) => regs.forEach((r) => void r.unregister()),
      () => undefined,
    );
    return;
  }
  navigator.serviceWorker.addEventListener("message", (e: MessageEvent) => {
    const msg = e.data as { type?: string; url?: string; ok?: boolean } | null;
    if (msg?.type === "navigate" && typeof msg.url === "string" && msg.url.startsWith("/")) routeTo(msg.url);
    // The worker has cached the shell and what it refers to: the app now starts offline.
    if (msg?.type === "warmed") document.documentElement.dataset.sw = msg.ok ? "ready" : "cold";
  });
  const start = () => {
    navigator.serviceWorker.register("/sw.js").then(
      () =>
        navigator.serviceWorker.ready.then((reg) => {
          // Each online start refreshes the cached shell, so a new deployment is picked up.
          if (navigator.onLine !== false) reg.active?.postMessage({ type: "warm" });
          else document.documentElement.dataset.sw = "ready";
        }),
      () => {
        document.documentElement.dataset.sw = "failed";
      },
    );
  };
  if (document.readyState === "complete") start();
  else window.addEventListener("load", start, { once: true });
}
