// Today and Stats, against the MOCK build (see run.cjs): Today's counts across books and decks,
// Start practice and Continue reading, the streak, goal and XP, one line per book (no buttons; its
// right-click menu, a long press on a phone, has Open, Continue reading, Practise, the map and
// Progress), a deck started from its ▶ and its menu (Practise, Show its cards), and nothing more
// (no plan, preparing card, week or calendar), within about a screen on a phone; the Reader's entry in the bar; Stats for every card, one deck and one book (charts
// drawn), the coming week and the one practice calendar (the rewards'), rewards with achievements,
// and the links to Progress and unseen tests. Screenshots into e2e/shots/. Exits non-zero on a failed check, a layout problem (see
// lib.cjs) or any browser console error.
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
    // The big numbers count both sides: concepts and cards due, and the new cards.
    const c = await page.evaluate(() => window.__marginMock.today().then((v) => v.practice));
    const shown = `${await text('[data-testid="today-due"]')} waiting, ${await text('[data-testid="today-new"]')} new`;
    check("today: due from both sides", c.due > 0 && c.cards_due > 0 && c.cards_new > 0 && shown === `${c.due + c.cards_due + c.practice + c.prove} waiting, ${c.cards_new} new`, `${shown} / ${JSON.stringify(c)}`);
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
    check("a Study book's menu", labels.join("|") === "Open|Continue reading|Practise|Concept map|Progress", labels.join("|"));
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

  await step("stats: every card, one deck, one book", async () => {
    await page.locator('.nav a:has-text("Stats")').click();
    await page.waitForSelector('[data-testid="stats-counts"]');
    await page.waitForTimeout(400);
    check("stats: counts by state", /new/.test(await text('[data-testid="stats-counts"]')) && /mature/.test(await text('[data-testid="stats-counts"]')));
    check("stats: true retention by period", (await count('[data-testid="stats-retention"] tbody tr')) === 4);
    const charts = await drawn(".stats-page canvas");
    check("stats: six charts drawn (answers, forecast, four spreads)", charts.length === 6 && charts.every((n) => n > 50), JSON.stringify(charts));
    check("stats: rewards with achievements", (await count('[data-testid="stats-rewards"] .ach')) > 10 && (await count('[data-testid="stats-rewards"] .ach:not(.locked)')) >= 1);
    check("stats: Progress and unseen tests linked", (await count('[data-testid="stats-more"] a[href="/books/1/progress"]')) === 1 && (await count('[data-testid="stats-more"] a[href="/tests"]')) === 1);
    await page.waitForSelector('[data-testid="stats-week"] .due-day');
    check("stats: the coming week, concepts and cards", (await count('[data-testid="stats-week"] .due-day')) === 7 && /concepts/.test(await text('[data-testid="stats-week"]')));
    const cal = '[data-testid="stats-calendar"]';
    check(
      "stats: one calendar, the rewards' (concepts and cards, freezes outlined), with the streak",
      (await count(".stats-page .heatmap")) === 1 && (await page.getAttribute(cal, "data-source")) === "rewards" && (await count(`${cal} .heat-cell`)) > 50 && (await count(`${cal} .heat-frozen`)) >= 1 && /current run \d+ days? · longest \d+ days?/.test(await text(cal)),
      await text(`${cal} p`),
    );
    await shot("stats-00-all");
    const all = await text('[data-testid="stats-counts"] .stat-total b');
    await page.selectOption('[data-testid="stats-scope"]', "deck:3");
    await page.waitForFunction((a) => document.querySelector('[data-testid="stats-counts"] .stat-total b')?.textContent !== a, all);
    check("stats: one deck counts only its cards", Number(await text('[data-testid="stats-counts"] .stat-total b')) < Number(all), `${await text('[data-testid="stats-counts"] .stat-total b')} of ${all}`);
    // A deck holds cards only: its week has no concepts in it.
    await page.waitForFunction(() => {
      const bars = [...document.querySelectorAll('[data-testid="stats-week"] .due-bar .due-concepts')];
      return bars.length === 7 && bars.every((i) => i.style.height === "0%");
    });
    check("stats: a deck's week, cards only", true);
    await shot("stats-01-deck");
    await page.selectOption('[data-testid="stats-scope"]', "book:1");
    await page.waitForTimeout(400);
    await page.reload();
    await page.waitForSelector('[data-testid="stats-counts"]');
    check("stats: the choice is remembered", (await page.inputValue('[data-testid="stats-scope"]')) === "book:1");
    await page.locator('[data-testid="stats-more"] a[href="/books/1/progress"]').click();
    await page.waitForURL(/\/books\/1\/progress$/);
    check("progress: Stats stays lit", (await page.getAttribute('.nav a:has-text("Stats")', "class")) === "active");
  });

  await step("unseen tests: a test's name opens it; Details and the rest in its menu", async () => {
    await page.goto(BASE + "/tests");
    const row = 'tr[data-test-id="1"]';
    await page.waitForSelector(row);
    check("tests: a test not open yet has no button, its name opens it", (await count(`${row} .btn`)) === 0 && (await page.getAttribute(`${row} [data-testid="test-name"]`, "href")) === "/tests/1");
    const labels = await t.menuLabels(row);
    check("tests: its menu", labels.join("|") === "Details|Open the chapter|Open the book", labels.join("|"));
    await t.menu(row, "Details");
    await page.waitForURL(/\/tests\/1$/);
    await page.goto(BASE + "/chapters/1");
    await page.waitForSelector('[data-testid="chapter-tests"] tr[data-test-id="1"]');
    const crow = '[data-testid="chapter-tests"] tr[data-test-id="1"]';
    check("chapter: its tests the same way", (await count(`${crow} .btn`)) === 0 && (await page.getAttribute(`${crow} a`, "href")) === "/tests/1" && (await t.menuLabels(crow)).join("|") === "Details");
  });

  await t.finish("today-stats");
})();
