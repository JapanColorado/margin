// Practice with cards and concepts in one queue, against the MOCK build (see run.cjs): the overview
// (counts, the picker with its tabs, Ctrl+click and a long press, the choice remembered), a whole
// session through every card type and a concept problem (no answer on the page before the attempt,
// Show answer and the rating row for self-rated cards, a note type's card drawn in its own style
// with its back taking the front's place, the confidence tap and the derived rating
// for the rest, a short answer's verdict overruled), a card flagged, edited in the full editor, reported and suspended, the
// summary with its XP, and a five-minute session cut short by the clock. Screenshots into e2e/shots/. Exits
// non-zero on a failed check, a layout problem (see lib.cjs) or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open, fillAnswer } = require("./lib.cjs");

(async () => {
  const t = await open();
  const { page, BASE, VIEW, check, text, count, shot, step } = t;
  const phone = VIEW === "phone";
  const card = '[data-testid="card"]';
  // What is on screen: a card's id, an item's id, or nothing; and a wait for it to change, so a
  // step never acts on the question it has just answered.
  const current = () =>
    page.evaluate(() => {
      const c = document.querySelector('[data-testid="card"]');
      const i = document.querySelector(".item-answer[data-item-id]");
      return c ? `c${c.getAttribute("data-card-id")}` : i ? `i${i.getAttribute("data-item-id")}` : "";
    });
  const moved = (was) =>
    page.waitForFunction(
      (w) => {
        const c = document.querySelector('[data-testid="card"]');
        const i = document.querySelector(".item-answer[data-item-id]");
        const now = c ? `c${c.getAttribute("data-card-id")}` : i ? `i${i.getAttribute("data-item-id")}` : "";
        return now !== w || !!document.querySelector('[data-testid="practice-done"], [data-testid="practice-summary"]');
      },
      was,
    );

  // ---------------------------------------------------------------- the overview
  await step("overview: counts, picker, the choice remembered", async () => {
    await page.goto(BASE + "/practice");
    await page.evaluate(() => localStorage.removeItem("margin.practice.scope"));
    await page.goto(BASE + "/practice");
    await page.waitForSelector('[data-testid="picker"] [data-row="all"]');
    await page.waitForSelector('[data-testid="hero-due"]');
    check("overview: everything at first", /Every deck and book/.test(await text('[data-testid="practice-scope"]')));
    const c = await page.evaluate(() => window.__marginMock.today().then((v) => v.practice));
    const shown = `${await text('[data-testid="hero-due"]')} waiting, ${await text('[data-testid="hero-new"]')} new`;
    check("overview: counts from both sides", c.due > 0 && c.cards_due > 0 && c.cards_new > 0 && shown === `${c.due + c.cards_due + c.practice + c.prove} waiting, ${c.cards_new} new`, `${shown} / ${JSON.stringify(c)}`);
    check("overview: the player bar", (await count('[data-testid="player"]')) === 1 && /day/.test(await text('[data-testid="streak"]')));
    const all = Number(await text('[data-row="all"] .picker-due'));
    const hero = Number(await text('[data-testid="hero-due"]'));
    check("overview: the picker's All agrees with the counts", all === hero, `${all} vs ${hero}`);
    check("overview: books open onto chapters", (await count('[data-testid="picker-tab-books"]')) === 1);
    await page.locator('[data-row="b:1"] .picker-twist').click();
    await page.waitForSelector('[data-row="c:3"]');
    check("overview: chapters in reading order", (await page.locator('[data-row^="c:"] .picker-name').first().textContent()).startsWith("1."));
    await shot("practice-cards-00-overview");
    await page.locator('[data-row="c:3"]').click();
    await page.waitForFunction(() => /Chapter 3/.test(document.querySelector('[data-testid="practice-scope"]')?.textContent || ""));
    check("picker: one chapter picked", (await count(".picker-row.is-sel")) === 1);
    if (phone) {
      // A long press adds a row (a touch held for half a second).
      await page.locator('[data-row="c:4"]').evaluate(async (el) => {
        const b = el.getBoundingClientRect();
        const touch = new Touch({ identifier: 1, target: el, clientX: b.left + 40, clientY: b.top + b.height / 2 });
        el.dispatchEvent(new TouchEvent("touchstart", { touches: [touch], targetTouches: [touch], changedTouches: [touch], bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 650));
        el.dispatchEvent(new TouchEvent("touchend", { touches: [], targetTouches: [], changedTouches: [touch], bubbles: true, cancelable: true }));
      });
    } else {
      await page.locator('[data-row="c:4"]').click({ modifiers: ["Control"] });
    }
    await page.waitForFunction(() => document.querySelectorAll(".picker-row.is-sel").length === 2);
    check("picker: two chapters picked", /Chapter 3.*Chapter 4/.test(await text('[data-testid="practice-scope"]')), await text('[data-testid="practice-scope"]'));
    await page.locator('[data-testid="picker-tab-decks"]').click();
    await page.waitForSelector('[data-row="d:3"]');
    await page.locator('[data-row="d:3"]').click();
    await page.waitForFunction(() => /Physics/.test(document.querySelector('[data-testid="practice-scope"]')?.textContent || ""));
    await page.reload();
    await page.waitForSelector('[data-testid="hero-due"]');
    check("picker: the choice is remembered on this device", /Physics/.test(await text('[data-testid="practice-scope"]')) && (await count('.picker-row.is-sel[data-row="d:3"]')) === 1, await text('[data-testid="practice-scope"]'));
    await shot("practice-cards-01-picked");
    await page.locator('[data-row="all"]').click();
    await page.waitForFunction(() => /Every deck and book/.test(document.querySelector('[data-testid="practice-scope"]')?.textContent || ""));
  });

  // ---------------------------------------------------------------- a whole session
  const seen = new Set();
  const done = new Set(); // card ids answered
  let answered = 0;
  let flagged = false;
  let edited = false;
  let suspended = false;
  let reported = false;
  let overruled = false;

  const rateWith = async (key) => {
    if (phone) await page.locator(`[data-testid="rate-${key}"]`).click();
    else await page.keyboard.press(String(key));
  };

  const selfRated = async (type, first, again) => {
    check(`${type}: nothing of the answer before Show answer`, (await count('[data-testid="card-back"]')) === 0 && (await count('[data-testid="card-result"]')) === 0);
    if (type === "custom") {
      // A note type's card: its front on the face, in the note type's style; the back replaces it.
      const front = await text('[data-testid="card-question"]');
      const styled = await page.evaluate(() => {
        const event = document.querySelector('[data-testid="note-face"][data-side="front"] .event');
        return event ? getComputedStyle(event).fontWeight : "";
      });
      check("note type: its front on the face, styled by the note type", (await count('[data-testid="note-face"][data-side="front"]')) === 1 && /When\?/.test(front) && styled === "600", `${front} / ${styled}`);
      check("note type: nothing of the back before Show answer", (await count('[data-testid="note-face"][data-side="back"]')) === 0 && !/billion years ago|What happened/.test(front), front);
    }
    if (first) await shot(`practice-cards-${type}`);
    if (phone) await page.locator('[data-testid="card-reveal"]').click();
    else await page.keyboard.press("Space");
    await page.waitForSelector('[data-testid="card-result"]');
    check(`${type}: four ratings, each with when it comes back`, (await count(".rate-row .rate")) === 4 && (await page.locator(".rate-when").first().textContent()).trim() !== "");
    check(`${type}: Got it suggested`, (await count(".rate.is-suggested.rate-3")) === 1);
    if (type === "image_labels") check("image labels: the label named once shown", (await count(".mask.mine.shown")) >= 1 && (await text('[data-testid="card-back"]')).length > 0);
    if (type === "fill_in") check("fill-in: the blank filled in", (await count('[data-testid="card-question"] .cloze')) >= 1);
    if (type === "custom") {
      const back = await text('[data-testid="card-question"]');
      check("note type: the back in the front's place once shown", (await count('[data-testid="note-face"]')) === 1 && (await count('[data-testid="note-face"][data-side="back"]')) === 1 && /billion years ago/.test(back) && /heavy elements/.test(back), back);
    }
    if (first) await shot(`practice-cards-${type}-answer`);
    await rateWith(again ? 4 : 3);
  };

  const confident = async () => {
    await page.locator(`${card} .conf-btn`).nth(2).click();
    await page.locator('[data-testid="card-check"]').click();
    await page.waitForSelector('[data-testid="card-result"]');
  };

  const autoGraded = async (type, first, again) => {
    check(`${type}: no answer on the page before the attempt`, (await count('[data-testid="card-result"]')) === 0 && (await count(".choice.is-right")) === 0);
    if (type === "choice") await page.locator(`${card} .choice`).first().click();
    else if (type === "truefalse") await page.locator(`${card} .choice:has-text("True")`).click();
    else if (type === "calculation") await fillAnswer(page, `${card} .input-answer`, "1/3");
    else if (type === "short_answer") await page.fill(`${card} textarea`, "The process that produced the evidence changes how likely it is under each hypothesis.");
    check(`${type}: Check waits for a confidence`, await page.locator('[data-testid="card-check"]').isDisabled());
    if (first) await shot(`practice-cards-${type}`);
    await confident();
    const rated = await text('[data-testid="card-rated"]');
    check(`${type}: the rating the answer earned, with when it comes back`, /Rated (Missed|Shaky|Got it|Easy)/.test(rated) && /back in/.test(rated), rated);
    if (type === "choice") check("choice: right and wrong marked", (await count(".choice.is-right")) === 1);
    if (type === "calculation") check("calculation: right at 95% is Easy", /Rated Easy/.test(rated), rated);
    if (type === "short_answer" && !overruled) {
      await page.locator('[data-testid="verdict-incorrect"]').click();
      await page.waitForFunction(() => /Rated Missed/.test(document.querySelector('[data-testid="card-rated"]')?.textContent || ""));
      check("short answer: overruled, the rating follows", true);
      overruled = true;
    }
    if (first) await shot(`practice-cards-${type}-answer`);
    // Keep the rating given (Space), or on a phone tap the suggested one. A card back again (still
    // being learned) is rated Easy instead, so that it graduates and the session ends.
    if (again) await rateWith(4);
    else if (phone) await page.locator(".rate.is-suggested").click();
    else await page.keyboard.press("Space");
  };

  const concept = async () => {
    const item = page.locator(".item-answer").first();
    if (await item.locator(".choice").count()) await item.locator(".choice").first().click();
    else if (await item.locator("textarea").count()) await item.locator("textarea").fill("Because the host never opens the door with the car.");
    else await fillAnswer(page, ".item-answer .input-answer", "0.5");
    await item.locator(".conf-btn").nth(1).click();
    await item.locator('button:has-text("Check")').click();
    await page.waitForSelector('[data-testid="answer-result"], [data-testid="free-grade"]');
    if (!seen.has("concept")) await shot("practice-cards-concept");
    seen.add("concept");
    // A written answer the grader could not reach is scored by the learner first.
    if (await item.locator('button:has-text("Save my score")').count()) {
      await item.locator(".percent-num").fill("80");
      await item.locator('button:has-text("Save my score")').click();
      await page.waitForSelector('.item-answer button:has-text("Next question"):not([disabled])');
    }
    await page.locator('button:has-text("Next question")').click();
  };

  await step("session: every card type and a concept problem", async () => {
    await page.locator('[data-testid="practice-start"]').click();
    await page.waitForURL(/\/practice\?all=1$/);
    for (let i = 0; i < 40; i++) {
      await page.waitForSelector(`${card}, .item-answer, [data-testid="practice-done"]`);
      if (await count('[data-testid="practice-done"]')) break;
      const before = answered;
      if (await count(card)) {
        const type = await page.getAttribute(card, "data-card-type");
        const id = await page.getAttribute(card, "data-card-id");
        const first = !seen.has(type);
        if (type === "self_check" && !flagged) {
          await page.locator('[data-testid="card-flag"]').click();
          await page.locator('[data-testid="flag-pick"] button').nth(3).click();
          await page.waitForSelector('[data-testid="card-flag"] .flag-dot');
          check("flag: set from the question", true);
          flagged = true;
        }
        if (type === "both_ways" && !edited) {
          await page.locator('[data-testid="card-edit"]').click();
          await page.waitForSelector('[data-testid="card-editor"] [data-field="back"]');
          await shot("practice-cards-edit");
          await page.locator('[data-testid="card-editor"] [data-field="back"]').fill("$F = k q_1 q_2 / r^2$, along the line between them");
          await page.locator('[data-testid="editor-save"]').click();
          await page.waitForSelector('[data-testid="card-editor"]', { state: "detached" });
          await page.waitForSelector(card);
          edited = true;
          continue;
        }
        // The first card of a type already met (image-labels are kept for Suspend) is reported.
        if (!reported && seen.has(type) && type !== "image_labels") {
          await page.locator('[data-testid="card-report"]').click();
          await page.waitForSelector('[data-testid="card-report-dialog"]');
          await page.locator('[data-testid="card-report-reason"]').selectOption("typo");
          await page.locator('[data-testid="card-report-note"]').fill("The answer leaves out a step.");
          await shot("practice-cards-report");
          await page.locator('[data-testid="card-report-send"]').click();
          await moved(`c${id}`);
          const after = await page.evaluate((cid) => window.__marginMock.card(cid), Number(id)).catch(() => null);
          check("report: the card leaves the session", true);
          if (after) check("report: recorded and the card suspended", after.reports?.length === 1 && after.suspended === true, JSON.stringify(after.reports));
          reported = true;
          continue;
        }
        if (type === "image_labels" && seen.has("image_labels") && !suspended) {
          await page.locator('[data-testid="card-suspend"]').click();
          await moved(`c${id}`);
          check("suspend: the card leaves the session", true);
          suspended = true;
          continue;
        }
        if (["self_check", "both_ways", "fill_in", "image_labels", "custom"].includes(type)) await selfRated(type, first, done.has(id));
        else await autoGraded(type, first, done.has(id));
        seen.add(type);
        done.add(id);
        answered++;
        await moved(`c${id}`);
      } else {
        const was = await current();
        await concept();
        answered++;
        await moved(was);
      }
      if (answered === before) break;
    }
    const types = ["self_check", "both_ways", "fill_in", "image_labels", "choice", "truefalse", "calculation", "short_answer", "custom", "concept"];
    check("session: every card type and a concept problem met", types.every((x) => seen.has(x)), [...seen].join(","));
    check("session: a card flagged, edited, reported and suspended", flagged && edited && reported && suspended, JSON.stringify({ flagged, edited, reported, suspended, seen: [...seen] }));
    await page.waitForSelector('[data-testid="practice-done"]');
    check("summary: everything answered, counted", Number(await text('[data-testid="summary-answered"]')) === answered, `${await text('[data-testid="summary-answered"]')} vs ${answered}`);
    check("summary: XP gained", /^\+[1-9]/.test(await text('[data-testid="summary-xp"]')), await text('[data-testid="summary-xp"]'));
    await shot("practice-cards-summary");
  });

  // ---------------------------------------------------------------- a quick session
  await step("quick: five minutes on the clock, then the summary", async () => {
    // The page's clock is the test's from here, so five minutes pass at once.
    await page.clock.install();
    await page.goto(BASE + "/practice"); // the mock starts afresh
    await page.waitForSelector('[data-testid="practice-quick"]');
    check("quick: one quick button", /^5 minutes$/.test((await text('[data-testid="practice-quick"]')).trim()), await text('[data-testid="practice-quick"]'));
    check("quick: its key told", /5 for 5 minutes/.test(await text(".keys-hint")), await text(".keys-hint"));
    await page.keyboard.press("5");
    await page.waitForSelector('[data-testid="session-quick"]');
    check("quick: the time left shown", /^[45]:\d\d left$/.test((await text('[data-testid="session-quick"]')).trim()), await text('[data-testid="session-quick"]'));
    const answerOne = async () => {
      await page.waitForSelector(`${card}, .item-answer`);
      if (await count(card)) {
        const type = await page.getAttribute(card, "data-card-type");
        const id = await page.getAttribute(card, "data-card-id");
        if (["self_check", "both_ways", "fill_in", "image_labels", "custom"].includes(type)) {
          await page.locator('[data-testid="card-reveal"]').click();
          await page.waitForSelector('[data-testid="card-result"]');
          await page.locator('[data-testid="rate-3"]').click();
        } else {
          if (type === "choice") await page.locator(`${card} .choice`).first().click();
          else if (type === "truefalse") await page.locator(`${card} .choice`).first().click();
          else if (type === "calculation") await fillAnswer(page, `${card} .input-answer`, "1/3");
          else await page.fill(`${card} textarea`, "Because of how the evidence came about.");
          await confident();
          await page.locator(".rate.is-suggested").click();
        }
        await moved(`c${id}`);
      } else {
        const was = await current();
        await concept();
        await moved(was);
      }
    };
    await answerOne();
    check("quick: still going before the time is up", !(await count('[data-testid="practice-summary"]')));
    await page.clock.fastForward("05:01");
    await page.waitForFunction(() => /Time is up/.test(document.querySelector('[data-testid="session-quick"]')?.textContent ?? ""));
    await answerOne(); // the question on screen is finished
    await page.waitForSelector('[data-testid="practice-summary"]');
    check("quick: done when the time is up", /Quick session done/.test(await text('[data-testid="practice-summary"]')) && (await text('[data-testid="summary-answered"]')) === "2");
    await shot("practice-cards-quick");
    await page.locator('[data-testid="practice-summary"] a:has-text("Back to Practice")').click();
    await page.waitForSelector('[data-testid="practice-hero"]');
  });

  await t.finish("practice-cards");
})();
