// The Reader against the MOCK build (see run.cjs): a daily session's read block (the book's
// text up to the first question and no further; a question on what was just read, answered
// with the mistake the author foresaw; "I have no idea" on a prediction, and the held-back
// passage appearing; two problems worked step by step; the simulation skipped; finishing), the
// chapter page's concept list and practising one concept (twice: the second time every problem
// has been seen), then the chapter's sections and one read on its own page. Screenshots into e2e/shots/. Exits
// non-zero on a failed check, a layout problem (see lib.cjs) or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open, fillAnswer, answerOf } = require("./lib.cjs");

(async () => {
  const t = await open();
  const { page, BASE, check, text, count, shot, step } = t;
  const stop = (kind) => `[data-testid="reader-stop"][data-kind="${kind}"]`;
  const flow = () => text('[data-testid="reader-unit"]');
  const confidence = (scope, n) => page.locator(`${scope} .conf-btn`).nth(n - 1).click();
  const answered = (itemId) => page.waitForSelector(`.reader-question[data-item-id="${itemId}"][data-answered="1"]`);

  // ---------------------------------------------------------------- into the read block
  await step("session: to the read block", async () => {
    await page.goto(BASE + "/books/1/today");
    await page.waitForSelector('[data-testid="today-counts"]');
    await page.locator('button:has-text("Start session")').first().click();
    await page.waitForSelector('[data-testid="forecast-block"]');
    // Every block before the read block is marked done through the mock; the page resumes at the first one not done.
    const found = await page.evaluate(async () => {
      const id = Number(location.pathname.split("/").pop());
      const api = window.__marginMock;
      const s = await api.dailySession(id);
      await api.dailyForecast(id, { score: 0.6 });
      const at = s.blocks.findIndex((b) => b.type === "read");
      for (let i = 1; i < at; i++) await api.blockDone(id, i, { seconds: 0 });
      // What the page sends.
      window.__readerAnswers = [];
      const answer = api.readerAnswer;
      api.readerAnswer = (itemId, body) => {
        window.__readerAnswers.push({ itemId, ...body });
        return answer(itemId, body);
      };
      return at;
    });
    check("session: has a read block", found > 0, `index ${found}`);
    await page.click('.session-tools a:has-text("Leave")');
    await page.waitForSelector("text=Session in progress");
    await page.locator('button:has-text("Continue session")').click();
    await page.waitForSelector('[data-testid="reader-unit"]');
  });

  // ---------------------------------------------------------------- the text up to the first question
  await step("read: the book's text, up to the first question", async () => {
    check("read: the section is named in the block head", /6\.1 Conditional probability/.test(await text('[data-testid="read-block-head"]')), await text('[data-testid="read-block-head"]'));
    check("read: the book's own text is there", /Sometimes we learn something that bears on a question/.test(await flow()));
    check("read: the section's heading is not repeated", (await count('.reader-h:has-text("6.1 Conditional probability")')) === 0);
    check("read: a subsection heading", (await count('.reader-h3:has-text("The definition")')) === 1);
    check("read: page numbers at the margin", /p\. 59/.test(await text(".reader-page")));
    check("read: one question on the page", (await count('[data-testid="reader-stop"]')) === 1 && (await count(stop("recall"))) === 1);
    check("read: nothing after the first question", !/Take a fair six-sided die/.test(await flow()));
    // Filler is folded to one line, which opens.
    const fold = '.reader-fold[data-role="cut"]';
    check("read: filler folded", (await count(fold)) === 1 && /Left out as filler/.test(await text(`${fold} summary`)));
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
    check("recall: a note on this mistake", /About this answer/.test(r) && /the bar keeps the cases/.test(r), r);
    check("recall: the working", /Working/.test(r));
    check("recall: no praise, no guessing at a thought", !/great|well done|you (probably|must have) thought/i.test(r));
    check("read: the text goes on to the next question", /Take a fair six-sided die/.test(await flow()) && (await count(stop("predict"))) === 1);
    const sent = await page.evaluate(() => window.__readerAnswers[0]);
    check("recall: sends the choice, the confidence and the session", sent.choice_index === 1 && sent.confidence === 3 && typeof sent.session_id === "number" && !sent.unknown, JSON.stringify(sent));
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
    check("predict: says the book's answer follows", /The book gives its own answer next/.test(r));
    await page.waitForSelector('.reader-block.is-answer');
    check("predict: the held-back passage appears", /There are three even results/.test(await flow()) && (await count(".reader-block.is-answer")) === 2);
    const sent = await page.evaluate(() => window.__readerAnswers[1]);
    check("predict: sent as unknown", sent.unknown === true && sent.text === undefined, JSON.stringify(sent));
    check("read: a figure described in words", /Figure 6\.1/.test(await text(".reader-figure.is-described")));
    check("read: an aside, folded", (await count('.reader-fold[data-role="aside"]')) === 1);
    await shot("reader-04-predicted");
  });

  // ---------------------------------------------------------------- problems in the example's steps
  await step("ladder: two problems, step by step", async () => {
    const s = stop("ladder");
    await page.waitForSelector(s);
    check("ladder: after the book's worked example", /List the equally likely outcomes/.test(await flow()));
    check("ladder: one problem open at a time", (await count(`${s} [data-testid="reader-rung"]`)) === 1);
    check("ladder: the first step worked, the second asked", (await count(`${s} .reader-step[data-state="shown"]`)) === 1 && (await count(`${s} .reader-step[data-state="ask"]`)) === 1);
    check("ladder: nothing after the problems yet", !/In each case the method is the same/.test(await flow()));
    await shot("reader-05-ladder");
    await fillAnswer(page, `${s} .reader-step[data-state="ask"] .input-answer`, "1/4");
    await confidence(`${s} .reader-step[data-state="ask"]`, 2);
    await page.locator(`${s} .reader-step[data-state="ask"] button:has-text("Check")`).click();
    await answered(7611);
    check("ladder: step graded right", /Right/.test(await text(`${s} .reader-question[data-item-id="7611"] [data-testid="reader-result"]`)));
    await page.waitForSelector(`${s} [data-testid="reader-rung"][data-rung="1"]`);
    check("ladder: the second problem asks its first step, the next one locked", (await count(`${s} [data-rung="1"] .reader-step[data-state="ask"]`)) === 1 && (await count(`${s} [data-rung="1"] .reader-step[data-state="locked"]`)) === 1);
    await fillAnswer(page, `${s} [data-rung="1"] .reader-step[data-state="ask"] .input-answer`, "3");
    await page.keyboard.press("Enter");
    await page.keyboard.press("2");
    await page.keyboard.press("Enter");
    await answered(7612);
    await page.waitForSelector(`${s} [data-rung="1"] .reader-step[data-state="ask"] .reader-question[data-item-id="7613"]`);
    check("ladder: the working of the step answered is shown", /Three of the 36 equally likely rolls total 4/.test(await text(`${s} [data-rung="1"]`)));
    await page.locator(`${s} [data-rung="1"] .reader-step[data-state="ask"] [data-testid="reader-no-idea"]`).click();
    await answered(7613);
    check("ladder: no step left to ask", (await count(`${s} .reader-step[data-state="ask"]`)) === 0 && (await count(`${s} [data-testid="reader-ladder-skip"]`)) === 0);
    check("read: the text goes on", /In each case the method is the same/.test(await flow()));
    await shot("reader-06-ladder-done");
  });

  // ---------------------------------------------------------------- the simulation, skipped; the end
  await step("try: skipped; the section finished", async () => {
    const s = stop("try");
    await page.waitForSelector(s);
    check("try: at the end of the reading", /Figure 6\.2/.test(await flow()));
    const img = await page.$eval(".reader-figure:not(.is-described) img", (el) => ({ ok: el.complete && el.naturalWidth > 0, alt: el.alt }));
    check("read: the book's drawing, its description as the text alternative", img.ok && /A rectangle standing for all the cases/.test(img.alt), JSON.stringify(img));
    check("read: no finish before the simulation is dealt with", (await count('[data-testid="reader-end"]')) === 0);
    await page.locator(`${s} [data-testid="reader-try-skip"]`).click();
    await page.waitForSelector('[data-testid="reader-end"]');
    check("try: marked skipped", (await count('[data-testid="reader-try-skipped"]')) === 1);
    await shot("reader-07-end");
    await page.locator('[data-testid="reader-end"] button:has-text("Finished reading")').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="reader-unit"]'));
  });

  // ---------------------------------------------------------------- the chapter page, and practising one concept
  await step("chapter: each concept's status, and its one action", async () => {
    // A client-side move keeps the mock's state (a full load would reset it).
    await page.evaluate(() => {
      history.pushState({}, "", "/chapters/6");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.waitForSelector('[data-testid="concept-list"] li[data-node="24"] a');
    const row = (n) => `[data-testid="concept-list"] li[data-node="${n}"]`;
    check("chapter: reading the chapter is the main way in", (await count('[data-testid="chapter-read"] a.btn-primary')) === 1);
    check("chapter: no second way of studying it", (await count('a[href*="/study"], button:has-text("Start studying")')) === 0);
    check("chapter: the concepts read in the session", (await page.getAttribute(row(21), "data-status")) === "read" && (await page.getAttribute(row(22), "data-status")) === "read");
    check("chapter: a concept not read yet links to the section that introduces it", (await page.getAttribute(row(23), "data-status")) === "unread" && (await page.getAttribute(`${row(23)} a`, "href")) === "/read/602" && /Read its section/.test(await text(`${row(23)} a`)));
    check("chapter: the tally", /2 read · 2 not read yet/.test(await text('[data-testid="concept-tally"]')), await text('[data-testid="concept-tally"]'));
    await shot("reader-08a-chapter");
    await page.click(`${row(21)} a:has-text("Practise")`);
    await page.waitForSelector('[data-testid="practise-count"]');
    check("practise: the concept named, problems counted", /Practise: Conditional probability/.test(await text("h1")) && /2 problems, none answered before/.test(await text('[data-testid="practise-count"]')), await text('[data-testid="practise-count"]'));
    await page.waitForSelector('.crumbs a:has-text("Conditional Probability")');
    check("practise: back to the chapter in the crumbs", (await page.getAttribute('.crumbs a:has-text("Conditional Probability")', "href")) === "/chapters/6");
    await shot("reader-08b-practise");
    for (const [label, done] of [["Next problem", false], ["Finish", true]]) {
      await page.locator('[data-testid="no-idea"]').click();
      await page.waitForSelector('[data-testid="answer-result"]');
      await page.locator(`.item-answer button:has-text("${label}")`).click();
      if (!done) await page.waitForFunction(() => !document.querySelector('[data-testid="answer-result"]'));
    }
    await page.waitForSelector('[data-testid="practise-done"]');
    await page.click('[data-testid="practise-done"] a:has-text("Back to the chapter")');
    await page.waitForSelector(`${row(21)} a:has-text("Practise")`);
    await page.click(`${row(21)} a:has-text("Practise")`);
    await page.waitForSelector('[data-testid="practise-seen-note"]');
    check("practise again: says plainly that every problem has been seen", /answered every one of these problems before/.test(await text('[data-testid="practise-seen-note"]')) && /seen before/.test(await text(".item-head")));
    await shot("reader-08c-practise-seen");
  });

  await step("map: a concept leads into its section and its practice", async () => {
    await page.evaluate(() => {
      history.pushState({}, "", "/books/1/graph?chapter=6&node=21");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.waitForSelector('[data-testid="node-actions"]');
    check("map: read its section", (await page.getAttribute('[data-testid="node-actions"] a:has-text("Read its section")', "href")) === "/read/601");
    check("map: practise, once read", (await page.getAttribute('[data-testid="node-actions"] a:has-text("Practise")', "href")) === "/concepts/21/practise");
  });

  // ---------------------------------------------------------------- the chapter's sections
  await step("contents: the chapter's sections", async () => {
    // A client-side move keeps the mock's state (a full load would reset it).
    await page.evaluate(() => {
      history.pushState({}, "", "/chapters/6/read");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.waitForSelector('[data-testid="reader-contents"]');
    const rows = await page.$$eval('[data-testid="reader-contents"] li', (els) => els.map((e) => e.textContent.replace(/\s+/g, " ").trim()));
    check("contents: three sections in order", rows.length === 3 && /^6\.1/.test(rows[0]) && /^6\.2/.test(rows[1]) && /^6\.3/.test(rows[2]), rows.join(" | "));
    check("contents: the section read in the session is marked", /read /.test(rows[0]), rows[0]);
    check("contents: minutes for each", rows.every((r) => /about \d+ min/.test(r)), rows.join(" | "));
    check("contents: a known section is passed over by the sessions", /Already known, skipped by your sessions/.test(rows[2]) && !/Already known/.test(rows[1]), rows[2]);
    check("contents: opens with an introduction", (await count('[data-testid="screen-intro"][data-intro="reader"]')) === 1);
    await shot("reader-08-contents");
    await page.click('[data-unit="602"] a');
    await page.waitForSelector('[data-testid="reader-unit"][data-unit="602"]');
  });

  // ---------------------------------------------------------------- one section on its own page
  await step("page: a section read on its own", async () => {
    check("page: titled", /6\.2 Order matters/.test(await text(".reader-title")));
    const s = stop("recall");
    await fillAnswer(page, `${s} .input-answer`, "0.25");
    await confidence(s, 2);
    await page.locator(`${s} button:has-text("Check")`).click();
    await answered(7621);
    const r = await text(`${s} [data-testid="reader-result"]`);
    check("page: the foreseen mistake explained", /Not right/.test(r) && /you answered 0\.25/.test(r) && /About this answer/.test(r), r);
    check("page: a table of the book", (await count(".reader-table table")) === 1);
    await shot("reader-09-page");
    await page.locator('[data-testid="reader-end"] button:has-text("Finished reading")').click();
    await page.waitForSelector('[data-testid="reader-next"]');
    check("page: marked read, the next section offered", /Marked as read/.test(await text('[data-testid="reader-next"]')));
    await page.locator('[data-testid="reader-next"] a:has-text("Read the next section")').click();
    await page.waitForSelector('[data-testid="reader-unit"][data-unit="603"]');
    check("page: a section not laid out yet says so", (await count('[data-testid="reader-plain"]')) === 1 && (await count('[data-testid="reader-stop"]')) === 0);
    await page.locator('[data-testid="reader-end"] button:has-text("Finished reading")').click();
    await page.waitForSelector('[data-testid="reader-next"]');
    check("page: the last section has no next", /last section of the chapter/.test(await text('[data-testid="reader-next"]')));
    await shot("reader-10-last");
  });

  await t.finish("reader");
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
