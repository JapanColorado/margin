// Browsing as last seen, against the MOCK build (see run.cjs), with the service worker on (?sw=1)
// so that the app can be reloaded while offline: online, visit the Library, a book's page (and
// keep its next sections for offline reading there), a chapter's page and Today; go offline; move
// to each again within the app and check it shows what was seen, under "Offline: as of …", with
// every control that changes something turned off and only the kept sections opening; Today
// shows its copy under the offline practice and reading; a page never seen offers nothing but its
// error; the Library opened afresh offline is still as last seen; back online, the pages are the
// server's again.
//
// "Offline" is the browser's own offline mode (context.setOffline): navigator.onLine is false and
// the mock refuses every call, as an unreachable server would. A reload restarts the mock's
// memory, but the pages kept as last seen are in IndexedDB and survive it.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open } = require("./lib.cjs");

// Read a store of the app's IndexedDB database from the page.
const idb = (page, store) =>
  page.evaluate(
    (name) =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open("margin-offline");
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const all = req.result.transaction(name).objectStore(name).getAll();
          all.onsuccess = () => resolve(all.result);
          all.onerror = () => reject(all.error);
        };
      }),
    store,
  );

(async () => {
  const t = await open();
  const { page, ctx, BASE, check, text, count, shot, step, menuLabels } = t;
  const asOf = '[data-testid="offline-as-of"]';
  // A client-side move keeps the mock's state and needs no network (a full load would reset it).
  const go = (url) =>
    page.evaluate((u) => {
      history.pushState({}, "", u);
      dispatchEvent(new PopStateEvent("popstate"));
    }, url);
  const nav = (label) => page.locator(`.nav a:has-text("${label}")`).click();
  let keptIds = [];

  // ---------------------------------------------------------------- online: the pages seen
  await step("online: the Library, a book (its next sections kept), a chapter and Today", async () => {
    await page.goto(BASE + "/?sw=1");
    await page.waitForSelector('.lib-row[data-book-id="1"]');
    await page.waitForSelector('html[data-sw="ready"]', { timeout: 30000 });
    check("online: no offline line", (await count(asOf)) === 0);
    await go("/books/1");
    await page.waitForSelector('[data-testid="book-page"][data-book-id="1"]');
    await page.waitForSelector('[data-testid="keep-reading-keep"]');
    await page.selectOption('[data-testid="keep-reading-n"]', "3");
    await page.click('[data-testid="keep-reading-keep"]');
    await page.waitForSelector('[data-testid="reading-kept"]', { timeout: 30000 });
    keptIds = (await idb(page, "reading")).flatMap((r) => r.units.map((u) => u.view.id));
    check("the book's next sections are kept on the device", keptIds.includes(601), keptIds.join(","));
    check("online: the book's controls are on", !(await page.locator('[data-testid="mode-switch"]').isDisabled()) && (await count('[data-testid="book-read-aloud"]')) === 1);
    await go("/chapters/6");
    await page.waitForSelector('[data-testid="reader-contents"]');
    check("online: every section opens", (await count('[data-testid="reader-contents"] a.reader-entry')) === (await count('[data-testid="reader-contents"] li')));
    await nav("Today");
    await page.waitForSelector('[data-testid="today-books"]');
    check("online: Today has its own Start practice and keep control", (await count('[data-testid="today-practice"]')) === 1 && (await count('[data-testid="offline-keep"]')) === 1);
    const views = (await idb(page, "views")).map((v) => v.key);
    check("the pages seen are kept as last seen", ["books:[]", "book:[1]", "chapter:[6]", "readerContents:[6]", "today:[]"].every((k) => views.includes(k)), views.join(" "));
  });

  await ctx.setOffline(true);

  // ---------------------------------------------------------------- offline: each page as last seen
  await step("offline: the Library as last seen", async () => {
    await nav("Library");
    await page.waitForSelector(asOf);
    check("the line says when it was seen", /^Offline: as of \w{3} \d+, \d+:\d+/.test(await text(asOf)), await text(asOf));
    check("the books are there", (await count('.lib-row[data-book-id="1"]')) === 1);
    check("no error on the page", (await count("main .note-bad")) === 0);
    check("Add book is off", await page.locator('[data-testid="add-book"]').isDisabled());
    const live = await count('.lib-row [data-testid="book-next"] button:not([disabled])');
    check("no row's button starts anything", live === 0, String(live));
    const labels = await menuLabels('.lib-row[data-book-id="1"]');
    check("a row's menu has no Delete", !labels.some((l) => /Delete/.test(l)) && labels.includes("Open"), labels.join(" | "));
    await shot("offline-browse-1-library");
  });

  await step("offline: the book's page as last seen, read-only", async () => {
    await go("/books/1");
    await page.waitForSelector('[data-testid="book-page"][data-book-id="1"]');
    await page.waitForSelector(asOf);
    check("the book is there, with its chapters", (await count('[data-testid="book-chapters"] tr[data-chapter-id]')) > 0);
    check("the mode switch is off", await page.locator('[data-testid="mode-switch"]').isDisabled());
    check("Delete this book is off", await page.locator('[data-testid="book-delete"] button').isDisabled());
    check("Keep for offline is off", await page.locator('[data-testid="keep-reading-keep"]').isDisabled());
    check("no Read aloud", (await count('[data-testid="book-read-aloud"]')) === 0);
    // Only what changes nothing on the server stays on: the kept sections' Remove, the appendices' fold.
    const live = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="book-page"] button:not([disabled])')].map((b) => (b.textContent || "").trim()).filter((l) => !/^(Remove|Show the|Hide the)/.test(l)),
    );
    check("no button that changes the book is on", live.length === 0, live.join(" | "));
    if (await count('a[data-testid="book-continue"]')) check("Continue reading opens a kept section", keptIds.includes(Number(((await page.getAttribute('a[data-testid="book-continue"]', "href")) || "").split("/").pop())));
    const labels = await menuLabels('tr[data-chapter-id="6"]');
    check("a chapter's menu has only Open", labels.join("|") === "Open", labels.join(" | "));
    await shot("offline-browse-2-book");
  });

  await step("offline: the chapter's page, only the kept sections open", async () => {
    await go("/chapters/6");
    await page.waitForSelector('[data-testid="reader-contents"]');
    await page.waitForSelector(asOf);
    const rows = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="reader-contents"] li[data-unit]')].map((li) => ({
        id: Number(li.getAttribute("data-unit")),
        link: !!li.querySelector("a.reader-entry"),
        off: !!li.querySelector('[data-testid="unit-not-kept"]'),
      })),
    );
    check("each section opens if and only if it is kept, and one not kept says so", rows.every((r) => r.link === keptIds.includes(r.id) && r.off === !r.link), JSON.stringify(rows));
    check("both kinds in the chapter", rows.some((r) => r.link) && rows.some((r) => r.off), JSON.stringify(rows));
    const labels = await menuLabels('li[data-unit="601"]');
    check("a kept section's menu has Open, nothing to mark", labels.join("|") === "Open", labels.join(" | "));
    await shot("offline-browse-3-chapter");
  });

  await step("offline: Today as last seen, under what is kept", async () => {
    await nav("Today");
    await page.waitForSelector(asOf);
    await page.waitForSelector('[data-testid="offline-reading"]');
    check("the books as last seen", (await count('[data-testid="today-books"] .book-row')) > 0);
    check("the kept book, to go on reading", /Continue reading/.test(await text('[data-testid="offline-reading"]')));
    check("offline practice: nothing kept", (await count('[data-testid="offline-nothing"]')) === 1);
    check("no online Start practice or keep control", (await count('[data-testid="today-practice"]')) === 0 && (await count('[data-testid="offline-keep"]')) === 0);
    check("no Prepare now on", (await count('[data-testid="book-prepare"]:not([disabled])')) === 0);
    check("book 1's next section opens (it is kept)", (await count('.book-row[data-book-id="1"] a[data-testid="book-read"]')) === 1);
    await shot("offline-browse-4-today");
  });

  await step("offline: a page never seen has only its error", async () => {
    await go("/chapters/8");
    await page.waitForSelector("main .note-bad");
    check("no offline line without a copy", (await count(asOf)) === 0);
  });

  // In a second tab: on a phone the long presses above went through a DevTools session of their
  // own, and with one attached a page loaded again reports itself online whatever the context says.
  await step("offline: opened again, the Library is still as last seen", async () => {
    const tab = await ctx.newPage();
    tab.on("console", (m) => m.type() === "error" && t.errors.push("console (second tab): " + m.text()));
    tab.on("pageerror", (e) => t.errors.push("pageerror (second tab): " + e.message));
    await tab.goto(BASE + "/");
    await tab.waitForSelector(asOf);
    check("the books, from the device", (await tab.locator('.lib-row[data-book-id="1"]').count()) === 1 && (await tab.locator('[data-testid="add-book"]').isDisabled()));
    await tab.close();
  });

  // ---------------------------------------------------------------- back online
  await step("back online: the server's pages again", async () => {
    await nav("Library");
    await page.waitForSelector(asOf);
    await ctx.setOffline(false);
    await page.waitForFunction((sel) => !document.querySelector(sel), asOf);
    check("Add book is on again", !(await page.locator('[data-testid="add-book"]').isDisabled()));
    await go("/books/1");
    await page.waitForSelector('[data-testid="book-read-aloud"]');
    check("the book's page is the server's", (await count(asOf)) === 0 && !(await page.locator('[data-testid="mode-switch"]').isDisabled()));
  });

  await t.finish("offline-browse");
})();
