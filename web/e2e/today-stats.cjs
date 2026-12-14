// Today and Stats, against the MOCK build (see run.cjs): Today's counts across books and decks,
// Start practice and Continue reading, the streak, goal and XP, one line per book (no buttons; its
// right-click menu, a long press on a phone, has Open, Continue reading, Practise and the map; an
// unseen test ready is named on it), a deck started from its ▶ and its menu (Practise, Show its
// cards), and nothing more (no plan, preparing card, week or calendar), within about a screen on a
// phone; the Reader's entry in the bar; Stats, one page, for everything, one deck and one book: in
// order practice and memory (charts drawn, the coming week, the one practice calendar, the
// concepts' recall chance; the cards' spread folded), reading by book and chapter,
// self-judgement, unseen test results, rewards with achievements; a deck shows only its cards.
// The unseen test opened from Today; no list of tests. Screenshots into e2e/shots/. Exits
// non-zero on a failed check, a layout problem (see lib.cjs) or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open } = require("./lib.cjs");

(async () => {
  const t = await open();
  const { page, BASE, check, text, count, shot, step } = t;
  // Canvases drawn with something on them (more than a blank).
  const drawn = (sel) =>
    page.$$eval(sel, (cs) =>
      cs.map((c) => {
        const ctx = c.getContext("2d");
        if (!c.width || !c.height) return 0;
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        let n = 0;
        for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++;
        return n;
      }),
    );

  await step("today: counts, the two buttons, rewards, the books and the decks, and nothing else", async () => {
    await page.goto(BASE + "/today");
    await page.waitForSelector('[data-testid="today-practice"]');
    await page.waitForSelector('[data-testid="player"]');
    await page.waitForSelector('[data-testid="today-decks"]');
    await page.waitForSelector('[data-testid="today-books"]');
    // One number, today's share: both sides, due and new.
    const c = await page.evaluate(() => window.__marginMock.today().then((v) => v.practice));
    const shown = await text('[data-testid="today-due"]');
    check("today: today's share from both sides", c.due > 0 && c.cards_due > 0 && c.cards_new > 0 && Number(shown) === c.due + c.cards_due + c.practice + c.prove + c.cards_new && (await count('[data-testid="today-new"]')) === 0, `${shown} / ${JSON.stringify(c)}`);
    check("today: Start practice covers everything", (await page.getAttribute('[data-testid="today-start"]', "href")) === "/practice?all=1");
    check("today: Continue reading opens the next section", /^\/read\/\d+$/.test(await page.getAttribute('[data-testid="today-continue"]', "href")));
    check("today: streak, daily goal and XP", /day/.test(await text('[data-testid="streak"]')) && /\d+ \/ \d+/.test(await text('[data-testid="goal"]')) && /XP/.test(await text('[data-testid="player"]')));
    const book1 = '[data-testid="today-books"] .book-row[data-book-id="1"]';
    check("today: one line per book", (await count('[data-testid="today-books"] .book-row')) === 3); // the Read-only book (3) has one too
    check(
      "today: a book's line opens its next section and its page, with no buttons",
      /^\/read\/\d+$/.test(await page.getAttribute(`${book1} [data-testid="book-read"]`, "href")) &&
        (await page.getAttribute(`${book1} .book-row-title`, "href")) === "/books/1" &&
        (await count(`[data-testid="today-books"] .book-row .btn:not([data-testid="book-prepare"])`)) === 0,
    );
    check("today: what waits for the book", /\d+ waiting · \d+ new/.test(await text(`${book1} [data-testid="book-waiting"]`)), await text(`${book1} [data-testid="book-waiting"]`));
    check(
      "today: the unseen test ready, one line on its book",
      (await text(`${book1} [data-testid="book-unseen-test"]`)) === "Unseen test ready: chapters 1, 2, 4 and 5" &&
        (await page.getAttribute(`${book1} [data-testid="book-unseen-test"]`, "href")) === "/tests/1" &&
        (await count('[data-testid="book-unseen-test"]')) === 1,
      await text(`${book1} [data-testid="book-next"]`),
    );
    check(
      "today: no plan, preparing card, coming week or calendar",
      (await count('[data-testid="plan-card"], [data-testid="material-card"], [data-testid="forecast"], [data-testid="heatmap"]')) === 0,
    );
    await shot("today-00");
    // Today is about one screen: the decks begin on the first one.
    const top = await page.evaluate(() => document.querySelector('[data-testid="today-decks"]').getBoundingClientRect().top);
    const vh = await page.evaluate(() => window.innerHeight);
    check("today: the decks begin on the first screen", top < vh * 0.85, `${Math.round(top)} of ${vh}`);
    await shot("today-01-short");
    // A deck opens onto its subdecks; its ▶ starts it straight away.
    await page.locator('[data-testid="today-decks"] [data-deck="3"] .picker-twist').click();
    await page.waitForSelector('[data-testid="today-decks"] [data-deck="4"]');
    await page.locator('[data-testid="today-decks"] [data-deck="3"] [data-testid="deck-play"]').click();
    await page.waitForURL(/\/practice\?deck=3$/);
    await page.waitForSelector('[data-testid="card"]');
    check("deck: a Physics card first", /Electrostatics/.test(await text('[data-testid="card"] .card-meta')), await text('[data-testid="card"] .card-meta'));
    check("deck: Practice is lit in the bar", (await page.getAttribute('.nav a:has-text("Practice")', "class")) === "active");
    await page.locator('.nav a:has-text("Today")').click();
    await page.waitForSelector('[data-testid="today-practice"]');
  });

  await step("today: a book's menu and a deck's (right-click, or a long press on a phone)", async () => {
    const book1 = '[data-testid="today-books"] .book-row[data-book-id="1"]';
    await page.waitForSelector(book1);
    const m = await t.openMenu(book1);
    const labels = (await m.getByRole("menuitem").allTextContents()).map((x) => x.trim());
    check("a Study book's menu", labels.join("|") === "Open|Continue reading|Practise|Concept map", labels.join("|"));
    check("headed by the book's title", /\S/.test(await text('[data-testid="context-menu"] .ctx-menu-title')));
    await shot("today-02-book-menu", false);
    await page.keyboard.press("Escape");
    await m.waitFor({ state: "detached" });
    const read = await t.menuLabels('[data-testid="today-books"] .book-row[data-book-id="3"]');
    check("a Read-only book's menu: no map, no Progress", !read.includes("Concept map") && !read.includes("Progress") && read.includes("Practise"), read.join("|"));
    await t.menu(book1, "Practise");
    await page.waitForURL(/\/practice\?book=1$/);
    check("Practise starts the book's practice", true);
    await page.locator('.nav a:has-text("Today")').click();
    const deck = '[data-testid="today-decks"] [data-deck="3"]';
    await page.waitForSelector(deck);
    const dl = await t.menuLabels(deck);
    check("a deck's menu", dl.join("|") === "Practise|Show its cards", dl.join("|"));
    await t.menu(deck, "Show its cards");
    await page.waitForURL(/\/questions\?q=/);
    check("Show its cards searches the deck in Questions", /^"deck:Physics/.test(new URL(page.url()).searchParams.get("q") || ""), page.url());
    await page.locator('.nav a:has-text("Today")').click();
    await page.waitForSelector('[data-testid="today-practice"]');
  });

  await step("reader: the bar's Reader opens the next section", async () => {
    await page.locator('.nav a:has-text("Reader")').click();
    await page.waitForURL(/\/read\/\d+$/);
    await page.waitForSelector('[data-testid="reader-unit"]');
    check("reader: lit in the bar", (await page.getAttribute('.nav a:has-text("Reader")', "class")) === "active");
  });

  await step("stats: one page, its sections in order, for everything", async () => {
    await page.locator('.nav a:has-text("Stats")').click();
    await page.waitForSelector('[data-testid="stats-counts"]');
    await page.waitForSelector('[data-testid="stats-concepts"] .recall-rows');
    await page.waitForSelector('[data-testid="stats-reading"] table');
    await page.waitForSelector('[data-testid="stats-calibration"] canvas');
    await page.waitForSelector('[data-testid="stats-tests"] li');
    await page.waitForTimeout(400);
    const order = await page.$$eval(".stats-page [data-testid^='stats-']", (els) => els.map((e) => e.getAttribute("data-testid")).filter((x) => ["stats-today", "stats-concepts", "stats-reading", "stats-calibration", "stats-tests", "stats-rewards"].includes(x)));
    check("stats: practice and memory, reading, self-judgement, unseen tests, rewards", order.join(",") === "stats-today,stats-concepts,stats-reading,stats-calibration,stats-tests,stats-rewards", order.join(","));
    check("stats: counts by state", /new/.test(await text('[data-testid="stats-counts"]')) && /mature/.test(await text('[data-testid="stats-counts"]')));
    check("stats: true retention by period", (await count('[data-testid="stats-retention"] tbody tr')) === 4);
    const open = await page.$$eval(".stats-page canvas", (cs) => cs.map((c) => !c.closest("details")));
    const charts = (await drawn(".stats-page canvas")).filter((_, i) => open[i]);
    check("stats: three charts drawn outside the folds (answers, forecast, self-judgement)", charts.length === 3 && charts.every((n) => n > 50), JSON.stringify(charts));
    check("stats: rewards with achievements", (await count('[data-testid="stats-rewards"] .ach')) > 10 && (await count('[data-testid="stats-rewards"] .ach:not(.locked)')) >= 1);
    await page.waitForSelector('[data-testid="stats-week"] .due-day');
    check("stats: the coming week, concepts and cards", (await count('[data-testid="stats-week"] .due-day')) === 7 && /concepts/.test(await text('[data-testid="stats-week"]')));
    const cal = '[data-testid="stats-calendar"]';
    check(
      "stats: one calendar, the rewards' (concepts and cards, freezes outlined), with the streak",
      (await count(".stats-page .heatmap")) === 1 && (await page.getAttribute(cal, "data-source")) === "rewards" && (await count(`${cal} .heat-cell`)) > 50 && (await count(`${cal} .heat-frozen`)) >= 1 && /current run \d+ days? · longest \d+ days?/.test(await text(cal)),
      await text(`${cal} p`),
    );
    const concepts = await text('[data-testid="stats-concepts"]');
    check("stats: concepts learned, at risk, by recall chance", /\d+ of \d+ concepts learned, \d+ mastered\./.test(concepts) && /fresh/.test(concepts) && /not reviewed yet/.test(concepts), concepts.slice(0, 160));
    check("stats: no list of concepts", (await count('[data-testid="stats-concepts"] li, [data-testid="stats-concepts"] table')) === 0);
    const reading = '[data-testid="stats-reading"]';
    check("stats: reading by book, then its chapters", (await count(`${reading} tbody[data-book="1"] .reading-book a[href="/books/1"]`)) === 1 && (await count(`${reading} tbody[data-book="1"] tr`)) >= 2 && /\d+ of \d+/.test(await text(`${reading} tbody[data-book="1"]`)));
    check("stats: self-judgement in a sentence", /When you say/.test(await text('[data-testid="calib-headline"]')), await text('[data-testid="stats-calibration"]'));
    const tests = '[data-testid="stats-tests"]';
    check(
      "stats: the unseen test waiting and a past score; an old test never taken hidden",
      (await page.getAttribute(`${tests} li[data-test-id="1"] a`, "href")) === "/tests/1" && /ready to take/.test(await text(`${tests} li[data-test-id="1"]`)) && /50%/.test(await text(`${tests} li[data-test-id="3"]`)) && (await count(`${tests} li[data-test-id="4"]`)) === 0,
      await text(tests),
    );
    await shot("stats-00-all");
    // The cards' spread is folded; opened, its four charts draw.
    await page.locator('[data-testid="stats-distributions"] summary').click();
    await page.waitForTimeout(300);
    const spread = await drawn('[data-testid="stats-distributions"] canvas');
    check("stats: the cards' spread, four charts, when opened", spread.length === 4 && spread.every((n) => n > 50), JSON.stringify(spread));
    await shot("stats-01-spread", false);
  });

  await step("stats: one deck (its cards only), one book, a Read-only book", async () => {
    const all = await text('[data-testid="stats-counts"] .stat-total b');
    await page.selectOption('[data-testid="stats-scope"]', "deck:3");
    await page.waitForFunction((a) => document.querySelector('[data-testid="stats-counts"] .stat-total b')?.textContent !== a, all);
    check("stats: one deck counts only its cards", Number(await text('[data-testid="stats-counts"] .stat-total b')) < Number(all), `${await text('[data-testid="stats-counts"] .stat-total b')} of ${all}`);
    check("stats: a deck has no concepts, reading or tests", (await count('[data-testid="stats-concepts"], [data-testid="stats-reading"], [data-testid="stats-calibration"], [data-testid="stats-tests"]')) === 0);
    // A deck holds cards only: its week has no concepts in it.
    await page.waitForFunction(() => {
      const bars = [...document.querySelectorAll('[data-testid="stats-week"] .due-bar .due-concepts')];
      return bars.length === 7 && bars.every((i) => i.style.height === "0%");
    });
    check("stats: a deck's week, cards only", true);
    await shot("stats-02-deck");
    await page.selectOption('[data-testid="stats-scope"]', "book:1");
    await page.waitForTimeout(400);
    await page.reload();
    await page.waitForSelector('[data-testid="stats-counts"]');
    check("stats: the choice is remembered", (await page.inputValue('[data-testid="stats-scope"]')) === "book:1");
    await page.waitForSelector('[data-testid="stats-tests"] li');
    await page.waitForSelector('[data-testid="stats-reading"] table');
    check("stats: one book's tests only", (await count('[data-testid="stats-tests"] li[data-test-id="2"]')) === 0 && (await count('[data-testid="stats-tests"] li[data-test-id="1"]')) === 1);
    check("stats: one book's chapters, no book row", (await count('[data-testid="stats-reading"] .reading-book')) === 0 && (await count('[data-testid="stats-reading"] tbody tr')) >= 1);
    await shot("stats-03-book");
    await page.selectOption('[data-testid="stats-scope"]', "book:3");
    await page.waitForSelector('[data-testid="stats-reading"]');
    await page.waitForTimeout(300);
    check("stats: a Read-only book, reading only", (await count('[data-testid="stats-concepts"], [data-testid="stats-calibration"], [data-testid="stats-tests"]')) === 0);
    await page.selectOption('[data-testid="stats-scope"]', "all");
  });

  await step("unseen test: opened from Today's line; Stats lit; no list page", async () => {
    await page.locator('.nav a:has-text("Today")').click();
    await page.locator('[data-testid="today-books"] .book-row[data-book-id="1"] [data-testid="book-unseen-test"]').click();
    await page.waitForURL(/\/tests\/1$/);
    await page.waitForSelector("text=Ready when you are");
    check("test: named by its chapters", /chapters 1, 2, 4 and 5/.test(await text("main h1")), await text("main h1"));
    check("test: Stats is lit", (await page.getAttribute('.nav a:has-text("Stats")', "class")) === "active");
    check("test: its crumb goes to Stats", (await page.getAttribute("main .crumbs a", "href")) === "/stats");
    await shot("test-ready");
    for (const gone of ["/tests", "/progress", "/books/1/progress", "/map"]) {
      await page.goto(BASE + gone);
      await page.waitForSelector("main");
      check(`no page at ${gone}`, /Nothing here/.test(await text("main")), gone);
    }
  });

  await t.finish("today-stats");
})();
