// Migrate from Anki (/cards/anki) against the MOCK build (see run.cjs; mock_anki.ts): the
// empty page with its earlier import; a file that isn't Anki's refused before anything is sent;
// an upload in pieces (one piece failing once and tried again) left part way and carried on in
// the same upload when the file is chosen again; the deck list (ticked unless all its cards are
// here, a deck's subdecks following it, the button counting the new cards) and the options sent
// to start; the job followed to its report (every kind of line, note types kept, the folds, the link to Questions
// with a search the cards mock finds); a collection file's hint about images; a file that can't be
// read; earlier imports opened again (Report) and forgotten (from the import's menu: right-click,
// or a long press on a phone).
// Screenshots into e2e/shots/. Exits non-zero on a failed check, a layout problem (see lib.cjs)
// or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open } = require("./lib.cjs");

(async () => {
  const t = await open();
  const { page, BASE, check, text, count, shot, step } = t;
  const mock = (fn, arg) => page.evaluate(fn, arg);
  const imports = () => mock(() => window.__marginMock.ankiImports());
  const file = (name, kb) => ({ name, mimeType: "application/octet-stream", buffer: Buffer.alloc(kb * 1024, 7) });
  // Ten pieces of 64 KiB at a quarter of a second each; the second piece fails once.
  const BIG = file("Everything slow flaky.colpkg", 640);
  const choose = (f) => page.setInputFiles('[data-testid="anki-file"]', f);

  await step("the empty page", async () => {
    await page.goto(BASE + "/cards/anki");
    await page.waitForSelector('[data-testid="anki-pick"]');
    await page.waitForSelector('[data-testid="anki-earlier"]');
    check("a way back to Questions", (await page.getAttribute('[data-testid="anki-back"]', "href")) === "/cards");
    check("Questions lit in the nav", (await text(".nav a.active")) === "Cards", await text(".nav a.active"));
    check("the earlier import listed", /Japanese\.apkg.*brought over, 820 cards/.test(await text('[data-testid="anki-earlier"]')), await text('[data-testid="anki-earlier"]'));
    await shot("anki-empty");
  });

  await step("a file that isn't Anki's", async () => {
    await choose({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
    await page.waitForSelector('[data-testid="anki-pick-error"]');
    check("refused on the page", /isn't an Anki file/.test(await text('[data-testid="anki-pick-error"]')));
    check("nothing announced to the server", (await imports()).length === 1);
  });

  await step("an upload left part way, then carried on", async () => {
    await choose(BIG);
    await page.waitForSelector('[data-testid="anki-uploading"]');
    await page.waitForFunction(() => Number(document.querySelector('[data-testid="anki-uploading"] [role="progressbar"]')?.getAttribute("aria-valuenow")) > 0);
    check("says how much is sent", /^[\d.]+ of 0\.6 MB sent$/.test(await text('[data-testid="anki-sent"]')), await text('[data-testid="anki-sent"]'));
    await shot("anki-upload");
    await page.click('.nav a[href="/stats"]');
    await page.waitForURL(/\/stats$/);
    await page.waitForTimeout(600); // the piece on its way arrives; no other is sent
    const part = (await imports()).find((m) => m.filename === BIG.name);
    check("left part way", part && part.status === "uploading" && part.received > 0 && part.received < part.size, part && `${part.status} ${part.received}/${part.size}`);
    await page.goBack();
    await page.waitForSelector('[data-testid="anki-pick"]');
    await page.waitForSelector('[data-testid="anki-earlier"]');
    check("listed as not all sent", /Everything slow flaky\.colpkg.*not all sent/.test(await text('[data-testid="anki-earlier"]')));
    await choose(BIG);
    await page.waitForSelector('[data-testid="anki-decks"]', { timeout: 20000 });
    const all = (await imports()).filter((m) => m.filename === BIG.name);
    check("carried on in the same upload, to the end", all.length === 1 && all[0].status === "ready" && all[0].received === all[0].size, JSON.stringify(all.map((m) => [m.id, m.status, m.received])));
  });

  await step("the decks and the options", async () => {
    const decks = await page.$$eval('[data-testid="anki-decks"] .anki-deck', (ls) => ls.map((l) => [l.dataset.deck, l.querySelector("input").checked]));
    check("five decks, ticked unless all their cards are here", JSON.stringify(decks) === JSON.stringify([["1001", false], ["1002", true], ["1003", true], ["1004", true], ["1005", true]]), JSON.stringify(decks));
    check("a deck all here says so", /all here already/.test(await text('[data-deck="1001"]')));
    const button = () => text('[data-testid="anki-start"]');
    check("the button counts the cards not here yet", (await button()) === "Bring 260 cards over", await button());
    await page.locator('[data-deck="1004"] input').uncheck();
    check("unticking a deck unticks the decks under it", !(await page.locator('[data-deck="1005"] input').isChecked()));
    check("and the count follows", (await button()) === "Bring 55 cards over", await button());
    await page.locator('[data-deck="1005"] input').check();
    check("a subdeck on its own", (await button()) === "Bring 140 cards over", await button());
    check("history kept by default, FSRS off", (await page.locator('[data-testid="anki-history"]').isChecked()) && !(await page.locator('[data-testid="anki-fsrs"]').isChecked()));
    await page.locator('[data-testid="anki-fsrs"]').check();
    await page.fill('[data-testid="anki-parent"]', "Anki");
    await shot("anki-decks");
    await page.click('[data-testid="anki-start"]');
    await page.waitForSelector('[data-testid="anki-importing"]');
    const opts = (await imports()).find((m) => m.filename === BIG.name).options;
    check("start sent the ticked decks and the options", JSON.stringify(opts) === JSON.stringify({ decks: [1002, 1003, 1005], history: true, fsrs: true, parent: "Anki" }), JSON.stringify(opts));
    check("progress in notes", /of \d+ notes|Starting/.test(await text('[data-testid="anki-importing"]')), await text('[data-testid="anki-importing"]'));
    await shot("anki-importing");
  });

  await step("the report", async () => {
    await page.waitForSelector('[data-testid="anki-report"]', { timeout: 10000 });
    const made = await text('[data-testid="anki-made"]');
    check("what was made", made.startsWith("Made 140 cards from 115 Anki notes, with 1960 past attempts and 23 images, in 4 new decks."), made);
    const already = await text('[data-testid="anki-already"]');
    check("what was here already", /12 cards were here already and left as they were \(12 of them came from Anki through Study Reader\)/.test(already), already);
    check("FSRS taken", /Using Anki's FSRS parameters and its desired retention of 90%/.test(await text('[data-testid="anki-fsrs-used"]')));
    check("a note type read as self-check cards", /self-check cards.*Physics formulas \(9 notes\)/.test(await text('[data-testid="anki-fallback"]')));
    check("a note type kept as one", (await text('[data-testid="anki-note-types"]')) === "Kept as note types: Words (2 notes).", await text('[data-testid="anki-note-types"]'));
    check("notes of an earlier import moved to their note type", /^1 note from an earlier import now uses its note type/.test(await text('[data-testid="anki-converted"]')));
    check("cards left out", (await text('[data-testid="anki-skipped"]')) === "3 cards couldn't be brought over.");
    await page.click('[data-testid="anki-missing"] summary');
    await page.click('[data-testid="anki-errors"] summary');
    check("the missing images, folded", (await count('[data-testid="anki-missing"] li')) === 2);
    check("why, folded", (await count('[data-testid="anki-errors"] li')) === 3);
    check("no hint for a package", (await count('[data-testid="anki-hint"]')) === 0);
    const href = await page.getAttribute('[data-testid="anki-show"]', "href");
    check("a link to the decks in Questions", href === "/cards?q=" + encodeURIComponent('"deck:Anki"'), href);
    const found = await mock((q) => window.__marginMock.cards({ q }), '"deck:Anki"');
    check("whose search finds the new cards", found.total === 6, String(found.total));
    await shot("anki-report");
  });

  await step("earlier imports", async () => {
    await page.click('[data-testid="anki-another"]');
    await page.waitForSelector('[data-testid="anki-pick"]');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="anki-earlier"] li').length === 2);
    const listed = await text('[data-testid="anki-earlier"]');
    check("both listed, newest first", /Everything slow flaky\.colpkg.*brought over, 140 cards.*Japanese\.apkg/.test(listed), listed);
    await shot("anki-earlier");
    await page.click('[data-testid="anki-earlier"] li:has-text("Japanese.apkg") button:has-text("Report")');
    await page.waitForSelector('[data-testid="anki-report"]');
    check("its report opened again", /Made 820 cards from 410 Anki notes/.test(await text('[data-testid="anki-made"]')));
    await page.click('[data-testid="anki-another"]');
    await page.waitForSelector('[data-testid="anki-pick"]');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="anki-earlier"] li').length === 2);
    const jp = '[data-testid="anki-earlier"] li:has-text("Japanese.apkg")';
    check("one button a row: Forget is in its menu", (await count(`${jp} button`)) === 1);
    const labels = await t.menuLabels(jp);
    check("an import's menu", labels.join("|") === "Open the report|Forget", labels.join("|"));
    await t.menu(jp, "Forget");
    await page.waitForFunction(() => !/Japanese/.test(document.querySelector('[data-testid="anki-earlier"]')?.textContent || ""));
    check("forgotten", !(await imports()).some((m) => m.filename === "Japanese.apkg"));
  });

  await step("a collection file: no images", async () => {
    await choose(file("collection.anki2", 100));
    await page.waitForSelector('[data-testid="anki-decks"]', { timeout: 10000 });
    check("says it holds no images", /no images/.test(await text('[data-testid="anki-decks"] p')));
    await page.click('[data-testid="anki-start"]');
    await page.waitForSelector('[data-testid="anki-report"]', { timeout: 10000 });
    check("the hint to use a package", /\.colpkg/.test(await text('[data-testid="anki-hint"]')));
    const made = await text('[data-testid="anki-made"]');
    check("no images counted when there were none", /with \d+ past attempts, in \d+ new decks\.$/.test(made), made);
    check("FSRS not taken unless asked", (await count('[data-testid="anki-fsrs-used"]')) === 0);
    const href = await page.getAttribute('[data-testid="anki-show"]', "href");
    check("the link searches the outermost decks", href === "/cards?q=" + encodeURIComponent('"deck:Physics" OR "deck:Spanish"'), href);
    await shot("anki-collection");
  });

  await step("a file that can't be read", async () => {
    await page.click('[data-testid="anki-another"]');
    await page.waitForSelector('[data-testid="anki-pick"]');
    await choose(file("broken.apkg", 10));
    await page.waitForSelector('[data-testid="anki-error"]', { timeout: 10000 });
    check("says why", /isn't an Anki collection/.test(await text('[data-testid="anki-error"]')), await text('[data-testid="anki-error"]'));
    check("nothing to carry on", (await count('[data-testid="anki-resume"]')) === 0);
    await shot("anki-broken");
    await page.click('[data-testid="anki-retry"]');
    await page.waitForSelector('[data-testid="anki-pick"]');
    await page.waitForFunction(() => /broken\.apkg/.test(document.querySelector('[data-testid="anki-earlier"]')?.textContent || ""));
    check("listed as failed", /broken\.apkg.*failed/.test(await text('[data-testid="anki-earlier"]')));
  });

  await t.finish("anki");
})();
