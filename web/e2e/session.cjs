// Walks a whole daily session against the MOCK build (see run.cjs): every block type, from
// Today to the summary and back. Screenshots into e2e/shots/. Exits non-zero on a failed
// check, a layout problem (see lib.cjs) or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
//   EPISODE=buggy|clean  which spot-the-mistake episode the session contains. "buggy" is the
//                        suggested concept; "clean" picks the second concept on the Today
//                        page, whose episode has nothing wrong with it. Default: buggy on a
//                        phone, clean on a desktop, so the two registered runs cover both.
const { open, fillAnswer, answerOf } = require("./lib.cjs");

(async () => {
  const t = await open();
  const { page, BASE, VIEW, check, text, count, shot, step } = t;
  const EPISODE = process.env.EPISODE || (VIEW === "phone" ? "buggy" : "clean");
  const clean = EPISODE === "clean";
  console.log(`episode: ${EPISODE}`);

  const confidence = (n) => page.locator(".conf-btn").nth(n - 1).click();
  const clickText = (label) => page.locator(`button:has-text("${label}")`).first().click();
  const waitItem = (id) => page.waitForSelector(`.item-answer[data-item-id="${id}"]`);
  const where = () => text(".session-where");

  // ---------------------------------------------------------------- Today
  await step("today", async () => {
    await page.goto(BASE + "/books/1/today");
    await page.waitForSelector('[data-testid="today-counts"]');
    check("today: counts shown", /reviews? due/.test(await text('[data-testid="today-counts"]')) && /ready to learn/.test(await text('[data-testid="today-counts"]')));
    check("today: forecast in words", /sessions? left/.test(await text('[data-testid="plan-forecast"]')), await text('[data-testid="plan-forecast"]'));
    check("today: three concepts to choose from", (await count(".frontier-card")) === 3);
    check("today: outline shown", (await count('[data-testid="outline"] li')) >= 5, `${await count('[data-testid="outline"] li')} rows`);
    check("today: no streaks or points", !/streak|xp\b|points earned/i.test(await text("main")));
    await shot("session-00-today");
    if (clean) await page.click('.frontier-card[data-node="43"]');
    await clickText("Start session");
    await page.waitForURL(/\/sessions\/\d+$/);
  });

  // ---------------------------------------------------------------- forecast
  await step("forecast", async () => {
    await page.waitForSelector('[data-testid="forecast-block"]');
    // A long session reads on into the chapter's next sitting when there is one laid out (6.2 after 6.1; none after the waiting-time section).
    check("strip has one segment per block", (await count(".strip li")) === (clean ? 9 : 10), `${await count(".strip li")} segments`);
    check("first visit: how a session works", (await count('[data-testid="screen-intro"][data-intro="session"]')) === 1 && /leave at any time/.test(await text('[data-testid="screen-intro"]')));
    check("bar: part N of M", new RegExp(`part 1 of ${clean ? 9 : 10}`).test(await where()), await where());
    await page.click(".session-where .hint");
    check("bar: the ? says why this part is here", /guess the share of questions/.test(await text(".help-pop")), await text(".help-pop"));
    await page.keyboard.press("Escape");
    check("forecast: cannot lock in without a value", await page.locator('button:has-text("Lock in forecast")').isDisabled());
    await page.fill(".percent-num", "70");
    await shot("session-01-forecast");
    await clickText("Lock in forecast");
  });

  // ---------------------------------------------------------------- warm recall
  await step("recall: numeric", async () => {
    await waitItem(5201);
    check("recall: block named in the bar", /Review/.test(await where()), await where());
    check("recall: reason tag", (await text('[data-testid="reason-tag"]')) === "due");
    await page.click(".reason .hint");
    check("recall: the reason is explained on tap", /recall chance/.test(await text(".help-pop")), await text(".help-pop"));
    await page.keyboard.press("Escape");
    check("recall: concept not named before the answer", !/Multiplication rule/.test(await text("main")));
    check("confidence taps say what they stand for", /Unsure\s*~40%/.test(await text(".confidence")) && /Certain\s*~95%/.test(await text(".confidence")), await text(".confidence"));
    await fillAnswer(page, ".input-answer", "abc");
    await page.keyboard.press("Enter");
    check("recall: nudged for a confidence", (await count(".field-hint:has-text(\"Press 1, 2 or 3\")")) === 1);
    await page.keyboard.press("2");
    await page.keyboard.press("Enter");
    await page.waitForSelector(".field-error");
    check("recall: unreadable answer shown inline (422)", /Could not read/.test(await text(".field-error")), await text(".field-error"));
    await fillAnswer(page, ".input-answer", "0.16");
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="answer-result"]');
    check("recall: graded correct", /Correct/.test(await text('[data-testid="answer-result"]')));
    const note = await text('[data-testid="learner-note"]');
    check("recall: learner note names the concept after the answer", /Multiplication rule/.test(note), note);
    check("recall: leads with when it comes back, and is now mastered", /Next review (in \d+ (days|weeks|months)|tomorrow)/.test(note) && /mastered/.test(note), note);
    check("recall: no percentages in the note itself", !/%/.test(note), note);
    await page.click('[data-testid="learner-note"] .hint');
    check("recall: the ? shows how mastery moved", /mastery \d+% → \d+%/.test(await text(".help-pop")), await text(".help-pop"));
    await page.keyboard.press("Escape");
    await shot("session-02-recall-numeric");
    await clickText("Next question");
  });

  await step("recall: choice (answered wrong)", async () => {
    await waitItem(5202);
    check("recall: second reason tag", (await text('[data-testid="reason-tag"]')) === "overconfident");
    await page.locator(".choice").nth(0).click();
    await confidence(3);
    await clickText("Check");
    await page.waitForSelector('[data-testid="answer-result"]');
    check("choice: graded wrong", /Not quite/.test(await text('[data-testid="answer-result"]')));
    check("choice: right option marked", (await count(".choice.is-right")) === 1 && (await count(".choice.is-wrong")) === 1);
    check("choice: a note on this foreseen mistake", /no memory of the last five spins/.test(await text('[data-testid="answer-note"]')) && /About this answer/.test(await text('[data-testid="answer-note"]')));
    check("choice: the working, under its own name", (await count('.item-answer .block-label:has-text("Working")')) === 1 && (await count('.item-answer .block-label:has-text("Solution")')) === 0);
    check("choice: the book's passage quoted in full", /A fair process has no memory/.test(await text('[data-testid="book-passage"] .book-quote')) && (await count('[data-testid="book-passage"] .cite')) === 1);
    await shot("session-03-recall-choice");
    await clickText("Next question");
  });

  await step("recall: free text, spot-check disagreement", async () => {
    await waitItem(5203);
    await page.fill(".item-answer textarea", "The host knows where the car is and never opens that door. My first pick stays at 1/3, so the other door has 2/3.");
    await confidence(2);
    await clickText("Check");
    await page.waitForSelector('[data-testid="grading"]');
    check("free: grading state shown while the call is out", /Grading/.test(await text(".item-answer .actions")));
    await page.waitForSelector('[data-testid="free-grade"]');
    check("free: score shown", /Score 100%/.test(await text('[data-testid="answer-result"]')), await text('[data-testid="answer-result"]'));
    check("free: both key points marked met", (await count(".rubric .is-met")) === 2 && (await count(".rubric .is-missed")) === 0);
    check("free: model answer shown", /Model answer/.test(await text('[data-testid="free-grade"]')));
    check("free: a second look is offered", /Second look/.test(await text('[data-testid="spot-check"]')) && /your own score replaces/.test(await text('[data-testid="spot-check"]')));
    await shot("session-04-recall-free");
    await clickText("I disagree");
    await page.fill(".spot-check .percent-num", "40");
    await shot("session-04b-spot-check");
    await clickText("Save my score");
    await page.waitForSelector('[data-testid="spot-check-done"]');
    check("spot-check: own score recorded", /40%.*replaces the grade/.test(await text('[data-testid="spot-check-done"]')), await text('[data-testid="spot-check-done"]'));
    await clickText("Finish reviews");
  });

  // ---------------------------------------------------------------- the book, read in the session
  const tryIt = async (prediction, verdictWord) => {
    const t = '[data-testid="reader-stop"][data-kind="try"]';
    await page.waitForSelector(`${t} .input-answer`);
    await fillAnswer(page, `${t} .input-answer`, prediction);
    await page.locator(`${t} .conf-btn`).nth(2).click();
    await page.locator(`${t} button:has-text("Lock in and see")`).click();
    await page.waitForSelector(`${t} .sim[data-sim-status="done"]`, { timeout: 40000 });
    check(`try: verdict is ${verdictWord}`, new RegExp(verdictWord).test(await text(`${t} [data-testid="verdict"]`)), await text(`${t} [data-testid="verdict"]`));
    await shot("session-06-try");
    await page.locator(`${t} button:has-text("Explore it")`).click();
    await page.locator(`${t} button:has-text("Back to the reading")`).click();
    await page.waitForSelector('[data-testid="reader-try-done"]');
  };

  await step("read: the next section of the book", async () => {
    await page.waitForSelector('[data-testid="reader-unit"]');
    check("read: named in the bar", /Read the book/.test(await where()), await where());
    check("read: the section's title in the block head", new RegExp(clean ? "Expected waiting time" : "6\\.1 Conditional probability").test(await text('[data-testid="read-block-head"]')), await text('[data-testid="read-block-head"]'));
    check("read: no model-written explanation, no bridge", (await count('[data-testid="bridge"], [data-scaffold]')) === 0);
    await shot("session-05-read");
    if (!clean) {
      const q = (kind) => `[data-testid="reader-stop"][data-kind="${kind}"]`;
      await page.locator(`${q("recall")} .choice`).nth(0).click();
      await page.locator(`${q("recall")} .conf-btn`).nth(1).click();
      await page.locator(`${q("recall")} button:has-text("Check")`).click();
      await page.waitForSelector(`${q("recall")} [data-testid="reader-result"]`);
      check("read: question right", /Right/.test(await text(`${q("recall")} [data-testid="reader-result"]`)));
      await fillAnswer(page, `${q("predict")} .input-answer`, "1/3");
      await page.locator(`${q("predict")} .conf-btn`).nth(1).click();
      await page.locator(`${q("predict")} button:has-text("Check")`).click();
      await page.waitForSelector(".reader-block.is-answer");
      await page.locator(`${q("ladder")} [data-testid="reader-ladder-skip"]`).click();
      await page.waitForSelector('[data-testid="reader-ladder-skipped"]');
    }
    await tryIt(clean ? "3.5" : "1/6", "Miss");
    await page.locator('[data-testid="reader-end"] button:has-text("Finished reading")').click();
  });

  // ---------------------------------------------------------------- leave and resume
  await step("leave and resume", async () => {
    await page.waitForSelector('[data-testid="apprentice"]');
    await page.click('.session-tools a:has-text("Leave")');
    await page.waitForSelector("text=Session in progress");
    check("today: offers to continue", (await count('button:has-text("Continue session")')) === 1);
    await shot("session-08-today-in-progress");
    await clickText("Continue session");
    await page.waitForSelector('[data-testid="apprentice"]');
    check("resumed at the first block not done", /Spot the mistake/.test(await where()), await where());
  });

  // ---------------------------------------------------------------- spot the mistake
  if (!clean) {
    await step("apprentice: wrong, then right", async () => {
      check("apprentice: nothing revealed at the start", (await count('[data-testid="apprentice-reveal"]')) === 0);
      check("apprentice: three turns", /3 turns left/.test(await text(".block-head")), await text(".block-head"));
      await shot("session-09-apprentice");
      // no confidence yet
      await clickText("Send argument");
      check("apprentice: asks for a confidence", /How sure are you/.test(await text('[data-testid="apprentice-error"]')));
      // no step flagged: the server refuses (422)
      await confidence(2);
      await page.fill(".composer textarea", "Something here is off");
      await clickText("Send argument");
      await page.waitForFunction(() => /Point at the step/.test(document.querySelector('[data-testid="apprentice-error"]')?.textContent || ""));
      // too short an argument (422)
      await page.click('[data-step="3"]');
      await page.fill(".composer textarea", "Wrong");
      await clickText("Send argument");
      await page.waitForFunction(() => /Say why that step is wrong/.test(document.querySelector('[data-testid="apprentice-error"]')?.textContent || ""));
      check("apprentice: 422 messages shown, no turn used", /3 turns left/.test(await text(".block-head")));
      // the referee is unreachable (503): the turn is not used, and it can be retried
      await page.fill(".composer textarea", "referee offline: this conclusion does not follow from the steps");
      await clickText("Send argument");
      await page.waitForFunction(() => /referee is unavailable/.test(document.querySelector('[data-testid="apprentice-error"]')?.textContent || ""));
      check("apprentice: 503 keeps the turn and offers a retry", /3 turns left/.test(await text(".block-head")) && (await count('button:has-text("Try again")')) >= 1);
      await shot("session-10-apprentice-503");
      // turn 1: a step that is fine
      await page.fill(".composer textarea", "This conclusion does not follow from the steps above");
      await clickText("Try again");
      await page.waitForSelector('[data-verdict="wrong_step"]');
      check("apprentice: wrong step, two turns left", /2 turns left/.test(await text(".block-head")), await text(".block-head"));
      // turn 2: the right step, with a sound argument
      await page.click('[data-step="1"]');
      await page.fill(".composer textarea", "The 90% is the chance of a positive given the condition. With a 5% base rate most positives come from healthy people.");
      await confidence(3);
      await clickText("Send argument");
      await page.waitForSelector('[data-verdict="convinced"]');
      check("apprentice: step 1 given up", (await count('[data-step="1"].is-conceded')) === 1);
      check("apprentice: still no reveal", (await count('[data-testid="apprentice-reveal"]')) === 0);
      await shot("session-11-apprentice-convinced");
      // turn 3: the other error
      await page.click('[data-step="2"]');
      await page.fill(".composer textarea", "The two runs are independent, so a second positive multiplies the odds again.");
      await confidence(2);
      await clickText("Send argument");
      await page.waitForSelector('[data-verdict="convinced_all"]');
      await page.waitForSelector('[data-testid="apprentice-reveal"]');
      const reveal = await text('[data-testid="apprentice-reveal"]');
      check("apprentice: reveal lists both errors and the score", /2 planted errors/.test(reveal) && /100%/.test(reveal) && /The correct solution/.test(reveal), reveal.slice(0, 120));
      check("apprentice: exact against claimed", /Exact answer 0\.81/.test(reveal) && /claimed 0\.9/.test(reveal));
      check("apprentice: learner note", (await count('[data-testid="apprentice-reveal"] [data-testid="learner-note"]')) === 1);
      await shot("session-12-apprentice-reveal");
      await clickText("Continue");
    });
  } else {
    await step("apprentice: a clean solution, accepted", async () => {
      await shot("session-09-apprentice");
      await confidence(2);
      await clickText("This solution is correct");
      await page.waitForSelector('[data-verdict="agreed_clean"]');
      await page.waitForSelector('[data-testid="apprentice-reveal"]');
      const reveal = await text('[data-testid="apprentice-reveal"]');
      check("apprentice: clean solution revealed as clean", /This solution was correct/.test(reveal) && /100%/.test(reveal), reveal.slice(0, 120));
      await shot("session-12-apprentice-reveal");
      await clickText("Continue");
    });
  }

  // ---------------------------------------------------------------- the next sitting, in a long session
  if (!clean) {
    await step("read: a second section", async () => {
      await page.waitForSelector('[data-testid="reader-unit"][data-unit="602"]');
      const q = '[data-testid="reader-stop"][data-kind="recall"]';
      await fillAnswer(page, `${q} .input-answer`, "0.25");
      await page.locator(`${q} .conf-btn`).nth(0).click();
      await page.locator(`${q} button:has-text("Check")`).click();
      await page.waitForSelector(`${q} [data-testid="reader-note"]`);
      check("read: a foreseen mistake gets its note", /only the 26 red cards are in play/.test(await text(`${q} [data-testid="reader-note"]`)));
      await shot("session-13-read-second");
      await page.locator('[data-testid="reader-end"] button:has-text("Finished reading")').click();
    });
  }

  // ---------------------------------------------------------------- self-explanation
  await step("self-explain", async () => {
    await page.waitForSelector('[data-testid="self-explain"]');
    check("self-explain: timer visible", /^\d+:\d\d/.test(await text('[data-testid="explain-timer"]')), await text('[data-testid="explain-timer"]'));
    check("self-explain: a prompt on a concept read before, nothing predicted", /what makes a piece of evidence informative/.test(await text('[data-testid="explain-prompt"]')) && !/tempting answer|you predicted/i.test(await text('[data-testid="self-explain"]')) && /about 5 minutes/.test(await text('[data-testid="explain-timer"]')));
    await page.fill('[data-testid="self-explain"] textarea', "The tempting answer is one half, because two doors are left. That ignores that the host knows where the car is. His choice is evidence: the other door carries 2/3.");
    await shot("session-14-self-explain");
    await clickText("Hand it in");
    await page.waitForSelector('[data-testid="free-grade"]');
    check("self-explain: graded, both points met", /Score 100%/.test(await text('[data-testid="answer-result"]')), await text('[data-testid="answer-result"]'));
    check("self-explain: the book's passage where a model answer would be", (await count('[data-testid="self-explain"] [data-testid="book-passage"]')) === 1 && (await count('[data-testid="self-explain"] .block-label:has-text("Model answer")')) === 0);
    await clickText("Grade looks right");
    await page.waitForSelector('[data-testid="spot-check-done"]');
    await shot("session-15-self-explain-graded");
    await clickText("Continue");
  });

  // ---------------------------------------------------------------- practice
  await step("practice", async () => {
    const plan = clean
      ? [
          [5111, "5", "new"],
          [5001, "2/3", "due"],
        ]
      : [
          [5101, "1/3", "new"],
          [5001, "1/2", "contrast"],
          [5102, "0.27", "new"],
        ];
    for (const [i, [id, answer, reason]] of plan.entries()) {
      await waitItem(id);
      check(`practice ${i + 1}: reason is ${reason}`, (await text('[data-testid="reason-tag"]')) === reason);
      if (i === 0) {
        check("practice: a concept learned today is named up front", new RegExp(clean ? "Expected waiting time" : "Conditional probability").test(await text(".item-head")), await text(".item-head"));
        await shot("session-16-practice");
      }
      if (i === plan.length - 1) {
        // "I have no idea" is an answer: counted wrong, nothing to grade, no note.
        await page.locator('[data-testid="no-idea"]').click();
        await page.waitForSelector('[data-testid="answer-result"]');
        check("practice: I have no idea", /No answer given/.test(await text('[data-testid="answer-result"]')) && (await count('[data-testid="answer-note"]')) === 0, await text('[data-testid="answer-result"]'));
        await page.locator('.item-answer button:has-text("Finish practice")').click();
        continue;
      }
      await fillAnswer(page, ".input-answer", answer);
      await page.keyboard.press("Enter");
      await page.keyboard.press("2");
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-testid="answer-result"]');
      await page.keyboard.press("Enter"); // the focused "next" button
    }
  });

  // ---------------------------------------------------------------- transfer mission
  await step("mission", async () => {
    await page.waitForSelector('[data-testid="mission-case"][data-case="1"]');
    check("mission: pair type withheld", (await count('[data-testid="pair-type"]')) === 0);
    check("mission: last tool is None of these", (await text(".choice >> nth=3")).endsWith("None of these"));
    await page.locator('.choice:has-text("Multiply")').click();
    await fillAnswer(page, ".input-answer", "0.06");
    await confidence(2);
    await shot("session-17-mission-case");
    await clickText("Commit");
    await page.waitForSelector('[data-testid="mission-result"]');
    check("mission 1: right idea, right number", /Right idea/.test(await text('[data-testid="mission-result"]')) && /Right number/.test(await text('[data-testid="mission-result"]')));
    await clickText("Next situation");
    await page.waitForSelector('[data-testid="mission-case"][data-case="2"]');
    await page.locator('.choice:has-text("Multiply")').click(); // the wrong tool this time
    await fillAnswer(page, ".input-answer", "0.5");
    await confidence(3);
    await clickText("Commit");
    await page.waitForSelector('[data-testid="mission-result"]');
    const r2 = await text('[data-testid="mission-result"]');
    check("mission 2: wrong idea, right number", /Wrong idea/.test(r2) && /Right number/.test(r2), r2.slice(0, 80));
    await shot("session-18-mission-result");
    await clickText("On to the last question");
    await page.waitForSelector('[data-testid="mission-boundary"]');
    check("mission: pair type told after both", /looked alike but needed different tools/.test(await text('[data-testid="pair-type"]')));
    await page.fill('[data-testid="mission-boundary"] textarea', "It would not apply when the two checks are not independent, for example when QA re-runs the same scenarios. Then you need the conditional probability.");
    await clickText("Hand it in");
    await page.waitForSelector('[data-testid="free-grade"]');
    check("mission: boundary graded", /Score 100%/.test(await text('[data-testid="answer-result"]')), await text('[data-testid="answer-result"]'));
    await shot("session-19-mission-boundary");
    await clickText("Continue");
  });

  // ---------------------------------------------------------------- oral (typed for now)
  await step("oral", async () => {
    await waitItem(5204);
    check("oral: countdown from the suggested time", (await text('[data-testid="countdown"]')) === "1:30");
    await page.fill(".item-answer textarea", "Independent means one outcome does not change the probability of the other. The wheel has no memory, so each spin has the same chances. Expecting black to be due is the gambler's fallacy.");
    await page.waitForFunction(() => document.querySelector('[data-testid="countdown"]')?.textContent !== "1:30", null, { timeout: 5000 });
    await confidence(3);
    await shot("session-20-oral");
    await clickText("Check");
    await page.waitForSelector('[data-testid="free-grade"]');
    check("oral: graded", /Score 100%/.test(await text('[data-testid="answer-result"]')), await text('[data-testid="answer-result"]'));
    await clickText("Continue");
  });

  // ---------------------------------------------------------------- close
  await step("close and summary", async () => {
    await page.waitForSelector('[data-testid="close-block"]');
    check("close: every other block is done", (await count(".strip li.is-done")) === (await count(".strip li")) - 1);
    await page.locator(".rating button").nth(3).click();
    await page.fill('[data-testid="close-block"] .percent-num', "80");
    await shot("session-21-close");
    await page.locator('[data-testid="close-block"] button:has-text("End session")').click();
    await page.waitForSelector('[data-testid="session-summary"]');
    const sum = await text('[data-testid="session-summary"]');
    console.log("    summary:", sum.slice(0, 220));
    check("summary: score against forecast", /\d+ of \d+ graded questions right/.test(sum) && /You forecast 70%/.test(sum));
    check("summary: newly mastered named", /Newly mastered.*Independence/.test(sum));
    check("summary: missed named", /Missed today.*Gambler's fallacy/.test(sum));
    check("summary: plan forecast", /sessions? left/.test(sum));
    check("summary: bedtime five offered", /bedtime five/.test(sum));
    check("summary: stats in plain words", /reviews/.test(await text('[data-testid="session-summary"] .stats')) && /newly mastered/.test(await text('[data-testid="session-summary"] .stats')));
    await shot("session-22-summary");
    await page.locator('a:has-text("Back to Today")').first().click();
    await page.waitForSelector('[data-testid="done-today"]');
    check("today: shows the result, not a prompt to do more", /Today's session is done/.test(await text('[data-testid="done-today"]')) && !(await page.locator('button:has-text("Start session")').isVisible()));
    await shot("session-23-today-done");
  });

  await t.finish("daily session");
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
