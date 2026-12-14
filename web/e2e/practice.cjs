// Today's two doors, Practice, and what is opened from a concept, against the MOCK build (see
// run.cjs): each book's line on Today (its next section, what waits, Practise in its menu) and the
// book's plan on its page, reviews answered in Practice with the book's cards in the same queue, a
// section read from the book's line, practice on what was just read, a chapter's and a concept's
// practice (the concept's actions in its right-click menu, a long press on a phone), the
// apprentice and a mission opened from a concept (one written on first open). Screenshots into e2e/shots/. Exits non-zero on a
// failed check, a layout problem (see lib.cjs) or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open, fillAnswer } = require("./lib.cjs");

(async () => {
  const t = await open();
  const { page, BASE, VIEW, check, text, count, shot, step } = t;

  const confidence = (n) => page.locator(".conf-btn").nth(n - 1).click();
  const clickText = (label) => page.locator(`button:has-text("${label}")`).first().click();
  const waitItem = (id) => page.waitForSelector(`.item-answer[data-item-id="${id}"]`);
  const book1 = '[data-testid="today-books"] .book-row[data-book-id="1"]';
  // The book's cards come in the same queue as its concepts: answer each one that turns up (rated
  // Easy, so it is not back within the session) and count them.
  let cards = 0;
  const answerCards = async (after) => {
    await page.waitForSelector(`.item-answer[data-item-id="${after}"]`, { state: "detached" });
    for (;;) {
      await page.waitForSelector('[data-testid="card"], .item-answer, [data-testid="practice-done"]');
      if (!(await count('[data-testid="card"]'))) return;
      const id = await page.getAttribute('[data-testid="card"]', "data-card-id");
      const type = await page.getAttribute('[data-testid="card"]', "data-card-type");
      if (await count('[data-testid="card-reveal"]')) await page.click('[data-testid="card-reveal"]');
      else {
        if (type === "choice" || type === "truefalse") await page.locator('[data-testid="card"] .choice').first().click();
        else if (type === "calculation") await fillAnswer(page, '[data-testid="card"] .input-answer', "1/3");
        else await page.fill('[data-testid="card"] textarea', "Because of how the evidence came about.");
        await page.locator('[data-testid="card"] .conf-btn').nth(1).click();
        await page.click('[data-testid="card-check"]');
      }
      await page.waitForSelector('[data-testid="card-result"]');
      if (!cards && (await count('[data-testid="card-page"]'))) {
        // Answered, a card's page opens in place too (the Reader's text, or the printed page).
        await page.click('[data-testid="card-page"]');
        await page.waitForSelector('.modal [data-testid="cite-excerpt"], .modal .cite-page');
        check("card: its page opens in place", (await count(".modal")) === 1);
        await page.keyboard.press("Escape");
        await page.waitForSelector(".modal", { state: "detached" });
      }
      await page.click('[data-testid="rate-4"]');
      cards++;
      await page.waitForFunction((cid) => document.querySelector('[data-testid="card"]')?.getAttribute("data-card-id") !== cid, id);
    }
  };
  // Move within the app, as a link does: a page load would start the mock afresh, forgetting what
  // was read and answered.
  const go = (path) =>
    page.evaluate((p) => {
      history.pushState({}, "", p);
      dispatchEvent(new PopStateEvent("popstate"));
    }, path);

  // ---------------------------------------------------------------- Today
  await step("today: a line per book, with both doors", async () => {
    await page.goto(BASE + "/today");
    await page.waitForSelector(`${book1} [data-testid="book-read"]`);
    check("today: the book's line has Read, and Practise in its menu", (await count(`${book1} [data-testid="book-read"]`)) === 1 && (await t.menuLabels(book1)).includes("Practise"));
    check("today: Read names the next section", /6\.1 Conditional probability/.test(await text(`${book1} [data-testid="book-read"]`)), await text(`${book1} [data-testid="book-read"]`));
    check("today: what is waiting for the book, concepts and cards", /5 waiting · 3 new/.test(await text(`${book1} [data-testid="book-waiting"]`)), await text(`${book1} [data-testid="book-waiting"]`));
    const everywhere = await page.evaluate(() => window.__marginMock.today().then((v) => v.practice));
    check("today: what is waiting everywhere, concepts and cards", everywhere.due > 0 && everywhere.cards_due > 0 && Number(await text('[data-testid="today-due"]')) === everywhere.due + everywhere.cards_due + everywhere.practice + everywhere.prove + everywhere.cards_new, `${await text('[data-testid="today-due"]')} / ${JSON.stringify(everywhere)}`);
    check("today: a new book asks for its material first", (await count('.book-row[data-book-id="2"] [data-testid="book-read"]')) === 0 && (await count('.book-row[data-book-id="2"] [data-testid="book-prepare"]')) === 1);
    check("today: streak, daily goal and XP", (await count('[data-testid="player"]')) === 1 && /XP/.test(await text('[data-testid="player"]')) && /daily goal/.test(await text('[data-testid="goal"]')));
    check("today: everything waiting, with Start practice and Continue reading", /\d+/.test(await text('[data-testid="today-due"]')) && (await page.getAttribute('[data-testid="today-start"]', "href")) === "/practice?all=1" && (await count('[data-testid="today-continue"]')) === 1);
    check("today: the decks, each with a button that starts it", (await count('[data-testid="today-decks"] [data-testid="deck-play"]')) >= 1);
    check("today: the plan, the week and the calendar are elsewhere", (await count('[data-testid="plan-card"], [data-testid="forecast"], [data-testid="heatmap"]')) === 0);
    await shot("practice-00-today");
    // The book's title opens its page, which has the plan's finish date.
    await page.click(`${book1} .book-row-title`);
    await page.waitForURL(/\/books\/1$/);
    await page.waitForSelector('[data-testid="plan-card"]');
    check("book page: the plan's finish date", /reach your goal on/.test(await text('[data-testid="plan-card"]')), await text('[data-testid="plan-card"]'));
    await page.locator('.nav a:has-text("Today")').click(); // in the app: a reload would reset the mock
    await page.waitForSelector(`${book1} [data-testid="book-read"]`);
    await t.menu(book1, "Practise");
    await page.waitForURL(/\/practice\?book=1$/);
  });

  // ---------------------------------------------------------------- reviews in Practice
  await step("practice: a numeric review", async () => {
    await waitItem(5201);
    // The question names a figure of the book: its picture is shown above the question, labelled.
    await page.waitForFunction(() => {
      const img = document.querySelector('.item-answer [data-testid="book-figure"] img');
      return !!img && img.complete && img.naturalWidth > 0;
    });
    check("practice: the book's figure the question names, above the question", (await text('.item-answer [data-testid="book-figure"] figcaption')) === "Figure 5.1" && (await count('.item-answer .item-question ~ [data-testid="book-figure"]')) === 0);
    check("practice: counts in the head", /^\d+ due/.test(await text('[data-testid="practice-counts"]')), await text('[data-testid="practice-counts"]'));
    check("practice: reason tag", (await text('[data-testid="reason-tag"]')) === "due");
    check("practice: a plain reason has no explanation to tap", (await count(".item-head .hint")) === 0);
    check("practice: concept not named before the answer", !/Multiplication rule/.test(await text("main")));
    check("confidence taps say what they stand for", /Unsure\s*~40%/.test(await text(".confidence")) && /Certain\s*~95%/.test(await text(".confidence")), await text(".confidence"));
    if (VIEW === "phone") {
      // As a thumb does it: a tap on the box brings MathLive's keyboard up, and Enter (its return
      // key) without a confidence steps out of the box. The keyboard goes and stays gone, with the
      // focus out of the box, so that 1, 2 or 3 pick how sure (it used to come back 300 ms later).
      const box = page.locator(".item-answer .input-answer").first();
      await box.tap();
      await page.waitForFunction(() => window.mathVirtualKeyboard && window.mathVirtualKeyboard.visible);
      await page.keyboard.type("abc");
      await page.waitForSelector(".item-answer .math-host.is-filled");
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => !window.mathVirtualKeyboard.visible);
      await page.waitForTimeout(800); // longer than MathLive's 300 ms timers
      const after = await page.evaluate(() => ({ keyboard: window.mathVirtualKeyboard.visible, focus: document.activeElement.tagName }));
      check("phone: the keyboard stays away once the box steps out for a confidence", !after.keyboard && after.focus === "BODY", JSON.stringify(after));
    } else {
      await fillAnswer(page, ".input-answer", "abc");
      await page.keyboard.press("Enter");
    }
    check("practice: nudged for a confidence", (await count('.field-hint:has-text("Press 1, 2 or 3")')) === 1);
    await page.keyboard.press("2");
    await page.keyboard.press("Enter");
    await page.waitForSelector(".field-error");
    check("practice: unreadable answer shown inline (422)", /Could not read/.test(await text(".field-error")), await text(".field-error"));
    await fillAnswer(page, ".input-answer", "0.16");
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="answer-result"]');
    check("practice: graded correct", /Correct/.test(await text('[data-testid="answer-result"]')));
    const note = await text('[data-testid="learner-note"]');
    check("practice: learner note names the concept after the answer", /Multiplication rule/.test(note), note);
    check("practice: leads with when it comes back", /Next review (in \d+ (days|weeks|months)|tomorrow)/.test(note), note);
    await shot("practice-01-numeric");
    await clickText("Next question");
  });

  await step("practice: a choice, answered wrong", async () => {
    await waitItem(5202);
    check("practice: second reason tag", (await text('[data-testid="reason-tag"]')) === "overconfident");
    await page.locator(".choice").nth(0).click();
    await confidence(3);
    await clickText("Check");
    await page.waitForSelector('[data-testid="answer-result"]');
    check("choice: graded wrong", /Not quite/.test(await text('[data-testid="answer-result"]')));
    check("choice: right option marked", (await count(".choice.is-right")) === 1 && (await count(".choice.is-wrong")) === 1);
    check("choice: a note on this foreseen mistake", /About this answer/.test(await text('[data-testid="answer-note"]')));
    check("choice: the book's passage quoted", (await count('[data-testid="book-passage"] .cite')) === 1);
    await shot("practice-02-choice");
    // Its chip opens the Reader's text of that section in place, at the cited block, flashed.
    await page.click('[data-testid="book-passage"] .cite');
    await page.waitForSelector('[data-testid="cite-excerpt"] [data-cited="1"]');
    check("choice: the cited block flashes", (await count('[data-testid="cite-excerpt"] [data-cited="1"].is-flash')) === 1);
    check("choice: the excerpt is the book's text", (await count('[data-testid="cite-excerpt"] .reader-block')) > 0 && (await count(".modal .cite-page")) === 0);
    const href = await page.getAttribute('[data-testid="cite-open-reader"]', "href");
    check("choice: Open in the Reader goes to the block", /^\/read\/\d+#b\d+$/.test(href || ""), href);
    await shot("practice-02b-citation");
    await page.click('[data-testid="cite-show-page"]');
    await page.waitForSelector(".modal .cite-page");
    check("choice: Show the page shows the printed page", (await count('[data-testid="cite-excerpt"]')) === 0);
    await page.keyboard.press("Escape");
    await page.waitForSelector(".modal", { state: "detached" });
    check("choice: Practice is not left", (await count('.item-answer[data-item-id="5202"]')) === 1);
    await clickText("Next question");
  });

  await step("practice: free text, spot-check disagreement", async () => {
    await waitItem(5203);
    await page.fill(".item-answer textarea", "The host knows where the car is and never opens that door. My first pick stays at 1/3, so the other door has 2/3.");
    await confidence(2);
    await clickText("Check");
    await page.waitForSelector('[data-testid="free-grade"]');
    check("free: score shown", /Score 100%/.test(await text('[data-testid="answer-result"]')), await text('[data-testid="answer-result"]'));
    check("free: a second look is offered", /Second look/.test(await text('[data-testid="spot-check"]')));
    await clickText("I disagree");
    await page.fill(".spot-check .percent-num", "40");
    await clickText("Save my score");
    await page.waitForSelector('[data-testid="spot-check-done"]');
    check("spot-check: own score recorded", /40%.*replaces the grade/.test(await text('[data-testid="spot-check-done"]')), await text('[data-testid="spot-check-done"]'));
    await shot("practice-03-free");
    await clickText("Next question");
  });

  await step("practice: I have no idea, then nothing left", async () => {
    await waitItem(5503);
    await page.locator('[data-testid="no-idea"]').click();
    await page.waitForSelector('[data-testid="answer-result"]');
    // A written answer given up on: scored nothing, with no grading call.
    check("practice: I have no idea is an answer", /Score\s*0%/.test(await text('[data-testid="answer-result"]')) && (await count('[data-testid="answer-note"]')) === 0, await text('[data-testid="answer-result"]'));
    await clickText("Next question");
    await answerCards(5503); // the book's cards, after its concepts here
    check("practice: the book's cards in the same queue", cards >= 3, String(cards));
    await page.waitForSelector('[data-testid="practice-done"]');
    check("practice: done, with the count", /That is everything for now/.test(await text('[data-testid="practice-done"]')) && (await text('[data-testid="summary-answered"]')) === String(4 + cards), await text('[data-testid="practice-done"]'));
    check("practice: the summary, with the share recalled", (await text('[data-testid="summary-answered"]')) === String(4 + cards) && /recalled/.test(await text('[data-testid="summary"]')));
    await shot("practice-04-done");
    await page.locator('[data-testid="practice-done"] a:has-text("Back to Today")').click();
  });

  // ---------------------------------------------------------------- the Read door
  await step("read: continue reading", async () => {
    await page.waitForSelector(`${book1} [data-testid="book-waiting"]`);
    check("today: nothing waiting for the book now, every answer counted", /nothing waiting/.test(await text(`${book1} [data-testid="book-waiting"]`)) && new RegExp(`^${4 + cards} / `).test(await text('[data-testid="goal"]')), `${await text(`${book1} [data-testid="book-waiting"]`)} / ${await text('[data-testid="goal"]')}`);
    await page.click(`${book1} [data-testid="book-read"]`);
    await page.waitForURL(/\/read\/601$/);
    await page.waitForSelector('[data-testid="reader-unit"]');
    check("read: no simulation stop", (await count('[data-testid="reader-stop"][data-kind="try"]')) === 0);
    const q = (kind) => `[data-testid="reader-stop"][data-kind="${kind}"]`;
    await page.locator(`${q("recall")} .choice`).nth(0).click();
    await page.locator(`${q("recall")} .conf-btn`).nth(1).click();
    await page.locator(`${q("recall")} button:has-text("Check")`).click();
    await page.waitForSelector(`${q("recall")} [data-testid="reader-result"]`);
    await fillAnswer(page, `${q("predict")} .input-answer`, "1/3");
    await page.locator(`${q("predict")} .conf-btn`).nth(1).click();
    await page.locator(`${q("predict")} button:has-text("Check")`).click();
    await page.waitForSelector(".reader-block.is-answer");
    await page.locator(`${q("example")} [data-testid="reader-no-idea"]`).click();
    await page.waitForSelector(`${q("example")} [data-testid="reader-result"]`);
    await shot("practice-05-read");
    const first = await page.getAttribute('[data-testid="reader-unit"]', "data-unit");
    await page.locator('[data-testid="reader-end"] button:has-text("Next")').click();
    await page.waitForSelector(`[data-testid="reader-next"], [data-testid="reader-unit"]:not([data-unit="${first}"])`);
  });

  await step("practice: what was just read", async () => {
    await page.locator('.nav a:has-text("Today")').click(); // in the app: a reload would reset the mock
    await page.waitForSelector(`${book1} [data-testid="book-waiting"]`);
    check("today: Read moves on to the next section", !/6\.1 Conditional probability/.test(await text(`${book1} [data-testid="book-next"]`)), await text(`${book1} [data-testid="book-next"]`));
    const afterRead = await page.evaluate(() => window.__marginMock.today().then((v) => v.practice));
    check("today: Practice has what was just read", /^1 waiting$/.test(await text(`${book1} [data-testid="book-waiting"]`)) && afterRead.practice === 1 && Number(await text('[data-testid="today-due"]')) === afterRead.due + afterRead.cards_due + afterRead.practice + afterRead.prove + afterRead.cards_new, `${await text(`${book1} [data-testid="book-waiting"]`)} / ${await text('[data-testid="today-due"]')} / ${JSON.stringify(afterRead)}`);
    await t.menu(book1, "Practise");
    await waitItem(5101);
    check("practice: reason is new", (await text('[data-testid="reason-tag"]')) === "new");
    check("practice: a concept just read is named up front", /Conditional probability/.test(await text(".item-head")), await text(".item-head"));
    await shot("practice-06-new");
    await fillAnswer(page, ".input-answer", "1/3");
    await page.keyboard.press("Enter");
    await page.keyboard.press("2");
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="answer-result"]');
    check("practice: right", /Correct/.test(await text('[data-testid="answer-result"]')));
    await page.keyboard.press("Enter"); // the focused "next" button
    await waitItem(5102);
    await fillAnswer(page, ".input-answer", "27%");
    await confidence(1);
    await clickText("Check");
    await page.waitForSelector('[data-testid="answer-result"]');
    await clickText("Next question");
    await page.waitForSelector('[data-testid="practice-done"]');
  });

  // ---------------------------------------------------------------- a chapter's and a concept's practice
  await step("chapter: its practice and the concept's actions", async () => {
    await go("/chapters/6");
    await page.waitForSelector('[data-testid="concept-list"]');
    check("chapter: the concepts carry no buttons", (await count('[data-testid="concept-list"] .btn')) === 0);
    const read = await t.menuLabels('li[data-node="21"]');
    check("chapter: a concept read has its three actions in its menu", read.slice(0, 3).join("|") === "Practise this concept|Argue with the apprentice|Try a mission" && read.includes("Show on the concept map"), read.join("|"));
    const unread = await t.menuLabels('li[data-node="24"]');
    check("chapter: a concept not read yet has none of them", !unread.includes("Practise this concept") && !unread.includes("Argue with the apprentice") && unread.includes("Show on the concept map"), unread.join("|"));
    await shot("practice-07-chapter");
    await t.openMenu('li[data-node="21"]');
    await shot("practice-07b-concept-menu", false);
    await page.keyboard.press("Escape");
    await page.waitForSelector('[data-testid="context-menu"]', { state: "detached" });
    await page.click('[data-testid="practise-chapter"]');
    await page.waitForURL(/\/practice\?chapter=6$/);
    await page.waitForSelector('[data-testid="practice-done"], .item-answer');
    check("chapter practice: scoped to the chapter", /this chapter/.test(await text("main h1")), await text("main h1"));
  });

  // ---------------------------------------------------------------- the apprentice, opened from a concept
  await step("apprentice: wrong, then right", async () => {
    await go("/chapters/6");
    await page.waitForSelector('li[data-node="21"]');
    await t.menu('li[data-node="21"]', "Argue with the apprentice");
    await page.waitForURL(/\/concepts\/21\/apprentice$/);
    await page.waitForSelector('[data-testid="apprentice"]');
    check("apprentice: the concept is not named above the solution", !/Conditional probability/.test(await text("main .page-head")));
    check("apprentice: nothing revealed at the start", (await count('[data-testid="apprentice-reveal"]')) === 0);
    check("apprentice: three turns", /3 turns left/.test(await text(".block-head")), await text(".block-head"));
    await shot("practice-08-apprentice");
    await clickText("Send argument");
    check("apprentice: asks for a confidence", /How sure are you/.test(await text('[data-testid="apprentice-error"]')));
    await confidence(2);
    await page.fill(".composer textarea", "Something here is off");
    await clickText("Send argument");
    await page.waitForFunction(() => /Point at the step/.test(document.querySelector('[data-testid="apprentice-error"]')?.textContent || ""));
    await page.click('[data-step="3"]');
    await page.fill(".composer textarea", "Wrong");
    await clickText("Send argument");
    await page.waitForFunction(() => /Say why that step is wrong/.test(document.querySelector('[data-testid="apprentice-error"]')?.textContent || ""));
    check("apprentice: 422 messages shown, no turn used", /3 turns left/.test(await text(".block-head")));
    await page.fill(".composer textarea", "referee offline: this conclusion does not follow from the steps");
    await clickText("Send argument");
    await page.waitForFunction(() => /referee is unavailable/.test(document.querySelector('[data-testid="apprentice-error"]')?.textContent || ""));
    check("apprentice: 503 keeps the turn and offers a retry", /3 turns left/.test(await text(".block-head")) && (await count('button:has-text("Try again")')) >= 1);
    await page.fill(".composer textarea", "This conclusion does not follow from the steps above");
    await clickText("Try again");
    await page.waitForSelector('[data-verdict="wrong_step"]');
    check("apprentice: wrong step, two turns left", /2 turns left/.test(await text(".block-head")), await text(".block-head"));
    await page.click('[data-step="1"]');
    await page.fill(".composer textarea", "The 90% is the chance of a positive given the condition. With a 5% base rate most positives come from healthy people.");
    await confidence(3);
    await clickText("Send argument");
    await page.waitForSelector('[data-verdict="convinced"]');
    check("apprentice: step 1 given up", (await count('[data-step="1"].is-conceded')) === 1);
    await page.click('[data-step="2"]');
    await page.fill(".composer textarea", "The two runs are independent, so a second positive multiplies the odds again.");
    await confidence(2);
    await clickText("Send argument");
    await page.waitForSelector('[data-testid="apprentice-reveal"]');
    const reveal = await text('[data-testid="apprentice-reveal"]');
    check("apprentice: reveal lists both errors and the score", /2 planted errors/.test(reveal) && /100%/.test(reveal) && /The correct solution/.test(reveal), reveal.slice(0, 120));
    check("apprentice: learner note", (await count('[data-testid="apprentice-reveal"] [data-testid="learner-note"]')) === 1);
    await shot("practice-09-apprentice-reveal");
    await clickText("Continue");
    await page.waitForSelector('[data-testid="activity-done"]');
  });

  await step("apprentice: another one is written, and opens when ready", async () => {
    await page.click('[data-testid="activity-another"]');
    await page.waitForSelector('[data-testid="activity-writing"]');
    check("writing: says what is happening", /Being written/.test(await text('[data-testid="activity-writing"]')));
    await shot("practice-10-writing");
    await page.waitForSelector('[data-testid="apprentice"][data-done="false"]', { timeout: 20000 });
    check("writing: the new exchange starts fresh", /3 turns left/.test(await text(".block-head")), await text(".block-head"));
  });

  await step("apprentice: a clean solution, accepted", async () => {
    await page.goto(BASE + "/concepts/43/apprentice");
    await page.waitForSelector('[data-testid="apprentice"]');
    await confidence(2);
    await clickText("This solution is correct");
    await page.waitForSelector('[data-testid="apprentice-reveal"]');
    check("apprentice: clean solution revealed as clean", /This solution was correct/.test(await text('[data-testid="apprentice-reveal"]')));
    await clickText("Continue");
    await page.waitForSelector('[data-testid="activity-done"]');
  });

  // ---------------------------------------------------------------- a mission, opened from the map
  await step("mission: from the concept's panel on the map", async () => {
    await page.goto(BASE + "/books/1/graph?node=17");
    await page.waitForSelector('[data-testid="node-panel"] [data-testid="open-mission"]');
    check("map: the concept offers the apprentice and a mission", (await count('[data-testid="node-panel"] [data-testid="open-apprentice"]')) === 1);
    await page.click('[data-testid="node-panel"] [data-testid="open-mission"]');
    await page.waitForURL(/\/concepts\/17\/mission$/);
    await page.waitForSelector('[data-testid="mission-case"][data-case="1"]');
    check("mission: pair type withheld", (await count('[data-testid="pair-type"]')) === 0);
    check("mission: last tool is None of these", (await text(".choice >> nth=3")).endsWith("None of these"));
    await page.locator('.choice:has-text("Multiply")').click();
    await fillAnswer(page, ".input-answer", "0.06");
    await confidence(2);
    await shot("practice-11-mission");
    await clickText("Check");
    await page.waitForSelector('[data-testid="mission-result"]');
    check("mission 1: right idea, right number", /Right idea/.test(await text('[data-testid="mission-result"]')) && /Right number/.test(await text('[data-testid="mission-result"]')));
    await clickText("Next situation");
    await page.waitForSelector('[data-testid="mission-case"][data-case="2"]');
    await page.locator('.choice:has-text("Multiply")').click();
    await fillAnswer(page, ".input-answer", "0.5");
    await confidence(3);
    await clickText("Check");
    await page.waitForSelector('[data-testid="mission-result"]');
    check("mission 2: wrong idea, right number", /Wrong idea/.test(await text('[data-testid="mission-result"]')) && /Right number/.test(await text('[data-testid="mission-result"]')));
    await clickText("On to the last question");
    await page.waitForSelector('[data-testid="mission-boundary"]');
    check("mission: pair type told after both", /looked alike but needed different tools/.test(await text('[data-testid="pair-type"]')));
    await page.fill('[data-testid="mission-boundary"] textarea', "It would not apply when the two checks are not independent, for example when QA re-runs the same scenarios. Then you need the conditional probability.");
    await clickText("Hand it in");
    await page.waitForSelector('[data-testid="free-grade"]');
    check("mission: boundary graded", /Score 100%/.test(await text('[data-testid="answer-result"]')), await text('[data-testid="answer-result"]'));
    await shot("practice-12-mission-boundary");
    await clickText("Continue");
    await page.waitForSelector('[data-testid="activity-done"]');
  });

  await step("mission: written on first open", async () => {
    await page.goto(BASE + "/concepts/21/mission");
    await page.waitForSelector('[data-testid="activity-writing"]');
    await page.waitForSelector('[data-testid="mission-case"][data-case="1"]', { timeout: 20000 });
    check("mission: opens once written", (await count('[data-testid="mission-case"]')) === 1);
  });

  await step("a concept with nothing to practise", async () => {
    await page.goto(BASE + "/concepts/24/apprentice");
    await page.waitForSelector('[data-testid="activity-unavailable"]');
    check("unavailable: says why", /no practice problems yet/.test(await text('[data-testid="activity-unavailable"]')), await text('[data-testid="activity-unavailable"]'));
    await shot("practice-13-unavailable");
  });

  await t.finish("today and practice");
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
