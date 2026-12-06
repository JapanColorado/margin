// Make a deck and Improve with Claude (/questions, /questions/drafts/:id) against the MOCK build
// (see run.cjs; mock_drafts.ts): a deck asked for from a book's section, the draft written by a
// job and listed under Questions meanwhile; the draft with a calculation the Verifier failed
// (flagged, unticked, the checks shown), each card's menu (right-click, or a long press: Tick or
// Untick, Edit, Drop), that card changed by hand, another dropped, a follow-up to
// Claude ("drop #1", rename), and saving into the deck; improving cards chosen in the browser (a
// rewrite beside the card as it is, a split, a card kept), applied, and one rewrite undone from the
// card; a request that fails, tried again, and a draft discarded.
// Screenshots into e2e/shots/. Exits non-zero on a failed check, a layout problem (see lib.cjs)
// or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open } = require("./lib.cjs");

(async () => {
  const t = await open();
  const { page, BASE, VIEW, check, text, count, shot, step } = t;
  const phone = VIEW === "phone";
  const mock = (fn, arg) => page.evaluate(fn, arg);
  const rows = phone ? '[data-testid="card-list"] > li' : '[data-testid="card-table"] tbody tr';
  const item = (n) => `[data-testid="draft-item-${n}"]`;
  // Where a card's menu is opened: its proposal, not its tick box (a right-click there is the browser's).
  const card = (n) => `${item(n)} :is(.dpart, .dcompare)`;
  const near = async (n) => card(n);
  const ready = () => page.waitForSelector('[data-testid="draft-page"][data-status="ready"]', { timeout: 15000 });
  const saveText = () => text('[data-testid="draft-save"]');

  await step("make a deck from a book's section", async () => {
    await page.goto(BASE + "/questions");
    await page.waitForSelector(rows);
    await page.click('[data-testid="make-deck-open"]');
    await page.waitForSelector('[data-testid="make-deck"]');
    check("nothing to send yet", await page.isDisabled('[data-testid="make-start"]'));
    await page.fill('[data-testid="make-description"]', "The traps in conditional probability");
    await page.check('[data-testid="make-from-book"]');
    await page.waitForSelector('[data-testid="make-chapter"]');
    await page.selectOption('[data-testid="make-chapter"]', "6");
    await page.waitForSelector('[data-testid="make-section"]');
    await page.selectOption('[data-testid="make-section"]', "602");
    await page.fill('[data-testid="make-parent"]', "Probability");
    await shot("drafts-make");
    await page.click('[data-testid="make-start"]');
    await page.waitForURL(/\/questions\/drafts\/\d+$/);
    await page.waitForSelector('[data-testid="draft-writing"]');
    check("the job shown while Claude writes", /Writing cards with Claude/.test(await text('[data-testid="draft-writing"]')), await text('[data-testid="draft-writing"]'));
    check("where it came from", /section 2 of Conditional Probability/.test(await text(".page-head")), await text(".page-head"));
    await shot("drafts-writing");
    // In the page (a reload would start the mock afresh).
    await page.click('.crumbs a[href="/questions"]');
    await page.waitForSelector('[data-testid="drafts-line"]');
    check("listed under Questions meanwhile", /The traps in conditional probability\s*being written/.test(await text('[data-testid="drafts-line"]')), await text('[data-testid="drafts-line"]'));
    await page.click('[data-testid^="draft-link-"]');
    await ready();
  });

  await step("the draft: a flagged card, changed by hand; one dropped", async () => {
    check("Claude's note", /did not pass the check: see #3/.test(await text('[data-testid="draft-note"]')));
    check("six proposals, one failed", /6 proposals, 1 failed the check/.test(await text('[data-testid="draft-summary"]')), await text('[data-testid="draft-summary"]'));
    check("#3 flagged and unticked", (await page.getAttribute(item(3), "data-flagged")) === "1" && !(await page.isChecked(`${item(3)} [data-testid="draft-tick"]`)));
    check("the checks say what failed", /stated answer:.*1\/13.*blind solver:.*1\/221/s.test(await text(`${item(3)} [data-testid="verifier-checks"]`)), await text(`${item(3)} [data-testid="verifier-checks"]`));
    check("a passed calculation shows its checks", /exact answer:.*1\/3/.test(await text(`${item(2)} [data-testid="verifier-checks"]`)));
    check("the others ticked", await page.isChecked(`${item(1)} [data-testid="draft-tick"]`));
    check("a fill-in counts its two cards", /and 1 more card/.test(await text(item(5))));
    check("the deck under the parent asked for", (await page.inputValue('[data-testid="draft-deck"]')) === "Probability::Conditional Probability");
    check("saving adds the ticked cards: 6", (await saveText()) === "Add 6 cards", await saveText());
    await shot("drafts-flagged");
    check("no Edit or Drop buttons on the cards: they are in each card's menu", (await count('.ditems [data-testid="draft-edit"], .ditems [data-testid="draft-drop"]')) === 0);
    const m = await t.openMenu(await near(3));
    const labels = (await m.getByRole("menuitem").allTextContents()).map((x) => x.trim());
    check("an unticked card's menu", labels.join("|") === "Tick|Edit|Drop", labels.join("|"));
    await shot("drafts-item-menu", false);
    await page.keyboard.press("Escape");
    await m.waitFor({ state: "detached" });
    check("a ticked card's menu", (await t.menuLabels(await near(1))).join("|") === "Untick|Edit|Drop");
    await t.menu(await near(3), "Edit");
    await page.waitForSelector('[data-testid="draft-item-editor"]');
    await page.fill(`${item(3)} [data-field="answer"]`, "1/221");
    await shot("drafts-edit-item", false);
    await page.click('[data-testid="draft-item-save"]');
    await page.waitForSelector('[data-testid="draft-item-editor"]', { state: "detached" });
    check("my version kept and ticked", /Changed by you/.test(await text(item(3))) && (await page.isChecked(`${item(3)} [data-testid="draft-tick"]`)) && /1\/221/.test(await text(item(3))));
    check("now 7 cards", (await saveText()) === "Add 7 cards", await saveText());
    await t.menu(await near(6), "Drop");
    await page.waitForSelector(item(6), { state: "detached" });
    check("dropped", (await saveText()) === "Add 6 cards", await saveText());
    await t.menu(await near(4), "Untick");
    await page.waitForFunction(() => document.querySelector('[data-testid="draft-save"]')?.textContent === "Add 5 cards");
    await page.click(`${item(4)} [data-testid="draft-tick"]`);
    await page.waitForFunction(() => document.querySelector('[data-testid="draft-save"]')?.textContent === "Add 6 cards");
    check("ticking counts", true);
  });

  await step("a follow-up, then saving", async () => {
    await page.fill('[data-testid="draft-feedback"]', "drop #1, and rename the deck");
    await page.click('[data-testid="draft-ask"]');
    await page.waitForSelector('[data-testid="draft-page"][data-status="pending"]');
    check("Claude on it", /Claude is on it/.test(await text(".dasks")));
    await ready();
    check("#1 dropped", (await count(item(1))) === 0 && /done/.test(await text(".dasks")));
    check("the deck renamed", (await page.inputValue('[data-testid="draft-deck"]')) === "Conditional probability, the traps");
    check("my changed card kept", /Changed by you/.test(await text(item(3))));
    await shot("drafts-after-ask");
    await page.click('[data-testid="draft-save"]');
    await page.waitForURL(/\/questions\?q=/);
    await page.waitForSelector(rows);
    await page.waitForTimeout(300);
    check("Questions shows the new deck", decodeURIComponent(new URL(page.url()).searchParams.get("q")) === '"deck:Conditional probability, the traps"', page.url());
    check("its five cards", (await count(rows)) === 5, String(await count(rows)));
    check("the draft gone", (await count('[data-testid="drafts-line"]')) === 0);
    const made = await mock(async () => (await window.__marginMock.cards({ q: '"deck:Conditional probability, the traps"' })).cards);
    check("my answer saved, linked to the book", made.some((c) => c.type === "calculation" && /both are aces/.test(c.question)) && made.every((c) => c.book_id === 1));
  });

  await step("improve cards chosen in the browser", async () => {
    await page.goto(BASE + "/questions?q=deck%3APhysics");
    await page.waitForSelector(rows);
    await page.waitForTimeout(300);
    for (let i = 0; i < 3; i++) await page.locator(`${rows} input[type=checkbox]`).nth(i).check();
    const ids = await mock(async () => (await window.__marginMock.cards({ q: "deck:Physics", sort: "added", desc: true })).cards.map((c) => c.id));
    await page.click('[data-testid="bulk-improve"]');
    await page.waitForSelector('[data-testid="improve"]');
    await page.fill('[data-testid="improve-instructions"]', "make them harder");
    await shot("drafts-improve-ask", false);
    await page.click('[data-testid="improve-start"]');
    await page.waitForURL(/\/questions\/drafts\/\d+$/);
    await ready();
    check("a rewrite beside the card as it is", (await count(`${item(1)} .dcompare`)) === 1 && /Now.*Proposed/s.test(await text(item(1))) && /Calculation/.test(await text(item(1))));
    check("a split into two", /Split into 2/.test(await text(item(2))));
    check("one kept as it is", /Kept as it is/.test(await text(item(3))) && (await count(`${item(3)} [data-testid="draft-tick"]`)) === 0);
    check("a rewrite's menu keeps the card as it is instead of dropping", (await t.menuLabels(await near(1))).join("|") === "Untick|Edit|Keep as it is");
    check("saving applies two rewrites", (await saveText()) === "Apply 2 rewrites", await saveText());
    check("no deck to name (nothing new)", (await count('[data-testid="draft-deck"]')) === 0);
    await shot("drafts-improve");
    await page.click('[data-testid="draft-save"]');
    await page.waitForURL(/\/questions\?q=qid/);
    await page.waitForSelector(rows);
    await page.waitForTimeout(300);
    check("the changed cards listed (the two rewritten, the split's new one)", (await count(rows)) === 3, String(await count(rows)));
    const first = await mock((id) => window.__marginMock.card(id), ids[0]);
    check("rewritten, keeping its schedule", first.type === "calculation" && first.rewritten_at !== null);
    await page.click(`[data-testid="card-row-${ids[0]}"]`);
    await page.waitForSelector('[data-testid="card-rewritten"]');
    await shot("drafts-rewritten-card");
    await page.click('[data-testid="undo-rewrite"]');
    await page.waitForSelector('[data-testid="card-rewritten"]', { state: "detached" });
    const back = await mock((id) => window.__marginMock.card(id), ids[0]);
    check("the rewrite undone", back.type !== "calculation" && back.rewritten_at === null, back.type);
  });

  await step("a request that fails, tried again; a draft discarded", async () => {
    await page.goto(BASE + "/questions");
    await page.waitForSelector(rows);
    await page.click('[data-testid="make-deck-open"]');
    await page.fill('[data-testid="make-description"]', "nothing usable here");
    await page.check('[data-testid="make-from-text"]');
    await page.fill('[data-testid="make-material"]', "Some notes on Bayes' rule.");
    await page.click('[data-testid="make-start"]');
    await page.waitForURL(/\/questions\/drafts\/\d+$/);
    await page.waitForSelector('[data-testid="draft-page"][data-status="error"]', { timeout: 15000 });
    check("says what went wrong", /could not be read as cards/.test(await text('[data-testid="draft-error"]')));
    await shot("drafts-error");
    await page.click('[data-testid="draft-retry"]');
    await ready();
    check("written on the second try", (await count('[data-testid^="draft-item-"]')) === 6);
    await page.click('[data-testid="draft-discard"]');
    await page.click('[data-testid="draft-discard-ok"]');
    await page.waitForURL(/\/questions$/);
    check("discarded", (await mock(() => window.__marginMock.deckDrafts())).length === 0);
  });

  await t.finish("drafts");
})();
