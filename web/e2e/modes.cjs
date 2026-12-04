// Book modes, generation just ahead and More practice against the MOCK build (see run.cjs): the
// Library showing each book's mode; a Read-only book's page (no map, its chapters, where reading
// picks up) and one of its sections read without stops; Today's line for it, with its cards
// counted and nothing to prepare; switching a Study book to Read only from its page's header (its
// sections lose their stops) and a Read-only book to Study; More practice at a section's end and
// on a concept in the map, from asking to ready.
// Screenshots into e2e/shots/. Exits non-zero on a failed check, a layout problem (see lib.cjs)
// or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open } = require("./lib.cjs");

(async () => {
  const t = await open();
  const { page, BASE, check, text, count, shot, step } = t;
  // A client-side move keeps the mock's state (a full load would reset it).
  const go = (url) =>
    page.evaluate((u) => {
      history.pushState({}, "", u);
      dispatchEvent(new PopStateEvent("popstate"));
    }, url);
  const card = (id) => `.lib-row[data-book-id="${id}"]`;
  const bookPage = (mode) => `[data-testid="book-page"][data-mode="${mode}"]`;

  await step("library: each book shows its mode", async () => {
    await page.goto(BASE + "/");
    await page.waitForSelector(card(3));
    check("library: a Study book", (await page.getAttribute(`${card(1)} [data-testid="book-mode"]`, "data-mode")) === "study");
    check("library: the Read-only book", (await page.getAttribute(`${card(3)} [data-testid="book-mode"]`, "data-mode")) === "read" && /Read only/.test(await text(`${card(3)} [data-testid="book-mode"]`)));
    check("library: no trail or chapters on a row", (await count(`${card(3)} [data-testid="book-trail"]`)) === 0 && (await count(`${card(3)} table`)) === 0);
    check("library: it opens to read", /Open|Continue reading/.test(await text(`${card(3)} [data-testid="book-next"]`)));
    await shot("modes-01-library");
  });

  await step("read-only book: its page", async () => {
    await page.click(`${card(3)} [data-testid="book-open"]`);
    await page.waitForSelector(bookPage("read"));
    check("book: no concept map", (await count(".graph-canvas")) === 0 && (await count('[data-testid="book-map"]')) === 0);
    check("book: its chapters", (await count('[data-testid="book-chapters"] tr[data-chapter-id]')) === 3);
    check("book: reading picks up in chapter 2", (await count('[data-testid="book-chapters"] tr[data-chapter-id="301"] .badge')) === 1);
    check("book: no Prepare now", (await count('[data-testid="prepare-now"]')) === 0);
    check("book: the switch to Study", /Switch to Study/.test(await text('[data-testid="book-mode-line"]')));
    await shot("modes-02-read-only-book");
  });

  await step("read-only book: a section without stops", async () => {
    await page.click('[data-testid="book-continue"]');
    await page.waitForSelector('[data-testid="reader-contents"]');
    check("contents: no 'text only' marks", (await count('[data-testid="reader-contents"] .badge')) === 0);
    await page.click('[data-testid="reader-contents"] li:first-child a');
    await page.waitForSelector('[data-testid="reader-unit"]');
    const flow = await text('[data-testid="reader-unit"]');
    check("unit: the book's text", /long profile/.test(flow), flow.slice(0, 80));
    check("unit: no stops", (await count('[data-testid="reader-stop"]')) === 0);
    check("unit: no note about questions to come", (await count('[data-testid="reader-plain"]')) === 0);
    check("unit: no questions counted", !/question/.test(await text(".reader-head")));
    // The chat and notes tools work on a section without stops: a selection offers both.
    await page.evaluate(() => {
      const el = [...document.querySelectorAll(".reader-flow [data-i]")].find((x) => !x.querySelector("h1, h2, h3, h4") && x.textContent.length > 40);
      el.scrollIntoView({ block: "center" });
      const node = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode();
      const r = document.createRange();
      r.setStart(node, 0);
      r.setEnd(node, Math.min(30, node.textContent.length));
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(r);
    });
    await page.waitForSelector('[data-testid="selection-popup"]');
    check("unit: a selection offers a chat and a note", (await count('[data-testid="sel-ask"]')) === 1 && (await count('[data-testid="sel-note"]')) === 1);
    await page.evaluate(() => window.getSelection().removeAllRanges());
    await page.waitForSelector('[data-testid="selection-popup"]', { state: "detached" });
    await shot("modes-03-read-only-unit");
    const first = await page.getAttribute('[data-testid="reader-unit"]', "data-unit");
    check("unit: the button at its end is Next", (await text('[data-testid="reader-end"] button')).trim() === "Next");
    await page.click('[data-testid="reader-end"] button');
    await page.waitForSelector(`[data-testid="reader-unit"]:not([data-unit="${first}"])`);
    check("unit: Next opens the chapter's next section", /Knickpoints/.test(await text(".reader-title")), await text(".reader-title"));
    check("unit: no More practice for a book that is only read", (await count('[data-testid="more-practice"]')) === 0);
  });

  await step("today: the Read-only book's line", async () => {
    await go("/today");
    const row = '.book-row[data-book-id="3"]';
    await page.waitForSelector(row);
    check("today: its next section", /2\.2 Knickpoints/.test(await text(`${row} [data-testid="book-next"]`)), await text(`${row} [data-testid="book-next"]`));
    check("today: marked read only", (await count(`${row} [data-testid="book-read-only"]`)) === 1);
    check("today: its cards are waiting", /[1-9]\d* waiting|new/.test(await text(`${row} [data-testid="book-waiting"]`)), await text(`${row} [data-testid="book-waiting"]`));
    check("today: nothing to prepare", (await count(`${row} [data-testid="book-prepare"]`)) === 0 && (await count(`${row} [data-testid="book-preparing"]`)) === 0);
    await shot("modes-04-today");
  });

  await step("switch: a Study book to Read only", async () => {
    await page.goto(BASE + "/books/1");
    await page.waitForSelector(bookPage("study"));
    check("book: it is studied", (await page.getAttribute('[data-testid="book-mode-line"] [data-testid="book-mode"]', "data-mode")) === "study");
    await page.click('[data-testid="mode-switch"]');
    await page.waitForSelector(".modal");
    await shot("modes-05-switch-ask", false);
    await page.click('[data-testid="mode-confirm"]');
    await page.waitForSelector(bookPage("read"));
    check("switched: no map, placement quiz or plan now", (await count('[data-testid="book-map"], [data-testid="book-placement"], [data-testid="book-plan"]')) === 0);
    await go("/read/601");
    await page.waitForSelector('[data-testid="reader-unit"]');
    check("switched: its sections have no stops", (await count('[data-testid="reader-stop"]')) === 0);
    check("switched: nothing folded away", (await count('.reader-fold[data-role="cut"]')) === 0 && /This idea has a long history/.test(await text('[data-testid="reader-unit"]')));
    await shot("modes-06-switched-unit");
  });

  await step("switch: a Read-only book to Study", async () => {
    await page.goto(BASE + "/books/3");
    await page.waitForSelector(bookPage("read"));
    await page.click('[data-testid="mode-switch"]');
    await page.waitForSelector(".modal");
    check("ask: says preparing starts from the section being read", /from the section you are reading/.test(await text(".modal")));
    await page.click('[data-testid="mode-confirm"]');
    await page.waitForSelector(bookPage("study"));
    check("switched: the book's page has its map, placement quiz and experiment now", (await count('[data-testid="book-map"]')) === 1 && (await count('[data-testid="book-placement"]')) === 1);
    check("switched: studied", (await page.getAttribute('[data-testid="book-mode-line"] [data-testid="book-mode"]', "data-mode")) === "study");
    await shot("modes-07-switched-to-study");
  });

  await step("more practice: at a section's end", async () => {
    await page.goto(BASE + "/read/603");
    await page.waitForSelector('[data-testid="reader-unit"]');
    check("unit: plain text until its questions are written", (await count('[data-testid="reader-plain"]')) === 1);
    await page.click('[data-testid="reader-end"] button');
    await page.waitForSelector('[data-testid="reader-next"] [data-testid="more-practice"]');
    await page.click('[data-testid="more-ask"]');
    await page.waitForSelector('[data-testid="more-practice"][data-state="writing"]');
    check("more: being written", /being written/.test(await text('[data-testid="more-practice"]')));
    await shot("modes-08-more-writing");
    await page.waitForSelector('[data-testid="more-practice"][data-state="done"]', { timeout: 15000 });
    check("more: ready, with the way to practise it", (await page.getAttribute('[data-testid="more-practise"]', "href")) === "/practice?node=24");
    await shot("modes-09-more-ready");
  });

  await step("more practice: on a concept in the map", async () => {
    await page.goto(BASE + "/books/1/graph?chapter=1&node=1");
    await page.waitForSelector('[data-testid="node-panel"] [data-testid="more-practice"]');
    await page.click('[data-testid="node-panel"] [data-testid="more-ask"]');
    await page.waitForSelector('[data-testid="node-panel"] [data-testid="more-practice"][data-state="writing"]');
    await shot("modes-10-more-concept");
    await page.waitForSelector('[data-testid="node-panel"] [data-testid="more-practice"][data-state="done"]', { timeout: 15000 });
    check("more: ready on the concept", (await page.getAttribute('[data-testid="node-panel"] [data-testid="more-practise"]', "href")) === "/practice?node=1");
  });

  await t.finish("modes");
})();
