// The Reader against the MOCK build (see run.cjs): the next section from the book's line on Today (the book's text
// up to the first question and no further; a question on what was just read, answered with the
// mistake the author foresaw; "I have no idea" on a prediction, and the held-back passage
// appearing; two problems worked step by step; the book's drawing, with Ask about this figure in
// its menu; finishing), the chapter page's concept list and
// practising one concept, then the chapter's sections and one read on its own page.
// Screenshots into e2e/shots/. Exits non-zero on a failed check, a layout problem (see lib.cjs)
// or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open, fillAnswer, answerOf } = require("./lib.cjs");

// What the page sends to the reader-answer endpoint is kept in window.__readerAnswers: the mock
// API is wrapped as it is installed (it is assigned to window.__marginMock once loaded).
const TAP = () => {
  window.__readerAnswers = [];
  Object.defineProperty(window, "__marginMock", {
    configurable: true,
    get: () => undefined,
    set(api) {
      const answer = api.readerAnswer;
      api.readerAnswer = (itemId, body) => {
        window.__readerAnswers.push({ itemId, ...body });
        return answer(itemId, body);
      };
      Object.defineProperty(window, "__marginMock", { value: api, writable: true, configurable: true });
    },
  });
};

(async () => {
  const t = await open({ init: [TAP] });
  const { page, BASE, check, text, count, shot, step } = t;
  const stop = (kind) => `[data-testid="reader-stop"][data-kind="${kind}"]`;
  const flow = () => text('[data-testid="reader-unit"]');
  const confidence = (scope, n) => page.locator(`${scope} .conf-btn`).nth(n - 1).click();
  const answered = (itemId) => page.waitForSelector(`.reader-question[data-item-id="${itemId}"][data-answered="1"]`);

  // ---------------------------------------------------------------- from Today
  await step("today: the book's next section opens it", async () => {
    await page.goto(BASE + "/today");
    await page.click('.book-row[data-book-id="1"] [data-testid="book-read"]');
    await page.waitForURL(/\/read\/601$/);
    await page.waitForSelector('[data-testid="reader-unit"]');
  });

  // ---------------------------------------------------------------- the text up to the first question
  await step("read: the book's text, up to the first question", async () => {
    check("read: the section is named in the title", /6\.1 Conditional probability/.test(await text(".reader-title")), await text(".reader-title"));
    check("read: the book's own text is there", /Sometimes we learn something that bears on a question/.test(await flow()));
    check("read: the section's heading is not repeated", (await count('.reader-h:has-text("6.1 Conditional probability")')) === 0);
    check("read: a subsection heading", (await count('.reader-h3:has-text("The definition")')) === 1);
    check("read: page numbers at the margin", /p\. 59/.test(await text(".reader-page")));
    check("read: one question on the page", (await count('[data-testid="reader-stop"]')) === 1 && (await count(stop("recall"))) === 1);
    check("read: nothing after the first question", !/Take a fair six-sided die/.test(await flow()));
    // Filler is folded to one line, which opens.
    const fold = '.reader-fold[data-role="cut"]';
    check("read: filler folded", (await count(fold)) === 1 && /Filler/.test(await text(`${fold} summary`)));
    check("read: folded text not shown", !(await page.locator(`${fold} .more-details-body`).isVisible()));
    await shot("reader-01-start");
    await page.click(`${fold} summary`);
    check("read: the fold opens", await page.locator(`${fold} .more-details-body`).isVisible());
  });

  // ---------------------------------------------------------------- a question on what was just read
  await step("recall: the foreseen wrong answer", async () => {
    const s = stop("recall");
    check("recall: named as the app's", /Check yourself/.test(await text(`${s} .reader-stop-tag`)));
    check("recall: cannot check without an answer", await page.locator(`${s} button:has-text("Check")`).isDisabled());
    await page.locator(`${s} .choice`).nth(1).click();
    await confidence(s, 3);
    await page.locator(`${s} button:has-text("Check")`).click();
    await answered(7601);
    const r = await text(`${s} [data-testid="reader-result"]`);
    check("recall: not right", /Not right/.test(r), r);
    check("recall: the right option marked, and the pick", (await count(`${s} .choice.is-right`)) === 1 && (await count(`${s} .choice.is-wrong`)) === 1);
    check("recall: a note on this mistake", /the bar keeps the cases/.test(await text(`${s} [data-testid="reader-note"]`)), r);
    check("recall: the working", /Working/.test(r));
    check("recall: no praise, no guessing at a thought", !/great|well done|you (probably|must have) thought/i.test(r));
    check("read: the text goes on to the next question", /Take a fair six-sided die/.test(await flow()) && (await count(stop("predict"))) === 1);
    const sent = await page.evaluate(() => window.__readerAnswers[0]);
    check("recall: sends the choice and the confidence, no session", sent.choice_index === 1 && sent.confidence === 3 && sent.session_id === undefined && !sent.unknown, JSON.stringify(sent));
    await shot("reader-02-recall");
  });

  // ---------------------------------------------------------------- a prediction, passed with "I have no idea"
  await step("predict: I have no idea, then the book's answer", async () => {
    const s = stop("predict");
    check("predict: named as the app's", /Before you read on/.test(await text(`${s} .reader-stop-tag`)));
    check("predict: the book's answer is held back", !/There are three even results/.test(await flow()));
    await shot("reader-03-predict");
    await page.locator(`${s} [data-testid="reader-no-idea"]`).click();
    await answered(7602);
    const r = await text(`${s} [data-testid="reader-result"]`);
    check("predict: counted, with the exact value", /No answer given/.test(r) && /exact 0\.3333/.test(r), r);
    check("predict: no note for no answer", (await count(`${s} [data-testid="reader-note"]`)) === 0);
    check("predict: says the book's answer follows", /The book's answer follows/.test(r));
    await page.waitForSelector('.reader-block.is-answer');
    check("predict: the held-back passage appears", /There are three even results/.test(await flow()) && (await count(".reader-block.is-answer")) === 2);
    const sent = await page.evaluate(() => window.__readerAnswers[1]);
    check("predict: sent as unknown", sent.unknown === true && sent.text === undefined, JSON.stringify(sent));
    check("read: a figure described in words", /Figure 6\.1/.test(await text(".reader-figure.is-described")));
    check("read: an aside, folded", (await count('.reader-fold[data-role="aside"]')) === 1);
    await shot("reader-04-predicted");
  });

  // ---------------------------------------------------------------- a problem like the book's example
  await step("example: one whole problem after the worked example", async () => {
    const s = stop("example");
    await page.waitForSelector(s);
    check("example: after the book's worked example", /List the equally likely outcomes/.test(await flow()));
    check("example: the problem posed whole, no working shown", /Three fair coins are tossed/.test(await text(s)) && !/four have at least two heads/.test(await text(s)));
    check("example: nothing after the problem yet", !/In each case the method is the same/.test(await flow()));
    await shot("reader-05-example");
    await fillAnswer(page, `${s} .input-answer`, "1/8");
    await confidence(s, 2);
    await page.locator(`${s} button:has-text("Check")`).click();
    await answered(7611);
    const r = await text(`${s} [data-testid="reader-result"]`);
    check("example: graded, with the note on the foreseen wrong answer", /Not right/.test(r) && (await count(`${s} [data-testid="reader-note"]`)) === 1, r);
    check("example: the full working shown after the answer", /four have at least two heads/.test(await text(s)));
    check("read: the text goes on", /In each case the method is the same/.test(await flow()));
    await shot("reader-06-example-done");
  });

  // ---------------------------------------------------------------- the end
  await step("end: the book's drawing; the section finished", async () => {
    await page.waitForSelector('[data-testid="reader-end"]');
    check("read: the text runs to the end of the section", /Figure 6\.2/.test(await flow()));
    const img = await page.$eval(".reader-figure:not(.is-described) img", (el) => ({ ok: el.complete && el.naturalWidth > 0, alt: el.alt }));
    check("read: the book's drawing, its description as the text alternative", img.ok && /A rectangle standing for all the cases/.test(img.alt), JSON.stringify(img));
    // A drawing's menu (right-click, or a long press on a phone) asks about it; no button under it.
    const drawing = '[data-testid="reader-figure"]:not(.is-described)';
    const labels = await t.menuLabels(drawing);
    check("figure: Ask about this figure in the drawing's menu", labels.join("|") === "Ask about this figure", labels.join("|"));
    check("figure: no button under the drawing", (await count(`${drawing} button`)) === 0);
    check("read: no simulation to try", (await count(stop("try"))) === 0);
    await shot("reader-07-end");
    check("end: the button is Next", (await text('[data-testid="reader-end"] button')) === "Next");
    await page.locator('[data-testid="reader-end"] button:has-text("Next")').click();
    await page.waitForSelector('[data-testid="reader-unit"][data-unit="602"]');
    check("end: Next opens the chapter's next section", /6\.2 Order matters/.test(await text(".reader-title")));
  });

  // ---------------------------------------------------------------- the chapter page, and practising one concept
  await step("chapter: each concept's status, and practice on one", async () => {
    // A client-side move keeps the mock's state (a full load would reset it).
    await page.evaluate(() => {
      history.pushState({}, "", "/chapters/6");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.waitForSelector('[data-testid="concept-list"] li[data-node="24"]');
    const row = (n) => `[data-testid="concept-list"] li[data-node="${n}"]`;
    check("chapter: the breadcrumb is Library / Book", /^Library \/ Odds & Ends$/.test((await text(".crumbs")).trim()), await text(".crumbs"));
    check("chapter: reading on is the main way in", (await count('[data-testid="chapter-read"] a.btn-primary')) === 1 && /Continue reading/.test(await text('[data-testid="chapter-read"] a.btn-primary')), await text('[data-testid="chapter-read"]'));
    check("chapter: Practise this chapter beside it", (await page.getAttribute('[data-testid="practise-chapter"]', "href")) === "/practice?chapter=6");
    check("chapter: no second way of studying it", (await count('a[href*="/study"], button:has-text("Start studying")')) === 0);
    check("chapter: the summary gives each concept its state, in the glossary's words", /^(known|shaky|not known yet|not seen yet)$/.test((await text(`${row(21)} .badge`)).trim()), await text(row(21)));
    check("chapter: the summary has nothing to act on", (await count('[data-testid="chapter-summary"] .btn, [data-testid="chapter-summary"] a')) === 0);
    check("chapter: its sections follow, in order", (await count('[data-testid="reader-contents"] li[data-unit]')) === 3);
    check("chapter: sections read, in one line", /^1 of 3 sections read/.test(await text('[data-testid="chapter-facts"]')), await text('[data-testid="chapter-facts"]'));
    check("chapter: no unseen tests or numbers block", (await count('[data-testid="chapter-tests"], [data-testid="chapter-numbers"]')) === 0);
    await shot("reader-08a-chapter");
    // Concepts have no menu here; a concept's practice is reached from the map (below) or Practice.
    await page.evaluate(() => {
      history.pushState({}, "", "/practice?node=21");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.waitForSelector(".item-answer");
    check("practise: the concept named, what is waiting counted", /Conditional probability/.test(await text("h1")) && /^1 just read/.test(await text('[data-testid="practice-counts"]')), await text('[data-testid="practice-counts"]'));
    await shot("reader-08b-practise");
    for (let i = 0; i < 2; i++) {
      await page.locator('[data-testid="no-idea"]').click();
      await page.waitForSelector('[data-testid="answer-result"]');
      await page.locator('.item-answer button:has-text("Next question")').click();
      await page.waitForSelector('[data-testid="answer-result"]', { state: "detached" });
    }
    await page.waitForSelector('[data-testid="practice-done"]');
    check("practise: done, the concept still named", /Conditional probability/.test(await text(".session-head h1")), await text(".session-head h1"));
    await shot("reader-08c-practise-done");
  });

  await step("map: a concept leads into its section and its practice", async () => {
    await page.evaluate(() => {
      history.pushState({}, "", "/books/1/graph?chapter=6&node=21");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.waitForSelector('[data-testid="node-actions"]');
    check("map: read its section", (await page.getAttribute('[data-testid="node-actions"] a:has-text("Read its section")', "href")) === "/read/601");
    check("map: practise, once read", (await page.getAttribute('[data-testid="node-actions"] a:has-text("Practise")', "href")) === "/practice?node=21");
    check("map: no apprentice or mission", (await count('[data-testid="node-actions"] [data-testid="open-apprentice"]')) === 0 && (await count('[data-testid="node-actions"] [data-testid="open-mission"]')) === 0);
  });

  // ---------------------------------------------------------------- the chapter's sections
  await step("contents: the chapter's sections", async () => {
    // A client-side move keeps the mock's state (a full load would reset it). The old address of
    // the sections leads to the chapter's page.
    await page.evaluate(() => {
      history.pushState({}, "", "/chapters/6/read");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.waitForURL(/\/chapters\/6$/);
    await page.waitForSelector('[data-testid="reader-contents"]');
    const rows = await page.$$eval('[data-testid="reader-contents"] li', (els) => els.map((e) => e.textContent.replace(/\s+/g, " ").trim()));
    check("contents: three sections in order", rows.length === 3 && /^6\.1/.test(rows[0]) && /^6\.2/.test(rows[1]) && /^6\.3/.test(rows[2]), rows.join(" | "));
    check("contents: the section just read is marked", /read /.test(rows[0]), rows[0]);
    check("contents: minutes for each", rows.every((r) => /\b\d+ min/.test(r)), rows.join(" | "));
    check("contents: a known section is passed over by Today", /Known, skipped/.test(rows[2]) && !/Known, skipped/.test(rows[1]), rows[2]);
    await shot("reader-08-contents");
    await page.click('[data-unit="602"] a');
    await page.waitForSelector('[data-testid="reader-unit"][data-unit="602"]');
  });

  // ---------------------------------------------------------------- one section on its own page
  await step("page: a section read on its own", async () => {
    check("page: titled", /6\.2 Order matters/.test(await text(".reader-title")));
    check("page: the breadcrumb is Library / Book / Chapter", /^Library \/ Odds & Ends \/ Conditional Probability$/.test((await text(".crumbs")).trim()) && (await page.getAttribute('.crumbs a[href="/chapters/6"]', "href")) === "/chapters/6", await text(".crumbs"));
    const s = stop("recall");
    await fillAnswer(page, `${s} .input-answer`, "0.25");
    await confidence(s, 2);
    await page.locator(`${s} button:has-text("Check")`).click();
    await answered(7621);
    const r = await text(`${s} [data-testid="reader-result"]`);
    check("page: the foreseen mistake explained", /Not right/.test(r) && /you answered 0\.25/.test(r) && (await count(`${s} [data-testid="reader-note"]`)) === 1, r);
    check("page: a table of the book", (await count(".reader-table table")) === 1);
    // The paragraph names Figure 6.3, which the book printed in the next section: shown under it too.
    const ahead = '[data-testid="reader-figure-ahead"]';
    check("page: a figure the text names, printed further on, shown after it", (await count(`${ahead} img`)) === 1 && /Figure 6\.3/.test(await text(`${ahead} figcaption`)));
    check("page: the figure follows the paragraph naming it", await page.$eval(ahead, (el) => /as Figure 6\.3 shows/.test(el.previousElementSibling?.textContent ?? "")));
    // The reference itself can be tapped: the figure, in a dialog.
    check("page: the figure's number in the text can be tapped", (await text('.reader-prose .figure-ref[data-figure="6.3"]')) === "Figure 6.3");
    await page.click('.reader-prose .figure-ref[data-figure="6.3"]');
    await page.waitForSelector('[data-testid="figure-ref-shown"] img');
    check("page: tapping it shows the figure", /Figure 6\.3/.test(await text(".modal-head h3")));
    await shot("reader-09b-figure-ref");
    await page.locator('.modal-head button:has-text("Close")').click();
    await page.waitForSelector('[data-testid="figure-ref-shown"]', { state: "detached" });
    await shot("reader-09-page");
    await page.locator('[data-testid="reader-end"] button:has-text("Next")').click();
    await page.waitForSelector('[data-testid="reader-unit"][data-unit="603"]');
    check("page: Next goes straight on to the next section", (await count('[data-testid="reader-next"]')) === 0);
    check("page: a section not laid out yet says so", (await count('[data-testid="reader-plain"]')) === 1 && (await count('[data-testid="reader-stop"]')) === 0);
    check("page: the figure in its own place as well", (await count('[data-testid="reader-figure"]')) === 1 && (await count('[data-testid="reader-figure-ahead"]')) === 0);
    await page.locator('[data-testid="reader-end"] button:has-text("Next")').click();
    await page.waitForSelector('[data-testid="reader-next"]');
    const end = await text('[data-testid="reader-next"]');
    const onward = '[data-testid="reader-next"] a.btn-primary';
    check("page: the last section leads on to the next chapter", /End of the chapter/.test(end) && (await count(onward)) === 1 && /Next chapter/.test(await text(onward)), end);
    check("page: naming the chapter Continue reading opens", /^Next: \S/.test(await text('[data-testid="reader-next-chapter"]')) && /^\/(read|chapters)\/\d+$/.test(await page.getAttribute(onward, "href")), await text('[data-testid="reader-next-chapter"]'));
    check("page: Next is gone once used", (await count('[data-testid="reader-end"]')) === 0);
    await shot("reader-10-last");
  });

  await t.finish("reader");
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
