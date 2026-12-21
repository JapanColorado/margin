/*
 * Margin's service worker. Plain JavaScript, served as it is from the site root (no build
 * step), so that /sw.js controls the whole app.
 *
 * What it does:
 *   - Navigations: network first; the answer (index.html, whatever the route) is kept as the
 *     app shell, and served from the cache when the network fails. So the app starts offline
 *     once it has been opened online.
 *   - /assets/*, /icons/*, the manifest: cache first. Asset names carry a content hash, so a
 *     cached copy is never stale.
 *   - /api/media/* (card images) and /api/reader/units/<id>/figures/<block> (the book's figures,
 *     shown with a question that names one): network first; when the network fails, the copy the
 *     page kept in the cache "margin-media" when it kept questions for offline practice or
 *     sections for offline reading (offline/media.ts). That cache is the page's: a new VERSION
 *     does not drop it.
 *   - The rest of /api/*: never touched and never cached. Offline practice and reading keep their
 *     questions, sections, answers and the pages as last seen in IndexedDB, through the page, not
 *     here.
 *   - /cdn-cgi/*: never touched. Behind Cloudflare Access these are its login's own steps.
 *   - Push: shows a notification with fixed text built from {kind, n} alone (the daily reminder:
 *     "12 questions are waiting"). A push message carries no content, and none is put on the
 *     lock screen.
 *
 * Nothing is precached by name, because the names are hashed. Instead, when the worker is
 * installed (and whenever the page asks: {type: "warm"}), it reads the shell it has just
 * fetched and caches what the shell refers to, following references until there are no new
 * ones: the entry script and stylesheet, the chunks they load later (the calculator, MathLive's
 * answer box), and the fonts (KaTeX's, which MathLive draws with too). One online visit is then
 * enough for Practice to open offline from a cold start.
 *
 * Bump VERSION to drop every cached file on the next activation.
 */
const VERSION = "v10";
const CACHE = "margin-" + VERSION;
const SHELL = "/index.html";
const MEDIA = "margin-media"; // the page's (offline/media.ts: MEDIA_CACHE)

const isAsset = (path) => path.startsWith("/assets/") || path.startsWith("/icons/") || path === "/manifest.webmanifest";

self.addEventListener("install", (event) => {
  // A failed warm-up (the server went away) must not block installation: the fetch handler
  // fills the cache as the app is used.
  event.waitUntil(
    warm()
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith("margin-") && key !== CACHE && key !== MEDIA) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});

/** Fetch the shell and cache everything it refers to. Resolves to the number of files cached. */
async function warm() {
  const cache = await caches.open(CACHE);
  const res = await fetch("/", { cache: "no-cache", credentials: "same-origin" });
  // Redirected: a login page (Cloudflare Access), not the shell.
  if (!res.ok || res.redirected) throw new Error("shell " + res.status);
  const html = await res.clone().text();
  await cache.put(SHELL, res);

  const wanted = new Set(["/manifest.webmanifest", "/icons/icon-192.png"]);
  for (const m of html.matchAll(/(?:src|href)="(\/(?:assets|icons)\/[^"]+)"/g)) wanted.add(m[1]);
  let n = 1;
  const seen = new Set();
  // Breadth first: the shell names the entry files, which name the lazy chunks and the fonts,
  // which may name more; until nothing new turns up (a few rounds; the cap is a safety net).
  for (let round = 0; round < 8 && wanted.size > seen.size; round++) {
    for (const path of Array.from(wanted)) {
      if (seen.has(path)) continue;
      seen.add(path);
      let hit = await cache.match(path, { ignoreVary: true });
      if (!hit) {
        try {
          const r = await fetch(path, { credentials: "same-origin" });
          if (!r.ok) continue;
          await cache.put(path, r.clone());
          hit = r;
          n++;
        } catch (e) {
          continue;
        }
      }
      if (/\.css$/.test(path)) {
        // Fonts: woff2 only (every browser that runs this worker takes woff2).
        const css = await hit.clone().text();
        for (const m of css.matchAll(/url\(["']?(?:\.\/|\/assets\/)?([A-Za-z0-9_.-]+\.woff2)["']?\)/g)) wanted.add("/assets/" + m[1]);
      } else if (/\.js$/.test(path)) {
        // Chunks loaded on demand (the knowledge map, for one) are named in the entry script.
        const js = await hit.clone().text();
        for (const m of js.matchAll(/["'`](?:\.\/|\/?assets\/)([A-Za-z0-9_.-]+-[A-Za-z0-9_-]{6,}\.(?:js|css))["'`]/g)) wanted.add("/assets/" + m[1]);
      }
    }
  }
  return n;
}

self.addEventListener("message", (event) => {
  const msg = event.data || {};
  if (msg.type !== "warm") return;
  const reply = (ok) => event.source && event.source.postMessage({ type: "warmed", ok: ok });
  event.waitUntil(
    warm().then(
      () => reply(true),
      () => reply(false),
    ),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/media/") || /^\/api\/reader\/units\/\d+\/figures\/\d+$/.test(url.pathname)) {
    event.respondWith(media(req));
    return;
  }
  if (url.pathname.startsWith("/api/")) return; // the server's answers are never cached
  if (url.pathname.startsWith("/cdn-cgi/")) return; // Cloudflare's (the Access login), not Margin's
  if (req.mode === "navigate") {
    event.respondWith(navigation(req));
    return;
  }
  if (isAsset(url.pathname)) event.respondWith(cacheFirst(req));
});

async function navigation(req) {
  try {
    const res = await fetch(req);
    const type = res.headers.get("content-type") || "";
    if (res.ok && type.includes("text/html")) {
      const cache = await caches.open(CACHE);
      await cache.put(SHELL, res.clone());
    }
    return res;
  } catch (e) {
    const cached = await caches.match(SHELL, { ignoreVary: true });
    if (cached) return cached;
    return new Response("Margin cannot be reached, and it has not been opened on this device while online yet.", { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
}

/** A card image or a book's figure: from the network, else the copy kept for offline practice. */
async function media(req) {
  try {
    return await fetch(req);
  } catch (e) {
    const cache = await caches.open(MEDIA);
    const kept = await cache.match(req, { ignoreSearch: true, ignoreVary: true });
    if (kept) return kept;
    throw e;
  }
}

async function cacheFirst(req) {
  // Hashed names: the URL alone identifies the content, whatever headers the server varies on.
  const cached = await caches.match(req, { ignoreSearch: true, ignoreVary: true });
  if (cached) return cached;
  const res = await fetch(req);
  if (res.ok) {
    const cache = await caches.open(CACHE);
    await cache.put(req, res.clone());
  }
  return res;
}

// ---------------------------------------------------------------- push

/** The fixed words for a ping. Only its kind and a count are known. */
function wording(ping) {
  if (ping.kind === "test") return { body: "Test notification", url: "/today", tag: "margin-test" };
  if (ping.kind === "reminder") {
    const n = Number(ping.n) || 0;
    return { body: n === 1 ? "1 question is waiting in Practice" : n + " questions are waiting in Practice", url: "/practice", tag: "margin-reminder" };
  }
  return { body: "Something is waiting on Today", url: "/today", tag: "margin-" + String(ping.kind || "ping").replace(/[^a-z_]/g, "") };
}

self.addEventListener("push", (event) => {
  let ping = {};
  try {
    ping = event.data ? event.data.json() : {};
  } catch (e) {
    ping = {};
  }
  const w = wording(ping || {});
  event.waitUntil(self.registration.showNotification("Margin", { body: w.body, tag: w.tag, icon: "/icons/icon-192.png", badge: "/icons/badge-96.png", data: { url: w.url } }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/today";
  event.waitUntil(
    (async () => {
      const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of list) {
        if (!("focus" in client)) continue;
        await client.focus();
        client.postMessage({ type: "navigate", url: url }); // the page routes without reloading
        return;
      }
      await self.clients.openWindow(url);
    })(),
  );
});
