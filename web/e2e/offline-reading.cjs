// Offline reading against the MOCK build (see run.cjs), with the service worker on (?sw=1) so that
// the Reader can be reloaded while offline: on book 1's page, keep its next sections (6.1 and 6.2;
// 6.3 has no questions written, so the list stops there); go offline; read 6.1 from the device:
// a question on what was just read, a reload in the middle, a prediction whose held-back passage
// is on the device only sealed until it is answered, the problem after the worked example; the
// highlights kept with it, a note written and another edited; Next into 6.2; come back online,
// where leaving the Reader syncs it all; check the mock server has each answer, the section read
// and the notes, once.
//
// "Offline" here is the browser's own offline mode (context.setOffline): navigator.onLine is
// false and the mock refuses every call, as the server would be unreachable.
//
// Screenshots into e2e/shots/. Exits non-zero on a failed check, a layout problem (see
// lib.cjs) or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open, fillAnswer } = require("./lib.cjs");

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
const unseal = (blob) => JSON.parse(Buffer.from(blob, "base64").toString());

(async () => {
  const t = await open();
  const { page, ctx, BASE, VIEW, check, text, count, shot, step } = t;
  const phone = VIEW === "phone";
  const stop = (kind) => `[data-testid="reader-stop"][data-kind="${kind}"]`;
  const flow = () => text('[data-testid="reader-unit"]');
  const confidence = (scope, n) => page.locator(`${scope} .conf-btn`).nth(n - 1).click();
  const answered = (itemId) => page.waitForSelector(`.reader-question[data-item-id="${itemId}"][data-answered="1"]`);
  const highlights = (name) => page.evaluate((n) => (CSS.highlights.get(n) ? CSS.highlights.get(n).size : 0), name);
  const tap = async (sel) => {
    const el = page.locator(sel).first();
    if (phone) await el.tap();
    else await el.click();
  };
  // A note's Edit: a button on a phone, its right-click menu on a desktop.
  const act = async (scope, testid, label) => {
    const el = page.locator(scope).first();
    if (phone) await el.locator(`[data-testid="${testid}"]`).first().click();
    else await t.menu(el, label);
  };
  // Select `len` characters of a block's text from `from` (as dragging over it would).
  const select = async (block, from, len) => {
    await page.evaluate(
      ([i, a, n]) => {
        const el = document.querySelector(`.reader-flow [data-i="${i}"]`);
        el.scrollIntoView({ block: "center" });
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode();
        while (node && node.textContent.length < a + n) node = walker.nextNode();
        const r = document.createRange();
        r.setStart(node, a);
        r.setEnd(node, a + n);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
      },
      [block, from, len],
    );
    await page.waitForSelector('[data-testid="selection-popup"]');
  };

  // ---------------------------------------------------------------- online: keep the next sections
  await step("keep: the next sections of book 1, as far as their questions are written", async () => {
    await page.goto(BASE + "/books/1?sw=1");
    await page.waitForSelector('[data-testid="keep-reading-keep"]');
    await page.waitForSelector('html[data-sw="ready"]', { timeout: 30000 });
    check("the book's page offers to keep its next sections", /^Keep the next 5 for offline$/.test(await text('[data-testid="keep-reading-keep"]')), await text('[data-testid="keep-reading-keep"]'));
    await page.click('[data-testid="keep-reading-keep"]');
    await page.waitForSelector('[data-testid="reading-kept"]', { timeout: 20000 });
    const kept = await text('[data-testid="reading-kept"]');
    check("says what is kept, and that the next ones have no questions yet", /^2 sections kept on this device/.test(kept) && /no questions written yet/.test(kept), kept);
    const [r] = await idb(page, "reading");
    check("the sections are on the device, in the order of reading", r && r.book_id === 1 && r.units.map((u) => u.view.id).join() === "601,602", JSON.stringify(r?.units.map((u) => u.view.id)));
    const u = r.units[0];
    const view = JSON.stringify(u.view);
    check("what a prediction holds back is not in the section as kept", !/There are three even results/.test(view) && u.view.blocks.some((b) => b.type === "hidden"));
    const seal = unseal(u.sealed["7602"]);
    check("it travels in the prediction's seal, with its key", seal.blocks.some((b) => /There are three even results/.test(b.md)) && Math.abs(seal.key.exact - 1 / 3) < 1e-9, JSON.stringify(seal.key));
    check("no answer in a question as kept", !/"exact":0\.33/.test(view) && !/correct_index":\d/.test(JSON.stringify(u.view.stops.map((s) => s.item))));
    check("the highlights kept with it", u.marks.notes.length === 1 && u.marks.passages.length === 1);
    await shot("offline-reading-1-kept");
  });

  // ---------------------------------------------------------------- offline: read 6.1
  await step("offline: the kept section opens from the book's page", async () => {
    await ctx.setOffline(true);
    await page.click('[data-testid="keep-reading-read"]');
    await page.waitForURL(/\/read\/601$/);
    await page.waitForSelector('[data-testid="offline-reader-banner"]');
    await page.waitForSelector('[data-testid="reader-unit"]');
    check("the banner says it is read offline", /Reading offline\./.test(await text('[data-testid="offline-reader-banner"]')));
    check("the book's text, up to the first question", /Sometimes we learn something/.test(await flow()) && !/Take a fair six-sided die/.test(await flow()));
    check("no chats and no read-aloud offline; Notes stays", (await count('[data-testid="reader-ask"], [data-testid="reader-chats"], [data-testid="read-aloud"]')) === 0 && (await count('[data-testid="reader-notes"]')) === 1);
    await page.waitForFunction(() => CSS.highlights.get("margin-chat")?.size === 1 && CSS.highlights.get("margin-note")?.size === 1);
    check("the highlights kept with it are shown", (await highlights("margin-note")) === 1 && (await highlights("margin-chat")) === 1);
    const events = await idb(page, "events");
    check("opening it is recorded", events.some((q) => q.event.kind === "open" && q.event.unit_id === 601));
    await shot("offline-reading-2-open");
  });

  await step("offline: a question on what was just read, graded on the device", async () => {
    const s = stop("recall");
    await page.locator(`${s} .choice`).nth(1).click();
    await confidence(s, 3);
    await page.locator(`${s} button:has-text("Check")`).click();
    await answered(7601);
    const r = await text(`${s} [data-testid="reader-result"]`);
    check("graded as online: not right, with the note on this mistake", /Not right/.test(r) && /the bar keeps the cases/.test(await text(`${s} [data-testid="reader-note"]`)), r);
    const ev = (await idb(page, "events")).find((q) => q.event.kind === "read" && q.event.item_id === 7601);
    check("the answer is recorded to sync", !!ev && ev.event.choice_index === 1 && ev.event.confidence === 3, JSON.stringify(ev?.event));
    check("the text goes on to the prediction", (await count(stop("predict"))) === 1 && /Take a fair six-sided die/.test(await flow()));
  });

  await step("offline: a reload keeps what was answered", async () => {
    await page.reload();
    await page.waitForSelector('[data-testid="offline-reader-banner"]');
    await page.waitForSelector('[data-testid="reader-unit"]');
    await answered(7601);
    check("the answer is still there, and the text up to the prediction", (await count(stop("predict"))) === 1 && /Not right/.test(await text(`${stop("recall")} [data-testid="reader-result"]`)));
    check("opened once, not twice", (await idb(page, "events")).filter((q) => q.event.kind === "open").length === 1);
  });

  await step("offline: the prediction's passage appears once it is answered", async () => {
    const s = stop("predict");
    check("the book's answer is held back", !/There are three even results/.test(await flow()));
    await fillAnswer(page, `${s} .input-answer`, "1/2");
    await confidence(s, 2);
    await page.locator(`${s} button:has-text("Check")`).click();
    await answered(7602);
    const r = await text(`${s} [data-testid="reader-result"]`);
    check("graded on the device, with the exact value", /Not right/.test(r) && /0\.3333/.test(r), r);
    await page.waitForSelector(".reader-block.is-answer");
    check("the held-back passage appears", /There are three even results/.test(await flow()));
    await shot("offline-reading-3-predicted");
  });

  await step("offline: the problem after the worked example", async () => {
    const s = stop("example");
    await page.waitForSelector(s);
    await fillAnswer(page, `${s} .input-answer`, "1/8");
    await confidence(s, 2);
    await page.locator(`${s} button:has-text("Check")`).click();
    await answered(7611);
    check("graded, the working shown after the answer", /Not right/.test(await text(`${s} [data-testid="reader-result"]`)) && /four have at least two heads/.test(await text(s)));
  });

  await step("offline: a note written, another edited", async () => {
    await select(1, 0, 40);
    check("a selection offers a note, not a chat", (await count('[data-testid="sel-note"]')) === 1 && (await count('[data-testid="sel-ask"]')) === 0);
    await tap('[data-testid="sel-note"]');
    await page.waitForSelector('[data-testid="note-new"]');
    check("the panel has only the notes offline", (await count('[data-testid="chat-tab-chat"], [data-testid="chat-tab-list"], [data-testid="notes-export"]')) === 0);
    await page.fill('[data-testid="note-body"]', "Written without a connection.");
    await tap('[data-testid="note-save"]');
    await page.waitForSelector('[data-testid="note-new"]', { state: "detached" });
    await page.waitForFunction(() => CSS.highlights.get("margin-note")?.size === 2);
    check("the new note is highlighted", (await highlights("margin-note")) === 2);
    const old = '[data-testid="note-item"]:has-text("Not the same as")';
    await act(old, "note-edit", "Edit");
    await page.fill('[data-testid="note-edit-body"]', "Edited offline: the share of the B cases.");
    await page.locator('[data-testid="note-edit-save"]').first().click();
    await page.waitForSelector('[data-testid="note-edit-body"]', { state: "detached" });
    check("the edit is shown", /Edited offline/.test(await text('[data-testid="chat-panel"]')));
    const kinds = (await idb(page, "events")).map((q) => q.event.kind);
    check("both are recorded to sync", kinds.includes("note_new") && kinds.includes("note_edit"), kinds.join());
    await shot("offline-reading-4-notes", false);
    await tap('[data-testid="chat-close"]');
  });

  await step("offline: Next goes on to the next kept section", async () => {
    await page.waitForSelector('[data-testid="reader-end"]');
    await page.locator('[data-testid="reader-end"] button:has-text("Next")').click();
    await page.waitForSelector('[data-testid="reader-unit"][data-unit="602"]');
    check("6.2, from the device", /6\.2 Order matters/.test(await text(".reader-title")) && (await count('[data-testid="offline-reader-banner"]')) === 1);
    const done = (await idb(page, "events")).find((q) => q.event.kind === "done");
    check("finishing 6.1 is recorded, with the time spent", !!done && done.event.unit_id === 601 && done.event.seconds >= 0, JSON.stringify(done?.event));
    await shot("offline-reading-5-next");
  });

  // ---------------------------------------------------------------- back online: the sync
  await step("online again: leaving the Reader syncs what was done, once", async () => {
    const waiting = (await idb(page, "events")).length;
    await ctx.setOffline(false);
    check("nothing is synced while the Reader reads from the device", (await idb(page, "events")).length === waiting);
    // Moving within the app (a reload would start the mock's memory again).
    await page.evaluate(() => {
      history.pushState({}, "", "/today");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    for (let i = 0; i < 300 && (await idb(page, "events")).length; i++) await page.waitForTimeout(100);
    check("the events are gone from the device", (await idb(page, "events")).length === 0);
    // The kept sections are taken again after the sync; wait for that too.
    for (let i = 0; i < 100 && (await idb(page, "reading"))[0]?.units[0]?.view.id === 601; i++) await page.waitForTimeout(100);
    const server = await page.evaluate(async () => {
      const m = window.__marginMock;
      const u = await m.readerUnit(601).catch(() => null);
      const unit = await m.readerContents(6);
      const notes = await m.bookNotes(1);
      return {
        read: unit.units.find((x) => x.id === 601)?.read_at ?? null,
        held: u ? u.blocks.filter((b) => b.type === "hidden").length : -1,
        notes: notes.notes.map((n) => n.body),
      };
    });
    check("the server has 6.1 read", server.read !== null, JSON.stringify(server));
    check("and the prediction answered: nothing held back now", server.held === 0, JSON.stringify(server));
    check("the new note and the edit", server.notes.includes("Written without a connection.") && server.notes.some((b) => /^Edited offline/.test(b)), server.notes.join(" | "));
    check("one new note, not two", server.notes.filter((b) => b === "Written without a connection.").length === 1);
    const [r] = await idb(page, "reading");
    check("the kept sections taken again from where the reading now is", r && r.units[0].view.id !== 601 && !r.units.some((x) => Object.keys(x.answers).length), JSON.stringify(r?.units.map((x) => x.view.id)));
    await shot("offline-reading-6-synced");
  });

  await t.finish();
})();
