// Smoke test of the Stage 2-3 screens other than the daily session, against the MOCK build (see
// run.cjs): navigation, Today for a brand-new book (material has to be prepared), the plan
// editor, Progress (three tabs, with data and empty), the micro and pre-sleep queues, Profile
// with the whole chat-export import, settings, and the knowledge map's memory colouring.
// Screenshots into e2e/shots/. Exits non-zero on a failed check, a layout problem (see
// lib.cjs) or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open } = require("./lib.cjs");

(async () => {
  const t = await open();
  const { page, BASE, VIEW, check, text, count, shot, step } = t;
  const phone = VIEW === "phone";
  const clickText = (label) => page.locator(`button:has-text("${label}")`).first().click();
  const nav = (label) => page.locator(`.nav a:has-text("${label}")`).click();
  // Every canvas on the page has something drawn on it.
  const chartsDrawn = () =>
    page.evaluate(() =>
      Array.from(document.querySelectorAll("main canvas.chart")).map((c) => {
        const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
        let n = 0;
        for (let i = 3; i < d.length; i += 4 * 97) if (d[i] > 0) n++;
        return n;
      }),
    );

  // ---------------------------------------------------------------- navigation
  await step("navigation", async () => {
    await page.goto(BASE + "/");
    await page.waitForSelector("[data-book-id='1']");
    const links = await page.locator(".nav a").allTextContents();
    check("nav: five destinations in the bar", links.join("|") === "Today|Library|Progress|Map|Tests", links.join("|"));
    check("nav: the theme switch, Settings and About end the bar", (await count('.topbar [data-testid="theme-toggle"]')) === 1 && (await count('.topbar a[data-testid="nav-settings"][href="/system"]')) === 1 && (await text('.topbar a.nav-help[href="/help"]')).trim() === "About");
    const before = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    await page.click('[data-testid="theme-toggle"]');
    const after = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    check("nav: the theme switch changes the theme, and back", before !== after, `${before} -> ${after}`);
    await page.click('[data-testid="theme-toggle"]');
    await page.evaluate(() => window.localStorage.removeItem("crucible-theme"));
    await page.reload();
    await page.waitForSelector("[data-book-id='1']");
    check("library: each book links to Today and Progress", (await count("[data-book-id='1'] a:has-text('Today')")) === 1 && (await count("[data-book-id='1'] a:has-text('Progress')")) === 1);
    // A 360px screen: the top bar keeps the name, the theme, Settings and About on one row; the
    // five destinations are one row in the bar at the bottom; nothing scrolls sideways.
    const size = page.viewportSize();
    await page.setViewportSize({ width: 360, height: 740 });
    const bar = await page.evaluate(() => {
      const top = document.querySelector(".topbar");
      const rows = (sel) => new Set(Array.from(top.querySelectorAll(sel)).map((a) => Math.round(a.getBoundingClientRect().top))).size;
      const nav = top.querySelector(".nav").getBoundingClientRect();
      const right = Math.max(...Array.from(top.children).map((c) => c.getBoundingClientRect().right));
      return {
        height: Math.round(top.getBoundingClientRect().height),
        topRows: rows(".nav-icon, .nav-help"),
        tabRows: rows(".nav a"),
        tabsAtBottom: Math.round(nav.bottom) === window.innerHeight,
        right: Math.round(right),
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    check("nav at 360px: a one-row top bar, the five destinations in one row at the bottom, all of it on screen", bar.height <= 56 && bar.topRows === 1 && bar.tabRows === 1 && bar.tabsAtBottom && bar.right <= 360 && bar.overflow <= 1, JSON.stringify(bar));
    await page.screenshot({ path: require("path").join(__dirname, "shots", `nav-360${t.SCHEME === "dark" ? "-dark" : ""}.png`) });
    await page.click('[data-testid="nav-settings"]');
    await page.waitForSelector('[data-testid="settings-card"]');
    const tabs = await page.locator('[data-testid="settings-tabs"] a').allTextContents();
    check("nav at 360px: the cog reaches Settings, which holds the profile and the question check", /\/system$/.test(page.url()) && tabs.join("|") === "General|Profile|Question check", tabs.join("|"));
    await page.goto(BASE + "/map");
    await page.waitForFunction(() => /\/books\/\d+\/graph$/.test(location.pathname) || document.querySelector("[data-pick-book]"), null, { timeout: 8000 });
    check("nav: Map goes to a book's concept map, or asks which book", true);
    await page.goto(BASE + "/help");
    await page.waitForSelector('[data-testid="help-loop"]');
    check("help: the loop in six steps, and every term", (await count('[data-testid="help-loop"] > li')) === 6 && (await count('[data-testid="glossary"] dt')) > 30);
    await shot("help");
    await page.setViewportSize(size);
  });

  await step("/today without a book", async () => {
    await page.goto(BASE + "/today");
    await page.waitForSelector("[data-pick-book]");
    check("today: asks which book when there are two and none was used", (await count("[data-pick-book]")) === 2);
    await shot("today-pick");
    await page.click('[data-pick-book="1"]');
    await page.waitForSelector('[data-testid="today-counts"]');
    await nav("Progress"); // the bare /progress now knows the book
    await page.waitForSelector('[data-testid="memory-tab"]');
    check("progress: goes to the last-used book", /\/books\/1\/progress$/.test(page.url()), page.url());
    check("nav: Progress is lit on a book's progress page", (await page.getAttribute('.nav a:has-text("Progress")', "class")) === "active");
  });

  // ---------------------------------------------------------------- progress, with data
  // The figures behind each answer are folded away; open every fold to check the charts in them.
  const openDetails = async () => {
    await page.evaluate(() => document.querySelectorAll("main details").forEach((d) => (d.open = true)));
    await page.waitForTimeout(400);
  };

  await step("progress: memory", async () => {
    await page.waitForSelector('[data-testid="model-card"]');
    await page.waitForTimeout(400);
    check("memory: the three questions, answered in sentences", /How much have I learned\?/.test(await text('[data-testid="memory-tab"]')) && /What am I about to forget\?/.test(await text('[data-testid="memory-tab"]')) && /Do unseen tests agree\?/.test(await text('[data-testid="memory-tab"]')));
    check("memory: learned and mastered in a sentence", /You have learned \d+ of the \d+ concepts/.test(await text('[data-testid="learned-card"]')), await text('[data-testid="learned-card"] .answer'));
    check("memory: unseen tests in a sentence, with their scores", /unseen test|never practised|None taken yet/.test(await text('[data-testid="unseen-card"] .answer')), await text('[data-testid="unseen-card"] .answer'));
    const shown = await chartsDrawn();
    check("memory: two charts in the default view", shown.filter((n) => n > 20).length === 2, JSON.stringify(shown));
    await shot("progress-memory");
    await openDetails();
    const drawn = await chartsDrawn();
    check("memory: two charts drawn, nothing folded", (await count(".progress details")) === 0 && drawn.length === 2 && drawn.every((n) => n > 20), JSON.stringify(drawn));
    check("memory: recall chance counts", /fresh/.test(await text(".recall-rows")) && /not reviewed yet/.test(await text(".recall-rows")) && (await count('[data-testid="unseen-card"]')) === 1 && (await count('[data-testid="judgement-card"]')) === 0);
    check("memory: Brier and skill explained", /Brier score/.test(await text(".measures")) && /Skill/.test(await text(".measures")));
    await shot("progress-memory-details");
  });

  await step("progress: calibration", async () => {
    await clickText("Self-judgement");
    await page.waitForSelector('[data-testid="calibration-tab"]');
    check("calibration: ?tab=calibration in the address", /\?tab=calibration$/.test(page.url()), page.url());
    await page.waitForTimeout(400);
    await shot("progress-calibration");
    await openDetails();
    const drawn = await chartsDrawn();
    check("calibration: four charts drawn", drawn.length === 4 && drawn.every((n) => n > 20), JSON.stringify(drawn));
    check("calibration: bias in words", /Overconfident by \d+ points/.test(await text('[data-testid="calib-bias"]')), await text('[data-testid="calib-bias"]'));
    check("calibration: levels named with what they stand for", /Certain ~95%/.test(await text('[data-testid="calibration-tab"] table')));
    check("calibration: predictions on simulations kept apart", /Predictions on simulations/.test(await text('[data-testid="predictions-card"]')) && /kept here apart/.test(await text('[data-testid="predictions-card"]')));
    await shot("progress-calibration-details");
  });

  await step("progress: the experiments", async () => {
    await clickText("Experiments");
    await page.waitForSelector('[data-testid="ab-tab"]');
    check("experiments: ?tab=experiments in the address", /\?tab=experiments$/.test(page.url()), page.url());
    await page.waitForSelector('[data-testid="textbook-experiment-state"]');
    check("experiments: both are here, the textbook one with its way in", (await count('[data-testid="textbook-experiment"] a[data-testid="open-experiment"]')) === 1 && (await count('[data-testid="textbook-experiment"] a[href="/experiment"]')) === 1, await text('[data-testid="textbook-experiment-state"]'));
    check("tests: in the bar, and linked from the Memory tab's card", (await count('.nav a[href="/tests"]')) === 1);
    check("ab: the result in one sentence", /points on unseen questions|Too few unseen test results/.test(await text('[data-testid="ab-result"]')), await text('[data-testid="ab-result"]'));
    await page.waitForTimeout(400);
    await shot("progress-ab-plain");
    await openDetails();
    check("ab: two arms", (await count(".arm")) === 2);
    check("ab: difference with its interval", /pts/.test(await text('[data-testid="ab-difference"]')) && /interval/.test(await text('[data-testid="ab-difference"]')), await text('[data-testid="ab-difference"]'));
    check("ab: the server's note", /assigned once, at random/.test(await text('[data-testid="ab-note"]')));
    check("ab: chart drawn", (await chartsDrawn()).every((n) => n > 20));
    await shot("progress-ab");
  });

  // ---------------------------------------------------------------- plan editor
  await step("plan editor", async () => {
    await page.click('.crumbs a:has-text("Odds & Ends")');
    await page.waitForSelector('[data-testid="entries"]');
    await page.click('[data-testid="plan-card"] a:has-text("plan")');
    await page.waitForSelector('[data-testid="plan-result"]');
    check("plan: chapters listed", (await count('[data-testid="chapter-pick"] li')) === 12);
    check("plan: four chapters chosen", (await page.locator('[data-testid="chapter-pick"] input:checked').count()) === 4);
    const before = await text('[data-testid="plan-forecast"]');
    await page.fill('input[type="number"]', "300");
    check("plan: minutes out of range refused", /between 5 and 240/.test(await text(".field-error")) && (await page.locator('button:has-text("Save plan")').isDisabled()));
    await page.fill('input[type="number"]', "10");
    await page.locator(".days-pick button").nth(0).click(); // one day a week
    await page.locator('[data-testid="chapter-pick"] label').nth(8).click(); // add chapter 9
    await shot("plan-editing");
    await clickText("Save plan");
    await page.waitForSelector("text=Plan saved.");
    const after = await text('[data-testid="plan-forecast"]');
    check("plan: forecast changes with the plan", after !== before && /sessions? left/.test(after), `${before} -> ${after}`);
    check("plan: slower pace misses the exam date", /That is after/.test(after), after);
    await shot("plan-saved");
    await page.click("text=The whole book");
    await clickText("Save plan");
    await page.waitForFunction(() => /the whole book/.test(document.querySelector('[data-testid="plan-result"]')?.textContent || ""));
    await page.click('a:has-text("Back to Today")');
    await page.waitForSelector('[data-testid="today-counts"]');
    check("today: reflects the saved plan", /the whole book · 10 min a day, 1 day a week/.test(await text("main")));
  });

  // ---------------------------------------------------------------- micro-retrieval
  await step("micro-retrieval", async () => {
    check("today: micro count", /3 one-tap questions/.test(await text('[data-testid="entries"]')));
    await page.click('a.entry:has-text("Quick questions")');
    await page.waitForSelector(".micro");
    for (let i = 0; i < 3; i++) {
      await page.waitForSelector(".micro .choice:not([disabled])");
      if (i === 0) await shot("micro-question");
      await page.locator(".micro .choice").nth(1).click(); // one tap is the answer
      await page.waitForSelector('[data-testid="answer-result"]');
      if (i === 0) {
        check("micro: one tap answers, with the one-line why", /Right/.test(await text('[data-testid="answer-result"]')) && /independent/.test(await text(".micro-why")));
        check("micro: no confidence asked", (await count(".confidence")) === 0);
        await shot("micro-answered");
      }
      await page.locator(".micro-next").click();
    }
    await page.waitForSelector('[data-testid="queue-done"]');
    check("micro: tally", /2 of 3 questions right/.test(await text('[data-testid="queue-done"]')), await text('[data-testid="queue-done"]'));
    await page.click('a:has-text("Back to Today")');
    await page.waitForSelector('[data-testid="entries"]');
    await page.click('a.entry:has-text("Quick questions")');
    await page.waitForSelector('[data-testid="queue-empty"]');
    check("micro: empty queue says so", /Nothing is waiting/.test(await text('[data-testid="queue-empty"]')));
    await shot("micro-empty");
    await page.click('a:has-text("Back to Today")');
    await page.waitForSelector('[data-testid="entries"]');
  });

  // ---------------------------------------------------------------- pre-sleep five
  await step("pre-sleep five", async () => {
    await page.click('a.entry:has-text("Bedtime five")');
    const answer = async (id, fn) => {
      await page.waitForSelector(`.item-answer[data-item-id="${id}"]`);
      await fn();
    };
    const numeric = (value) => async () => {
      await page.fill(".input-answer", value);
      await page.keyboard.press("Enter");
      await page.keyboard.press("2");
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-testid="answer-result"]');
      await page.locator('.item-answer button:has-text("Next question"), .item-answer button:has-text("Finish")').click();
    };
    await answer(5501, numeric("0.15"));
    await answer(5502, async () => {
      check("pre-sleep: a repeat is marked", /seen before/.test(await text(".item-head")));
      await page.locator(".choice").nth(1).click();
      await page.locator(".conf-btn").nth(1).click();
      await clickText("Check");
      await page.waitForSelector('[data-testid="answer-result"]');
      await clickText("Next question");
    });
    await answer(5503, async () => {
      // The grader is unreachable for this one: the answer comes back pending.
      await page.fill(".item-answer textarea", "Independent trials have no memory, so a streak does not change the next one.");
      await page.locator(".conf-btn").nth(2).click();
      await clickText("Check");
      await page.waitForSelector('[data-testid="free-grade"]');
      check("pending: marked as not graded", /Not graded/.test(await text('[data-testid="answer-result"]')));
      check("pending: model answer and rubric shown", /Model answer/.test(await text('[data-testid="free-grade"]')) && (await count(".rubric .is-open")) === 2);
      check("pending: cannot move on before scoring", await page.locator('.item-answer button:has-text("Next question")').isDisabled());
      await shot("presleep-pending");
      await page.fill(".spot-check .percent-num", "50");
      await clickText("Save my score");
      await page.waitForSelector('[data-testid="spot-check-done"]');
      check("pending: own score is the grade", /50% is the grade/.test(await text('[data-testid="spot-check-done"]')), await text('[data-testid="spot-check-done"]'));
      await clickText("Next question");
    });
    // 5504's concept was placed by the placement quiz and never taught: it can be marked as not
    // known instead of answered, which skips the question.
    await answer(5504, async () => {
      check("mark unknown: offered before the answer", (await count('.item-answer [data-testid="mark-unknown"]')) === 1);
      await page.click('[data-testid="mark-unknown"]');
      await page.waitForSelector('[role="dialog"]');
      const dialog = await text('[role="dialog"]');
      check("mark unknown: says what it does, without naming the concept", /placement quiz/.test(dialog) && /taught as a new concept/.test(dialog) && /You can undo this/.test(dialog) && !/Addition rule/.test(dialog), dialog);
      await shot("mark-unknown");
      await page.click('[data-testid="mark-unknown-confirm"]');
    });
    await answer(5505, async () => {
      // The undo is offered on the spot; taken, the concept stands as before and can be marked again.
      await page.waitForSelector('[data-testid="unknown-undo"]');
      await shot("mark-unknown-undo");
      await page.click('[data-testid="unmark-unknown"]');
      await page.waitForSelector('[data-testid="unknown-undone"]');
      const back = await page.evaluate(() => window.__crucibleMock.node(18));
      check("mark unknown: undone, the concept has its review schedule again", back.node.learner.due_at !== null && back.can_mark_unknown === true && back.marked_unknown === false, JSON.stringify(back.node.learner));
      await page.evaluate(() => window.__crucibleMock.markUnknown(18));
      check("mark unknown: not offered on a concept that was taught", (await count('[data-testid="mark-unknown"]')) === 0);
      await numeric("2/3")();
    });
    await page.waitForSelector('[data-testid="queue-done"]');
    check("pre-sleep: tally leaves out the question that was not answered", /of 3 questions right/.test(await text('[data-testid="queue-done"]')), await text('[data-testid="queue-done"]'));
    const marked = await page.evaluate(() => window.__crucibleMock.node(18));
    check("mark unknown: the concept is back to not seen, with no review due", marked.node.learner.p_mastery === 0.1 && marked.node.learner.due_at === null && marked.can_mark_unknown === false, JSON.stringify(marked.node.learner));
    await shot("presleep-done");
  });

  // ---------------------------------------------------------------- profile and import
  await step("profile: about you", async () => {
    await page.click('[data-testid="nav-settings"]');
    await page.click('[data-testid="settings-tabs"] a:has-text("Profile")');
    await page.waitForSelector('[data-testid="about-card"]');
    await page.fill('[data-list="Interests"] input', "chess");
    await page.keyboard.press("Enter");
    check("profile: interest added", /chess/.test(await text('[data-list="Interests"] .chips')));
    await page.locator('[data-testid="about-card"] button:has-text("Save")').click();
    await page.waitForSelector('[data-testid="about-card"] >> text=Saved.');
    check("profile: priors capped at 60% explained", /capped at 60%/.test(await text('[data-testid="priors-card"]')));
    await shot("profile");
  });

  const upload = (name) => page.setInputFiles('[data-testid="import-file"]', { name, mimeType: "application/zip", buffer: Buffer.from("PK mock export") });

  await step("profile: import, review, add a name, send", async () => {
    await upload("claude-export.zip");
    await page.waitForSelector('[data-testid="import-review"]');
    const local = await text('[data-testid="import-local-note"]');
    check("import: says it stayed local", /Processed on your own machine\. Nothing has been sent to Claude yet\./.test(local) && /upload itself is already deleted/.test(local), local);
    const preview = await text('[data-testid="import-preview"]');
    check("import: preview shows placeholders", /\[name\]/.test(preview) && /\[email\]/.test(preview), preview.slice(0, 80));
    check("import: tallies by category", /names/.test(await text('[data-testid="redaction-tallies"]')) && /email addresses/.test(await text('[data-testid="redaction-tallies"]')));
    check("import: names stripped are listed", /Sam Rivera/.test(await text('[data-testid="names-redacted"]')));
    check("import: warns that uncued names are not caught", /is not caught/.test(await text('[data-testid="names-warning"]')));
    check("import: says the preview is a sample when it is one", /opening of 6 of the 14 selected conversations/.test(await text('[data-testid="import-review"]')));
    check("import: an uncued name is still there", /Priya/.test(preview));
    check("import: the short preview is labelled a sample, not the whole", /This is a sample, not the whole/.test(await text('[data-testid="import-sample-note"]')) && /A sample of what would be sent/.test(await text('[data-testid="import-review"]')));
    await shot("profile-import-review");
    // Everything that would be sent can be read before the send button: all conversations in full, then the other titles.
    await page.click('[data-testid="import-read-all"]');
    await page.waitForSelector('[data-testid="import-full-text"]');
    const fullCount = await text('[data-testid="import-full-count"]');
    check("import: the full view says how much it is", /14 conversations, [\d,]+ characters, and 198 other titles/.test(fullCount) && /exactly and completely/.test(fullCount), fullCount);
    check("import: every conversation in full, then the other titles", (await count('[data-testid="import-full-text"] .excerpt')) === 14 && (await count('[data-testid="import-full-text"] .other-titles li')) === 198);
    check("import: the full text shows what the sample leaves out", /Tomasz/.test(await text('[data-testid="import-full-text"]')) && !/Tomasz/.test(preview));
    const order = await page.evaluate(() => {
      const full = document.querySelector('[data-testid="import-full"]');
      const send = document.querySelector('[data-testid="import-send"]');
      const box = document.querySelector('[data-testid="import-full-text"]');
      return { before: !!(full.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING), scrolls: box.scrollHeight > box.clientHeight + 20 };
    });
    check("import: it comes before the send button, in its own scrolling box", order.before && order.scrolls, JSON.stringify(order));
    await shot("profile-import-full");
    // Add the name: the old preview is now stale and cannot be sent.
    await page.fill('[data-testid="redact-names"] input', "Priya");
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="names-stale"]');
    check("import: must upload again after changing names", /upload the file again/.test(await text('[data-testid="names-stale"]')) && (await page.locator('[data-testid="import-send"]').isDisabled()));
    await shot("profile-import-stale");
    await upload("claude-export.zip");
    await page.waitForFunction(() => !/Priya/.test(document.querySelector('[data-testid="import-preview"]')?.textContent || "Priya"));
    check("import: the new name is stripped after the re-upload", /Priya/.test(await text('[data-testid="names-redacted"]')) && !(await page.locator('[data-testid="import-send"]').isDisabled()));
    const claimsBefore = await count("[data-claim]");
    await page.click('[data-testid="import-send"]');
    await page.waitForSelector('[data-testid="import-extracting"]');
    await page.waitForSelector('[data-testid="import-extracting"] .job');
    check("import: job labelled", /Profile from chat export/.test(await text('[data-testid="import-extracting"] .job')));
    await shot("profile-import-extracting");
    await page.waitForSelector('[data-testid="import-notice"]', { timeout: 20000 });
    check("import: says what was added", /Claude has read the selection: 3 claims and 2 head starts/.test(await text('[data-testid="import-notice"]')), await text('[data-testid="import-notice"]'));
    check("import: claims added with evidence", (await count("[data-claim]")) === claimsBefore + 3 && (await count(".evidence")) >= 5);
    await shot("profile-import-done");
  });

  await step("profile: delete a claim, discard an import", async () => {
    const claims = await count("[data-claim]");
    const priors = await count('[data-testid="priors"] li');
    await page.locator('[data-claim] button:has-text("Delete")').last().click(); // a confusion: its priors go too
    await page.waitForFunction((n) => document.querySelectorAll("[data-claim]").length === n - 1, claims);
    check("claim deleted, with the priors resting on it", (await count('[data-testid="priors"] li')) < priors, `${priors} -> ${await count('[data-testid="priors"] li')}`);
    await page.setInputFiles('[data-testid="import-file"]', { name: "lecture-notes.md", mimeType: "text/markdown", buffer: Buffer.from("# notes") });
    await page.waitForSelector('[data-testid="import-review"]');
    await page.click('[data-testid="import-discard"]');
    await page.waitForSelector('[data-testid="import-card"][data-stage="1"]');
    await page.waitForSelector('[data-testid="import-notice"]');
    check("import: discard sends nothing", /Discarded\. Nothing was sent\./.test(await text('[data-testid="import-notice"]')) && (await page.getAttribute('[data-testid="import-card"]', "data-stage")) === "1");
    await page.setInputFiles('[data-testid="import-file"]', { name: "photo.png", mimeType: "image/png", buffer: Buffer.from("x") });
    await page.waitForSelector('[data-testid="import-card"] .field-error');
    check("import: wrong file type refused", /\.zip or \.json/.test(await text('[data-testid="import-card"] .field-error')));
  });

  // ---------------------------------------------------------------- settings
  await step("settings", async () => {
    await page.click('[data-testid="nav-settings"]');
    await page.waitForSelector('[data-testid="settings-card"]');
    check("settings: read-only values shown", /Unsure ~40% · Fairly sure ~70% · Certain ~95%/.test(await text('[data-testid="settings-readonly"]')) && /90%/.test(await text('[data-testid="settings-readonly"]')));
    await page.locator('button:has-text("Use this browser\'s zone")').click();
    const zone = await page.inputValue('input[aria-label="Time zone"]');
    await clickText("Add a time");
    await page.fill('input[aria-label="Quick-question time 3"]', "08:15");
    await page.fill('input[aria-label="Bedtime"]', "23:00");
    await clickText("Save settings");
    await page.waitForSelector('[data-testid="settings-card"] >> text=Saved.');
    check("settings: times come back sorted", (await page.inputValue('input[aria-label="Quick-question time 1"]')) === "08:15" && zone.length > 2, zone);
    // The mock build registers no service worker (unless asked: see pwa.cjs), so push says why it is off.
    check("settings: push says why it is unavailable here, and what a ping carries", /Not available here\./.test(await text('[data-testid="push-unavailable"]')) && /service worker/.test(await text('[data-testid="push-unavailable"]')) && /only its kind and a count/.test(await text('[data-testid="push-honest"]')) && (await page.locator('[data-testid="push-toggle"]').isDisabled()));
    await shot("settings");
    await page.fill('input[aria-label="Time zone"]', "Mars/Olympus");
    await clickText("Save settings");
    await page.waitForSelector('[data-testid="settings-card"] .field-error');
    check("settings: unknown time zone refused (422)", /unknown time zone/.test(await text('[data-testid="settings-card"] .field-error')));
  });

  // ---------------------------------------------------------------- knowledge map
  await step("map: chapters first, recall colouring, plan goal, a concept", async () => {
    await page.goto(BASE + "/books/1/graph");
    await page.waitForSelector('[data-testid="graph-canvas"] canvas');
    const ready = (view) =>
      page.waitForFunction((v) => {
        const el = document.querySelector('[data-testid="graph-canvas"]');
        return el && el.__cy && Number(el.dataset.laidOut) > 0 && (v ? el.dataset.view === v : true) && el.__cy.nodes().length > 0;
      }, view);
    const cy = (fn) => page.evaluate(fn);
    await ready("book");
    await page.waitForTimeout(300);
    const tiles = await cy(() => document.querySelector('[data-testid="graph-canvas"]').__cy.nodes().length);
    check("map: opens on one tile per chapter, not on every concept", tiles === 12 && (await count('[data-testid="chapter-list"] .chapter-row')) === 12, `${tiles} boxes`);
    check("map: introduces itself on a first visit", (await count('[data-testid="screen-intro"][data-intro="map"]')) === 1);
    const plain = await text('[data-testid="graph-legend"]');
    check("map: legend in plain words", /known \d+/.test(plain) && /shaky \d+/.test(plain) && /not seen yet \d+/.test(plain) && !/fog|cleared|borderline/.test(plain), plain);
    await shot("map-chapters", false);
    const barsBefore = await cy(() => document.querySelector('[data-testid="graph-canvas"]').__cy.nodes().map((n) => n.data("bar")).join());
    await page.click('[data-testid="graph-options"] > summary');
    await page.locator('.graph-options .tabs button:has-text("Recall chance")').click();
    await page.waitForSelector('[data-testid="graph-legend"][data-mode="recall"]');
    await ready("book");
    const barsAfter = await cy(() => document.querySelector('[data-testid="graph-canvas"]').__cy.nodes().map((n) => n.data("bar")).join());
    check("map: the bars change to recall chance", barsAfter !== barsBefore);
    const legend = await text('[data-testid="graph-legend"]');
    check("map: legend for recall chance", /fresh \d+/.test(legend) && /likely forgotten \d+/.test(legend) && /not reviewed yet \d+/.test(legend) && !/storm|cloudy/.test(legend), legend);
    await page.locator("label.check", { hasText: "outside my plan's goal" }).click();
    await ready("book");
    const off = await cy(() => document.querySelector('[data-testid="graph-canvas"]').__cy.nodes(".offpath").length);
    check("map: chapters outside the plan's goal are faint", off > 0 && off < 12, `${off} of 12 faint`);
    await shot("map-recall-options", false);
    await page.click('[data-testid="graph-options"] > summary');
    await page.fill("input[type=search]", "Independence");
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="node-panel"]');
    await ready();
    const view = await cy(() => {
      const c = document.querySelector('[data-testid="graph-canvas"]').__cy;
      return { concepts: c.nodes(".concept").length, fills: new Set(c.nodes(".concept").map((n) => n.data("fill"))).size, selected: c.nodes(":selected").length };
    });
    check("map: a found concept opens inside its own chapter", view.concepts >= 4 && view.concepts <= 6 && view.selected === 1, JSON.stringify(view));
    await shot("map-node", false);
    const panel = await text('[data-testid="learner-panel"]');
    check("map: the folded numbers, in plain words", /Recall chance now/.test(panel) && /Next review/.test(panel) && /Applied in a new setting/.test(panel) && !/Transfer|stability|lapse/i.test(panel), panel.slice(0, 160));
    await page.waitForTimeout(300);
    await shot("map-node-learner", false);
    check("map: a studied concept cannot be marked as not known", (await count('[data-testid="node-panel"] [data-testid="mark-unknown"]')) === 0);
    // A concept only the placement quiz has spoken for: the panel says so and offers the correction.
    const placed = await page.evaluate(() => window.__crucibleMock.node(26));
    await page.fill("input[type=search]", placed.node.name);
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="placed-note"]');
    check("map: a placed concept says where its standing comes from", /placement quiz alone/.test(await text('[data-testid="placed-note"]')));
    await shot("map-node-placed", false);
    await page.click('[data-testid="node-panel"] [data-testid="mark-unknown"]');
    await page.click('[data-testid="mark-unknown-confirm"]');
    await page.waitForSelector('[data-testid="marked-note"]');
    check("map: marked as not known, the offer gives way to an undo", (await count('[data-testid="placed-note"]')) === 0 && (await page.evaluate(() => window.__crucibleMock.node(26))).node.learner.p_mastery === 0.1);
    await shot("map-node-marked", false);
    await page.click('[data-testid="node-panel"] [data-testid="unmark-unknown"]');
    await page.waitForSelector('[data-testid="placed-note"]');
    check("map: the undo puts the placement back", (await page.evaluate(() => window.__crucibleMock.node(26))).node.learner.p_mastery === 0.55);
    await page.click('[data-testid="node-panel"] [data-testid="mark-unknown"]');
    await page.click('[data-testid="mark-unknown-confirm"]');
    await page.waitForSelector('[data-testid="marked-note"]');
  });

  // ---------------------------------------------------------------- a brand-new book
  await step("new book: empty reports", async () => {
    await page.goto(BASE + "/books/2/progress");
    await page.waitForSelector('[data-testid="memory-tab"]');
    check("empty: memory tab explains itself", (await count('[data-testid="retention-empty"]')) === 1 && (await count("main canvas")) === 0);
    await shot("progress-memory-empty");
    await clickText("Self-judgement");
    await page.waitForSelector('[data-testid="calibration-tab"] [data-testid="calibration-empty"]');
    check("empty: calibration tab", /No finished session/.test(await text('[data-testid="calibration-tab"]')) && /No predictions yet/.test(await text('[data-testid="predictions-card"]')));
    await shot("progress-calibration-empty");
    await clickText("Experiments");
    await page.waitForSelector('[data-testid="ab-empty"]');
    check("empty: A/B tab", /No sealed far-transfer result exists yet/.test(await text('[data-testid="ab-note"]')));
    await shot("progress-ab-empty");
  });

  await step("new book: material has to be prepared", async () => {
    await page.click('.crumbs a:has-text("Synthetic")');
    await page.waitForSelector('[data-testid="material-card"]');
    check("today: explains that material must be prepared", /have to be prepared first/.test(await text('[data-testid="material-card"]')) && (await count('button:has-text("Start session")')) === 0);
    await shot("today-waiting");
    await clickText("Prepare now");
    await page.waitForSelector('[data-testid="material-card"] .job');
    check("today: prepare job labelled, with progress", /Preparing material/.test(await text('[data-testid="material-card"] .job')));
    await page.waitForSelector('[data-testid="material-card"] .job[data-job-status="running"]', { timeout: 8000 });
    await shot("today-preparing");
    await page.waitForSelector('button:has-text("Start session")', { timeout: 20000 });
    check("today: startable once the material is ready", /ready to learn/.test(await text('[data-testid="today-counts"]')));
    await clickText("Start session");
    await page.waitForSelector('[data-testid="forecast-block"]');
    await page.fill(".percent-num", "60");
    await clickText("Lock in forecast");
    // A new book's first sitting: the book's text alone, not laid out with questions yet.
    await page.waitForSelector('[data-testid="reader-unit"] [data-testid="reader-plain"]');
    await page.locator('[data-testid="reader-end"] button:has-text("Finished reading")').click();
    await page.waitForSelector('[data-testid="close-block"]');
    await page.locator('[data-testid="close-block"] button:has-text("End session")').click();
    await page.waitForSelector('[data-testid="session-summary"]');
    check("new book: a session with nothing graded ends cleanly", /No graded questions/.test(await text('[data-testid="session-summary"]')));
    await shot("session-nothing-graded");
  });

  // ---------------------------------------------------------------- session edge cases
  const answerNumeric = async (id, value) => {
    await page.waitForSelector(`.item-answer[data-item-id="${id}"]`);
    await page.fill(".input-answer", value);
    await page.keyboard.press("Enter");
    await page.keyboard.press("2");
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="answer-result"]');
    await page.locator('.item-answer button:has-text("Next question"), .item-answer button:has-text("Finish")').click();
  };

  await step("session: a light session, ended early", async () => {
    await page.goto(BASE + "/books/1/today");
    await page.waitForSelector('[data-testid="today-counts"]');
    check("today: no minutes to type, and two ways to start", (await count(".session-card input")) === 0 && (await count('[data-testid="start-light"]')) === 1 && (await count('[data-testid="start-session"]')) === 1);
    await page.click('[data-testid="start-light"]');
    await page.waitForSelector('[data-testid="forecast-block"]');
    check("light session: recall and a mission only", (await count(".strip li")) === 4, `${await count(".strip li")} blocks`);
    await page.fill(".percent-num", "50");
    await clickText("Lock in forecast");
    await answerNumeric(5201, "0.16");
    await page.waitForSelector('.item-answer[data-item-id="5202"]');
    await page.locator('.session-tools button:has-text("End")').click();
    await page.waitForSelector('[data-testid="close-block"]');
    check("ending early: says what is unfinished, without scolding", /2 parts of today's session are not finished\. Ending now is fine/.test(await text('[data-testid="close-block"]')), (await text('[data-testid="close-block"]')).slice(0, 110));
    await shot("session-end-early");
    await clickText("Back to the session");
    await page.waitForSelector('.item-answer[data-item-id="5202"]');
    await page.locator('.session-tools button:has-text("End")').click();
    await page.locator('[data-testid="close-block"] button:has-text("End session")').click();
    await page.waitForSelector('[data-testid="session-summary"]');
    check("ending early: summary of what was done", /1 of 1 graded questions right/.test(await text('[data-testid="session-summary"]')));
  });

  await step("session: the apprentice exchange survives leaving, and a missed error ends it", async () => {
    await page.goto(BASE + "/books/1/today");
    await page.waitForSelector('[data-testid="today-counts"]');
    await clickText("Start session");
    await page.waitForSelector('[data-testid="forecast-block"]');
    await page.fill(".percent-num", "60");
    await clickText("Lock in forecast");
    await answerNumeric(5201, "0.16");
    await page.waitForSelector('.item-answer[data-item-id="5202"]');
    await page.locator(".choice").nth(2).click();
    await page.locator(".conf-btn").nth(1).click();
    await clickText("Check");
    await page.waitForSelector('[data-testid="answer-result"]');
    await clickText("Next question");
    await page.waitForSelector('.item-answer[data-item-id="5203"]');
    await page.fill(".item-answer textarea", "The host knows where the car is, so the other door carries 2/3.");
    await page.locator(".conf-btn").nth(1).click();
    await clickText("Check");
    await page.waitForSelector('[data-testid="free-grade"]');
    await clickText("Finish reviews");
    // The section of the book, passed through quickly: "I have no idea" twice, the problems and the simulation skipped.
    await page.waitForSelector('[data-testid="reader-unit"]');
    for (const kind of ["recall", "predict"]) {
      await page.locator(`[data-testid="reader-stop"][data-kind="${kind}"] [data-testid="reader-no-idea"]`).click();
      await page.waitForSelector(`[data-testid="reader-stop"][data-kind="${kind}"][data-dealt="1"]`);
    }
    await page.locator('[data-testid="reader-ladder-skip"]').click();
    await page.locator('[data-testid="reader-try-skip"]').click();
    await page.locator('[data-testid="reader-end"] button:has-text("Finished reading")').click();
    await page.waitForSelector('[data-testid="apprentice"]');
    await page.click('[data-step="3"]');
    await page.fill(".composer textarea", "The conclusion does not follow from what came before");
    await page.locator(".conf-btn").nth(1).click();
    await clickText("Send argument");
    await page.waitForSelector('[data-verdict="wrong_step"]');
    // leave in the middle of the exchange
    await page.click('.session-tools a:has-text("Leave")');
    await page.waitForSelector("text=Session in progress");
    await clickText("Continue session");
    await page.waitForSelector('[data-testid="apprentice"]');
    check("apprentice: conversation rebuilt after leaving", (await count('[data-verdict="wrong_step"]')) === 1 && (await count(".bubble-me")) === 1 && /2 turns left/.test(await text(".block-head")), await text(".block-head"));
    await shot("session-apprentice-resumed");
    await page.locator(".conf-btn").nth(2).click();
    await clickText("This solution is correct");
    await page.waitForSelector('[data-verdict="missed"]');
    await page.waitForSelector('[data-testid="apprentice-reveal"]');
    const reveal = await text('[data-testid="apprentice-reveal"]');
    check("apprentice: accepting a flawed solution ends it and reveals the errors", /2 planted errors/.test(reveal) && /Your score: 0%/.test(reveal), reveal.slice(0, 100));
    await shot("session-apprentice-missed");
    await clickText("Continue");
    await page.waitForSelector('[data-testid="reader-unit"][data-unit="602"]');
  });

  // ---------------------------------------------------------------- Today's outline follows the options
  await step("today: the outline is the preview for the options chosen", async () => {
    await page.goto(BASE + "/books/1/today");
    await page.waitForSelector('[data-testid="outline"]', { state: "attached" });
    // The outline is folded away under "What this session contains".
    await page.waitForSelector('[data-testid="outline"]');
    // Composed for the plan's 45 minutes; the parts add up to about that (the sitting's own length decides the exact figure).
    check("outline: composed for the plan's minutes at first", (await page.getAttribute('[data-testid="outline"]', "data-preview-minutes")) === "45" && /about 4\d min/.test(await text('[data-testid="outline"] .outline-total')), await text('[data-testid="outline"] .outline-total'));
    await shot("today-outline");
    const first = await text('[data-testid="outline"]');
    await page.click('.frontier-card[data-node="43"]');
    await page.waitForTimeout(900);
    check("outline: still a full session after another concept is picked", /Read the book/.test(await text('[data-testid="outline"]')) && first.length > 0, await text('[data-testid="outline"]'));
  });

  // ---------------------------------------------------------------- cumulative exam
  await step("cumulative exam: from Today's tile to the Tests page, write it, take it", async () => {
    await page.goto(BASE + "/books/1/today");
    await page.waitForSelector('[data-testid="cumulative-tile"]');
    check("today: six tiles under a rule, no heading, no buttons inside them", (await count('[data-testid="entries"] > li')) === 6 && (await count("hr.today-rule")) === 1 && (await count(".also-title")) === 0 && (await count('[data-testid="entries"] .btn')) === 0, `${await count('[data-testid="entries"] > li')} tiles`);
    check("today: preparing is a tile, pressed as a whole", /Prepare now|Preparing now/.test(await text('[data-testid="entries"] button[data-testid="material-card"]')));
    await page.click('[data-testid="entries"] button[data-testid="material-card"]');
    await page.waitForSelector('[data-testid="prepare-confirm"]');
    const ask = await text('[data-testid="prepare-confirm"]');
    check("prepare: the tile asks first, and says what it costs", /ignores the daily budget/.test(ask) && /uses your Claude access/.test(ask) && (await count('[data-testid="prepare-go"]')) === 1, ask.slice(0, 160));
    await shot("today-prepare-confirm");
    await clickText("Not now");
    check("prepare: Not now starts nothing", (await count('[data-testid="prepare-confirm"]')) === 0 && /Prepare now/.test(await text('[data-testid="entries"] button[data-testid="material-card"]')));
    check("today: no offline card on the page, its tile opens it", (await count('[data-testid="offline-card"]')) === 0 && (await count('[data-testid="entries"] button[data-testid="to-offline"]')) === 1);
    check("cumulative: the tile says what it is", /unseen test across everything you have studied/.test(await text('[data-testid="cumulative-tile"]')));
    await shot("cumulative-today");
    await page.click('[data-testid="cumulative-tile"]');
    await page.waitForSelector('[data-testid="cumulative-card"]');
    check("cumulative: the tile leads to the Tests page", /\/tests$/.test(new URL(page.url()).pathname));
    await page.selectOption('select[aria-label="Book for the cumulative exam"]', { label: "Odds & Ends" });
    await page.click('[data-testid="cumulative-write"]');
    await page.waitForSelector('[data-testid="cumulative-exam"] .job');
    check("cumulative: job labelled", /Cumulative exam/.test(await text('[data-testid="cumulative-exam"] .job')));
    await page.waitForSelector('[data-testid="cumulative-ready"]', { timeout: 20000 });
    await page.waitForSelector('tr[data-test-kind="cumulative"]', { timeout: 8000 });
    const row = await text('tr[data-test-kind="cumulative"]');
    check("tests: listed and labelled as cumulative, for the whole book", /cumulative/.test(row) && /whole book/.test(row) && /cumulative exam/.test(row) && /available/.test(row), row);
    await shot("tests-with-cumulative");
    await page.locator('tr[data-test-kind="cumulative"] a:has-text("Take test")').click();
    await page.waitForSelector("text=Ready when you are");
    check("take page: named as the cumulative exam", /Odds & Ends — cumulative exam/.test(await text("h1")) && /new questions across everything studied so far/.test(await text(".page-head")));
    await clickText("Start the test");
    await page.waitForSelector(".test-item");
    check("cumulative: its sealed items are served", (await count(".test-item")) === 6);
    await page.locator(".test-item .input-answer").nth(0).fill("1/15");
    await page.locator(".test-item").nth(0).locator(".conf-btn").nth(1).click();
    await clickText("Submit test");
    await clickText("Submit anyway");
    await page.waitForSelector('[data-testid="test-score"]');
    check("cumulative: scored like any sealed test, no solutions", (await text('[data-testid="test-score"]')) === "17%" && (await count('.block-label:has-text("Solution")')) === 0, await text('[data-testid="test-score"]'));
  });

  await step("cumulative exam: refused with too little studied (409)", async () => {
    await page.goto(BASE + "/tests");
    await page.waitForSelector('[data-testid="cumulative-card"]');
    await page.selectOption('select[aria-label="Book for the cumulative exam"]', { label: "A Large Synthetic Textbook (400 concepts)" });
    await page.click('[data-testid="cumulative-write"]');
    await page.waitForSelector('[data-testid="cumulative-error"]');
    check("cumulative: the server's reason is shown", /needs at least four studied concepts/.test(await text('[data-testid="cumulative-error"]')), await text('[data-testid="cumulative-error"]'));
    await shot("tests-cumulative-refused");
  });

  await step("progress: the record of checks on the grader", async () => {
    await page.goto(BASE + "/books/1/progress?tab=calibration");
    await page.waitForSelector('[data-testid="grading-card"]');
    const g = await text('[data-testid="grading-card"]');
    check("grading: counts, agreement, difference, self-graded, and what it means", /41\s*answers graded by the model/.test(g) && /You checked 12 of them/.test(g) && /83%\s*agreement/.test(g) && /10 of the 12 grades you checked looked right/.test(g) && /4 pts\s*average difference/.test(g) && /2\s*self-graded/.test(g) && /treat its scores with more caution/.test(g), g.slice(0, 300));
    await shot("progress-grading");
  });

  await t.finish("stage 2-3 screens");
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
