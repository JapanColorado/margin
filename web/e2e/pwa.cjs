// The installable shell against the MOCK build (see run.cjs): the manifest and its icons, the
// service worker (registered only when asked for in a mock build: ?sw=1), starting offline
// after one online visit, the access-token prompt (?mocktoken=1), the signed-out notice of an
// expired Cloudflare Access login (?mocksignedout=1), and the push settings.
//
// What this cannot do: a real install, and real push delivery (no push service is reachable
// from a headless test browser). The subscription is therefore faked (PushManager.subscribe
// returns a made-up one), and the worker's push handler is driven directly through the
// DevTools protocol instead of by a push service.
//
// Screenshots into e2e/shots/. Exits non-zero on a failed check, a layout problem (see
// lib.cjs) or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open } = require("./lib.cjs");

// A stand-in for the browser's push subscription. Real Web Push needs the vendor's push
// service, which a headless test browser cannot reach; everything around it is real.
const fakePush = () => {
  if (!("PushManager" in window)) return;
  let sub = null;
  window.__push = { subscribes: [], unsubscribes: 0 };
  PushManager.prototype.subscribe = async function (opts) {
    const key = opts && opts.applicationServerKey;
    window.__push.subscribes.push({ userVisibleOnly: !!(opts && opts.userVisibleOnly), keyBytes: key ? key.byteLength : 0, firstByte: key ? new Uint8Array(key.buffer || key)[0] : null });
    sub = {
      endpoint: "https://push.example.test/send/device-1",
      expirationTime: null,
      toJSON() {
        return { endpoint: this.endpoint, expirationTime: null, keys: { p256dh: "BPretendKey", auth: "pretendAuth" } };
      },
      async unsubscribe() {
        sub = null;
        window.__push.unsubscribes++;
        return true;
      },
    };
    return sub;
  };
  PushManager.prototype.getSubscription = async function () {
    return sub;
  };
};

(async () => {
  // The full Chromium build: the default headless shell cannot be given notification permission.
  const t = await open({ init: [fakePush], launch: { channel: "chromium" } });
  const { page, ctx, BASE, SCHEME, check, text, count, shot, step } = t;

  // ---------------------------------------------------------------- manifest and icons
  await step("manifest and icons", async () => {
    await page.goto(BASE + "/");
    await page.waitForSelector("[data-book-id='1']");
    const head = await page.evaluate(() => ({
      manifest: document.querySelector('link[rel="manifest"]')?.getAttribute("href"),
      themes: Array.from(document.querySelectorAll('meta[name="theme-color"]')).map((m) => `${m.getAttribute("media")}=${m.getAttribute("content")}`),
      touch: document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute("href"),
      capable: document.querySelector('meta[name="mobile-web-app-capable"]')?.getAttribute("content"),
      bg: getComputedStyle(document.documentElement).getPropertyValue("--bg").trim(),
    }));
    check("index.html links the manifest and sets the theme colours", head.manifest === "/manifest.webmanifest" && head.themes.length === 2 && head.capable === "yes" && head.touch === "/icons/apple-touch-icon.png", JSON.stringify(head));
    const m = await page.evaluate(async () => {
      const r = await fetch("/manifest.webmanifest");
      return { ok: r.ok, json: await r.json() };
    });
    const mf = m.json;
    check("manifest: name, standalone, starts at /today", m.ok && mf.name === "Margin" && mf.short_name === "Margin" && mf.display === "standalone" && mf.start_url === "/today" && mf.scope === "/", JSON.stringify({ name: mf.name, display: mf.display, start: mf.start_url }));
    if (SCHEME === "light") check("manifest colours are the app's light background", mf.theme_color === head.bg && mf.background_color === head.bg, `${mf.theme_color} vs ${head.bg}`);
    const purposes = mf.icons.map((i) => `${i.sizes}/${i.purpose}`).join(" ");
    check("manifest lists 192, 512 and a maskable icon", /192x192\/any/.test(purposes) && /512x512\/any/.test(purposes) && /512x512\/maskable/.test(purposes), purposes);
    const icons = await page.evaluate(async (list) => {
      const out = [];
      for (const src of list) {
        const r = await fetch(src);
        const blob = await r.blob();
        const bmp = r.ok ? await createImageBitmap(blob) : { width: 0, height: 0 };
        out.push({ src, ok: r.ok, type: blob.type, size: `${bmp.width}x${bmp.height}` });
      }
      return out;
    }, [...mf.icons.map((i) => i.src), "/icons/apple-touch-icon.png", "/icons/badge-96.png"]);
    check("every icon loads as a PNG of the stated size", icons.every((i) => i.ok && i.type === "image/png") && mf.icons.every((i, k) => icons[k].size === i.sizes) && icons[3].size === "180x180", JSON.stringify(icons));
  });

  // ---------------------------------------------------------------- the service worker
  await step("service worker: off by default in a mock build", async () => {
    await page.waitForTimeout(500);
    check("no worker registered", (await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)) === 0);
  });

  await step("service worker: registers when asked, caches the shell and what it refers to", async () => {
    await page.goto(BASE + "/today?sw=1");
    await page.waitForSelector('html[data-sw="ready"]', { timeout: 30000 });
    const sw = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      const names = await caches.keys();
      const cache = await caches.open(names[0]);
      return { scope: reg.scope, script: reg.active && reg.active.scriptURL, state: reg.active && reg.active.state, names, paths: (await cache.keys()).map((r) => new URL(r.url).pathname), controlled: !!navigator.serviceWorker.controller };
    });
    check("registered at the root scope, active", sw.scope === BASE + "/" && sw.script === BASE + "/sw.js" && sw.state === "activated", JSON.stringify({ scope: sw.scope, script: sw.script, state: sw.state }));
    check("one versioned cache", sw.names.length === 1 && /^margin-v\d+$/.test(sw.names[0]), sw.names.join());
    const has = (re) => sw.paths.some((p) => re.test(p));
    check(
      "the shell, the entry files, the lazy chunks, the fonts, the manifest and an icon are cached",
      has(/^\/index\.html$/) && has(/^\/assets\/index-.*\.js$/) && has(/^\/assets\/index-.*\.css$/) && has(/^\/assets\/GraphPage-.*\.js$/) && has(/^\/assets\/mock_api-.*\.js$/) && sw.paths.filter((p) => /\.woff2$/.test(p)).length >= 10 && has(/^\/manifest\.webmanifest$/) && has(/^\/icons\/icon-192\.png$/),
      `${sw.paths.length} entries: ${sw.paths.filter((p) => !/woff2$/.test(p)).join(" ")}`,
    );
    check(
      "Practice can open offline from a cold start: the calculator, MathLive's answer box and the KaTeX fonts it draws with are cached too",
      has(/^\/assets\/Panel-.*\.js$/) && has(/^\/assets\/MathField-.*\.js$/) && has(/^\/assets\/MathField-.*\.css$/) && has(/^\/assets\/AnswerField-.*\.js$/) && has(/^\/assets\/KaTeX_Main-Regular-.*\.woff2$/),
      sw.paths.filter((p) => /Panel|MathField|AnswerField|KaTeX_Main-Regular/.test(p)).join(" "),
    );
    // Asking for something under /api/ goes straight to the network and leaves no trace.
    // (There is no server behind the mock build, so the test answers the request itself.)
    await ctx.route("**/api/health", (route) => route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' }));
    const health = await page.evaluate(() => fetch("/api/health").then((r) => r.text()));
    check("a request under /api/ reaches the network untouched", health === '{"ok":true}', health);
    await ctx.unroute("**/api/health");
    const after = await page.evaluate(async () => (await (await caches.open((await caches.keys())[0])).keys()).map((r) => new URL(r.url).pathname));
    check("nothing under /api/ is ever cached", !after.some((p) => p.startsWith("/api/")));
  });

  await step("offline: the app still starts", async () => {
    await page.waitForSelector('[data-testid="door-read"]');
    await ctx.setOffline(true);
    await page.reload();
    await page.waitForSelector(".topbar .brand");
    check("the browser really is offline", (await page.evaluate(() => navigator.onLine)) === false);
    check("the shell renders from the cache", (await text(".brand-name")) === "Margin" && (await count(".nav a")) === 5 && (await page.evaluate(() => !!navigator.serviceWorker.controller)));
    await page.waitForFunction(() => (document.querySelector("main")?.textContent || "").trim().length > 20);
    check("the page says something, it is not blank", /offline/i.test(await text("main")), (await text("main")).slice(0, 120));
    await shot("pwa-1-offline");
    await page.goto(BASE + "/settings");
    await page.waitForSelector("h1");
    check("a deep link opened offline gets the shell too", /Settings/.test(await text("h1")));
    await ctx.setOffline(false);
  });

  // ---------------------------------------------------------------- the access token
  await step("access token: asked once, a wrong one is refused, the request is retried", async () => {
    await page.goto(BASE + "/today?mocktoken=1");
    await page.waitForSelector('[data-testid="token-gate"]');
    check("one prompt, over the whole screen, nothing loaded behind it", (await count('[data-testid="token-gate"]')) === 1 && (await count('[data-testid="door-practice"]')) === 0 && /Access token/.test(await text('[data-testid="token-gate"]')));
    check("cannot submit an empty token", await page.locator('[data-testid="token-gate"] button[type=submit]').isDisabled());
    await page.fill('[data-testid="token-gate"] input', "nope");
    await shot("pwa-2-token");
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="token-error"]');
    check("a wrong token says so and the prompt stays", /That is not the access token\./.test(await text('[data-testid="token-error"]')) && (await count('[data-testid="token-gate"]')) === 1);
    await page.fill('[data-testid="token-gate"] input', "let-me-in");
    await page.keyboard.press("Enter");
    await page.waitForSelector('section[data-book-id="1"] [data-testid="door-practice"]');
    check("the right token closes the prompt and the page loads without a reload", (await count('[data-testid="token-gate"]')) === 0 && /due for review/.test(await text('section[data-book-id="1"] [data-testid="door-practice"]')));
    await page.click('[data-testid="nav-settings"]');
    await page.waitForSelector('[data-testid="settings-card"]');
    check("not asked again on the next screen", (await count('[data-testid="token-gate"]')) === 0);
    await page.reload();
    await page.waitForSelector('[data-testid="settings-card"]');
    check("not asked again after a reload", (await count('[data-testid="token-gate"]')) === 0);
    await page.goto(BASE + "/settings?mocktoken=0");
    await page.waitForSelector('[data-testid="settings-card"]');
  });

  // ---------------------------------------------------------------- signed out of Cloudflare Access
  await step("signed out: an expired login is said over the whole screen, with one way back", async () => {
    await page.goto(BASE + "/today?mocksignedout=1");
    await page.waitForSelector('[data-testid="signin-gate"]');
    check("one notice, not the access-token prompt", (await count('[data-testid="signin-gate"]')) === 1 && (await count('[data-testid="token-gate"]')) === 0 && /Signed out/.test(await text('[data-testid="signin-gate"]')));
    check("its one button signs in again", /Sign in again/.test(await text('[data-testid="signin-gate"] button')));
    await shot("pwa-2-signed-out");
    await page.goto(BASE + "/settings?mocksignedout=0");
    await page.waitForSelector('[data-testid="settings-card"]');
    check("signed in again: gone", (await count('[data-testid="signin-gate"]')) === 0);
  });

  // ---------------------------------------------------------------- push notifications
  await step("push: blocked notifications are explained, nothing is switched on", async () => {
    await page.goto(BASE + "/settings?sw=1");
    await page.waitForSelector('html[data-sw="ready"]', { timeout: 30000 });
    await page.waitForSelector('[data-testid="push-setting"][data-push="off"]');
    check("available here: secure context, service worker, Web Push", (await count('[data-testid="push-unavailable"]')) === 0 && !(await page.locator('[data-testid="push-toggle"]').isDisabled()));
    check("one honest line about what a ping carries and where it goes", /carries only its kind and a count, never a question or an answer/.test(await text('[data-testid="push-honest"]')) && /browser vendor's push service/.test(await text('[data-testid="push-honest"]')));
    await page.waitForFunction(() => /No device/.test(document.querySelector('[data-testid="push-devices"]')?.textContent || ""));
    check("no device yet, so no test can be sent", /No device is subscribed/.test(await text('[data-testid="push-devices"]')) && (await page.locator('[data-testid="push-test"]').isDisabled()));
    // Nothing has been granted yet: the browser answers the request with a refusal.
    await page.click('[data-testid="push-toggle"]');
    await page.waitForSelector('[data-testid="push-error"]');
    check("permission not given: says so, stays off, nothing subscribed", /(blocked for this site|were not allowed)/.test(await text('[data-testid="push-error"]')) && (await page.getAttribute('[data-testid="push-setting"]', "data-push")) === "off" && (await page.evaluate(() => window.__push.subscribes.length)) === 0, await text('[data-testid="push-error"]'));
  });

  let canNotify = true;
  await step("push: switch on, test, switch off", async () => {
    await ctx.grantPermissions(["notifications"]);
    await page.reload();
    await page.waitForSelector('[data-testid="push-setting"][data-push="off"]');
    canNotify = (await page.evaluate(() => Notification.permission)) === "granted";
    if (!canNotify) {
      console.log("SKIP push: this browser build ignores the granted notification permission (the headless shell does); the switch-on and the worker's notifications were not exercised");
      return;
    }
    await page.click('[data-testid="push-toggle"]');
    await page.waitForSelector('[data-testid="push-setting"][data-push="on"]');
    const calls = await page.evaluate(() => window.__push.subscribes);
    check("subscribed with userVisibleOnly and the server's key as bytes (an uncompressed P-256 point)", calls.length === 1 && calls[0].userVisibleOnly === true && calls[0].keyBytes === 65 && calls[0].firstByte === 4, JSON.stringify(calls));
    check("the server has the device, and pings are switched on", /1 device subscribed/.test(await text('[data-testid="push-devices"]')) && (await page.evaluate(async () => (await window.__marginMock.settings()).push)) === true);
    await page.click('[data-testid="push-test"]');
    await page.waitForSelector('[data-testid="push-note"]');
    check("test notification: says how many devices it went to", /Sent to 1 of 1 device/.test(await text('[data-testid="push-note"]')), await text('[data-testid="push-note"]'));
    await shot("pwa-3-push-on");
    await page.click('[data-testid="push-toggle"]');
    await page.waitForSelector('[data-testid="push-setting"][data-push="off"]');
    check("switched off: unsubscribed here and on the server, pings off", (await page.evaluate(() => window.__push.unsubscribes)) === 1 && /No device is subscribed/.test(await text('[data-testid="push-devices"]')) && (await page.evaluate(async () => (await window.__marginMock.settings()).push)) === false);
  });

  // The worker's push handler, driven through the DevTools protocol (no push service involved).
  await step("push: the worker shows fixed, content-free text", async () => {
    if (!canNotify) return;
    const cdp = await ctx.newCDPSession(page);
    let registrationId = null;
    cdp.on("ServiceWorker.workerRegistrationUpdated", (e) => {
      for (const r of e.registrations) if (!r.isDeleted) registrationId = r.registrationId;
    });
    await cdp.send("ServiceWorker.enable");
    for (let i = 0; i < 40 && !registrationId; i++) await page.waitForTimeout(50);
    const shown = async () => page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => ({ title: n.title, body: n.body, url: n.data && n.data.url, tag: n.tag })));
    const deliver = async (ping) => {
      await cdp.send("ServiceWorker.deliverPushMessage", { origin: BASE, registrationId, data: JSON.stringify(ping) });
      await page.waitForTimeout(400);
    };
    await deliver({ kind: "test", n: 0, book_id: null });
    await deliver({ kind: "later_kind", n: 3, book_id: 1 });
    const list = await shown();
    const by = (tag) => list.find((n) => n.tag === tag) || {};
    check("test ping", by("margin-test").body === "Test notification" && by("margin-test").url === "/today" && list.every((n) => n.title === "Margin"), JSON.stringify(list));
    check("any other ping: fixed words and Today, nothing else", by("margin-later_kind").body === "Something is waiting on Today" && by("margin-later_kind").url === "/today", JSON.stringify(list));
    await page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).forEach((n) => n.close()));
    await cdp.detach();
  });

  await t.finish("installable shell");
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
