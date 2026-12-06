// The self-experiment against the MOCK build (see run.cjs), on any book: no experiment yet (the
// protocol, the pair builder, the chapters that cannot join and why, a refused chapter), the
// draft (edit text with preview, edit pairs), registration behind its confirmation, the running
// experiment while its chapters are prepared, a reading-only chapter, withdrawal behind its
// confirmation, the withdrawn record, and the states the mock can start in:
//   localStorage["margin.mock.experiment"] = "draft" | "registered" | "partial" | "complete" | "withdrawn"
// Then the ways in: Stats (with its book picker), a Read-only book, a book's page (with Withdraw).
// Right-click menus (a long press on a phone): the preparing job's (Stop, no button), a chapter's
// (Open, Read, a test that can be taken), a withdrawn one's, an experiment's in Stats' list, and
// the book page's (Withdraw, now only there).
// Screenshots into e2e/shots/. Exits non-zero on a failed check, a layout problem (see
// lib.cjs) or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open } = require("./lib.cjs");

(async () => {
  const t = await open();
  const { page, BASE, check, text, count, shot, step } = t;
  const { menuLabels, menu } = t;
  const clickText = (label) => page.locator(`button:has-text("${label}")`).first().click();
  const pick = (pair, side, title) => page.selectOption(`[data-pair="${pair}"] select >> nth=${side}`, { label: title });
  const options = (pair, side) => page.locator(`[data-pair="${pair}"] select >> nth=${side} >> option`).allTextContents();
  const free = (bookId) => page.evaluate(async (b) => (await window.__marginMock.bookExperiments(b)).chapters.filter((c) => c.problem === null).length, bookId);
  const fixture = async (mode, url = "/books/1/experiment") => {
    await page.evaluate((m) => (m ? localStorage.setItem("margin.mock.experiment", m) : localStorage.removeItem("margin.mock.experiment")), mode);
    await page.goto(BASE + url);
  };

  // ---------------------------------------------------------------- none yet
  await step("no experiment: protocol, pair builder, who cannot join", async () => {
    await page.goto(BASE + "/books/1/experiment");
    await page.waitForSelector('[data-testid="experiment-none"]');
    check("nav: Stats (holding the experiments) stays lit", /\bactive\b/.test((await page.getAttribute('.nav a[href="/stats"]', "class")) || ""));
    const proto = await text('[data-testid="protocol"]');
    check("protocol in plain steps", (await count('[data-testid="protocol"] li')) === 6 && /assigned by chance/.test(proto) && /1, 7 and 28 days/.test(proto) && /reading-only chapters with the questions and practice turned off/.test(proto), proto.slice(0, 100));
    check("both arms are read in the Reader; no textbook arm", /Both in the Reader/.test(proto) && !/textbook/i.test(await text("main")));
    check("says nothing happens before registration", /Nothing is assigned or prepared until you register/.test(await text('[data-testid="experiment-none"]')));
    const first = await options(1, 0);
    const n = await free(1);
    check("only chapters that can join are offered", first.length === n + 1 && !first.some((o) => /Monty Hall|Logic and Arguments|Conditional Probability$/.test(o)) && first.some((o) => /Bayes' Theorem/.test(o)), `${first.length - 1} offered, ${n} free`);
    await page.click('[data-testid="experiment-unavailable"] summary');
    const why = await text('[data-testid="experiment-unavailable"]');
    check("the others are listed with the reason", /cannot join/.test(why) && /"The Monty Hall Problem" already has its unseen tests/.test(why), why.slice(0, 160));
    check("cannot create with an unfinished pair", await page.locator('[data-testid="experiment-create"]').isDisabled());
    await pick(1, 0, "8. Bayes' Theorem");
    check("a chosen chapter is not offered again", !(await options(1, 1)).some((o) => /Bayes' Theorem/.test(o)));
    await pick(1, 1, "9. Multiple Conditions");
    await clickText("Add a pair");
    await pick(2, 0, "10. Probability and Induction");
    await pick(2, 1, "11. Expected Value");
    await page.fill('input[aria-label="Name of the experiment"]', "Autumn run");
    await shot("experiment-1-none");
  });

  await step("a chapter studied since the page was loaded is refused (422)", async () => {
    await page.evaluate(() => window.__marginMock.studyComplete(8));
    await page.click('[data-testid="experiment-create"]');
    await page.waitForSelector('[data-testid="experiment-error"]');
    check("the server's reason is shown", /"Bayes' Theorem" has already been opened or studied/.test(await text('[data-testid="experiment-error"]')), await text('[data-testid="experiment-error"]'));
    await pick(1, 0, "12. Utility");
    await page.click('[data-testid="experiment-create"]');
    await page.waitForSelector('[data-testid="experiment-draft"]');
  });

  // ---------------------------------------------------------------- draft
  await step("draft: pairs, text with preview, edit pairs", async () => {
    check("draft says nothing is assigned yet", /Nothing has been assigned or prepared/.test(await text('[data-testid="experiment-draft"]')) && (await count('[data-testid="draft-pairs"] li')) === 2 && (await count('[data-testid="draft-pairs"] .badge')) === 0);
    const draft = await page.inputValue('[data-testid="prereg-edit"]');
    check("a pre-registration is drafted from the pairs", /^# Pre-registration: Autumn run/.test(draft) && /"Utility" and "Multiple Conditions"/.test(draft) && /Decision rule/.test(draft), draft.slice(0, 80));
    check("it compares stops and practice with reading only, both in the Reader", /reading only/.test(draft) && /Both arms\*\* are read in Margin's Reader/.test(draft) && !/textbook/i.test(draft));
    await page.fill('[data-testid="prereg-edit"]', draft + "\n## My own note\nI expect the gap to be largest at **28 days**.\n");
    check("cannot register with unsaved changes", (await page.locator('[data-testid="experiment-register"]').isDisabled()) && /Unsaved changes/.test(await text('[data-testid="experiment-draft"]')));
    await page.locator('[role="tab"]:has-text("Preview")').click();
    await page.waitForSelector('[data-testid="prereg-preview"]');
    check("preview renders the Markdown", (await count('[data-testid="prereg-preview"] h1')) === 1 && /My own note/.test(await text('[data-testid="prereg-preview"] h2 >> nth=-1')) && (await text('[data-testid="prereg-preview"] strong >> nth=-1')) === "28 days");
    await shot("experiment-2-draft-preview");
    await page.click('[data-testid="prereg-save"]');
    await page.waitForSelector("text=Saved.");
    check("saved: registering is possible now", !(await page.locator('[data-testid="experiment-register"]').isDisabled()));
    await clickText("Edit pairs");
    await pick(2, 1, "3. Truth Tables");
    check("cannot register while the pairs are being edited", await page.locator('[data-testid="experiment-register"]').isDisabled());
    await clickText("Save pairs");
    await page.waitForFunction(() => /Truth Tables/.test(document.querySelector('[data-testid="draft-pairs"]')?.textContent || ""));
    check("pairs edited", /Probability and Induction and 3\. Truth Tables/.test(await text('[data-testid="draft-pairs"]')), await text('[data-testid="draft-pairs"]'));
    await page.locator('[role="tab"]:has-text("Write")').click();
    await shot("experiment-3-draft");
    await clickText("Delete this draft");
    await page.waitForSelector('.modal:has-text("Delete this draft?")');
    await clickText("Keep the draft");
    check("the draft survives a cancelled delete", (await count('[data-testid="experiment-draft"]')) === 1);
  });

  // ---------------------------------------------------------------- register
  let units = [];
  await step("register: the confirmation says exactly what happens", async () => {
    await page.click('[data-testid="experiment-register"]');
    await page.waitForSelector('[data-testid="register-confirm"]');
    const c = await text('[data-testid="register-confirm"]');
    const order = [c.indexOf("The text is frozen"), c.indexOf("Then each pair is randomised"), c.indexOf("Then every chapter is prepared")];
    check("irreversible, and the three steps in their order", /cannot be undone/.test(c) && order[0] > 0 && order[0] < order[1] && order[1] < order[2], c.slice(0, 120));
    check("names the hash and time, the same preparing for both arms, the tests at +1, +7, +28, the model calls", /hash and the time are recorded/.test(c) && /the same way for both/.test(c) && /unseen tests for 1, 7 and 28 days/.test(c) && /uses model calls/.test(c) && /all 4 chapters/.test(c) && /can be withdrawn/.test(c));
    await shot("experiment-4-register-confirm", false);
    await clickText("Keep editing");
    check("backing out changes nothing", (await count('[data-testid="experiment-draft"]')) === 1 && (await count('[data-testid="register-confirm"]')) === 0);
    await page.click('[data-testid="experiment-register"]');
    await page.click('[data-testid="register-go"]');
    await page.waitForSelector('[data-testid="experiment-registered"]');
  });

  await step("registered: frozen text, one job preparing every chapter, the arms, nothing taken yet", async () => {
    check("status and name", (await page.getAttribute('[data-testid="experiment-registered"]', "data-status")) === "registered" && /Autumn run/.test(await text('[data-testid="experiment-registered"] h2 >> nth=0')));
    const frozen = await text('[data-testid="prereg-frozen"]');
    check("frozen text with its hash, time and seed", /[0-9a-f]{64}/.test(frozen) && /Seed of the assignment\W*\d+/.test(frozen) && /Frozen/.test(frozen), frozen.slice(0, 160));
    check("the frozen text can be read, and is no longer editable", (await count('[data-testid="prereg-edit"]')) === 0 && (await count('[data-testid="prereg-text"] .prereg-view')) === 1);
    await page.waitForSelector('[data-testid="experiment-builds"] .job');
    check("one job prepares every chapter", (await count('[data-testid="experiment-builds"] .job')) === 1 && /Preparing the experiment's chapters/.test(await text('[data-testid="experiment-builds"]')));
    check("a running job has no buttons", (await count('[data-testid="experiment-builds"] .job button')) === 0);
    const jobMenu = await menuLabels('[data-testid="experiment-builds"] .job');
    check("its menu has Stop", jobMenu[0] === "Stop", jobMenu.join("|"));
    units = await page.evaluate(() => Array.from(document.querySelectorAll("[data-unit]")).map((u) => ({ id: u.getAttribute("data-unit"), condition: u.getAttribute("data-condition"), pair: u.closest("[data-pair]").getAttribute("data-pair") })));
    const perPair = (p) => units.filter((u) => u.pair === p).map((u) => u.condition).sort().join("+");
    check("each pair has one chapter with Margin and one reading only", units.length === 4 && perPair("1") === "baseline+margin" && perPair("2") === "baseline+margin", JSON.stringify(units));
    const all = await text('[data-testid="experiment-registered"]');
    check("the arms are named plainly", /reading only/.test(all) && /with Margin/.test(all));
    check("kill rule: waiting, with the rule itself stated", (await page.getAttribute('[data-testid="kill-rule"]', "data-kill")) === "pending" && /No pair has both \+28-day tests yet/.test(await text('[data-testid="kill-rule"]')) && /at least 1\.3×, read 8 weeks after registration/.test(await text('[data-testid="kill-rule"]')));
    const by = await text('[data-testid="by-delay"]');
    check("summary by delay: empty, and says why", (by.match(/no pair has both tests/g) || []).length === 3 && /\+28 days · primary/.test(by), by);
    check("per-pair speed-ups: none yet", (await text('[data-testid="pair-speedups"] >> nth=0')).replace(/\s/g, "") === "+1d–+7d–+28d–");
    check("no exclusions, said plainly", /^Exclusions\s*\??\s*None\./.test(await text('[data-testid="exclusions"]')));
    check("it can be withdrawn", (await count('[data-testid="experiment-withdraw-open"]')) === 1);
    await shot("experiment-5-registered-preparing");
    await page.waitForFunction(() => document.querySelectorAll(".test-chip").length === 12, null, { timeout: 30000 });
    check("every chapter gets three unseen tests, locked until it is marked complete", (await count('.test-chip[data-test-status="locked"]')) === 12 && /after you mark it complete/.test(await text(".unit-tests >> nth=0")));
    const baseline = units.find((u) => u.condition === "baseline");
    check("each chapter says what to do next, for its arm", (await count(".unit-next")) === 4 && /its questions and practice are off/.test(await text(`[data-unit="${baseline.id}"] .unit-next`)));
    const unitMenu = await menuLabels(`[data-unit="${baseline.id}"]`);
    check("a chapter's menu: Open and Read, no test yet", unitMenu.join("|") === "Open|Read", unitMenu.join("|"));
    await shot("experiment-6-registered-prepared");
  });

  await step("a reading-only chapter: read in the Reader, questions off; marked complete starts its tests", async () => {
    const baseline = units.find((u) => u.condition === "baseline");
    await page.click(`[data-unit="${baseline.id}"] a.unit-title`);
    await page.waitForSelector('[data-testid="chapter-reading-only"]');
    check("its chapter page says what reading only means", /questions and practice are off/.test(await text('[data-testid="chapter-reading-only"]')) && (await count('[data-testid="chapter-read"] a.btn-primary')) === 1 && (await count('[data-testid="concept-list"]')) === 0);
    await shot("experiment-7-reading-only-chapter");
    await clickText("Mark reading complete");
    await page.waitForSelector("text=reading completed");
    await page.goBack();
    await page.waitForSelector(`[data-unit="${baseline.id}"] .test-chip`);
    const chips = await text(`[data-unit="${baseline.id}"] .unit-tests`);
    check("its tests now have opening dates", (chips.match(/opens/g) || []).length === 3, chips);
    check("and it no longer asks to be read", (await count(`[data-unit="${baseline.id}"] .unit-next`)) === 0);
  });

  // ---------------------------------------------------------------- withdraw
  let exp = null;
  await step("withdraw: the confirmation says exactly what happens", async () => {
    await page.click('[data-testid="experiment-withdraw-open"]');
    await page.waitForSelector('[data-testid="withdraw-confirm"]');
    const c = await text('[data-testid="withdraw-confirm"]');
    check(
      "irreversible; the record kept; untaken tests deleted but one per chapter; reading-only chapters made ordinary",
      /cannot be undone/.test(c) &&
        /kept as the record/.test(c) &&
        /hash and seed/.test(c) &&
        /count toward nothing/.test(c) &&
        /Unseen tests not taken yet are deleted \(12 now\), except one for each chapter/.test(c) &&
        /The 2 reading-only chapters become ordinary chapters/.test(c) &&
        /practice on them is written just ahead of your reading/.test(c) &&
        /Nothing you have read, answered or practised is lost/.test(c),
      c.slice(0, 200),
    );
    await shot("experiment-8-withdraw-confirm", false);
    await clickText("Keep it running");
    check("backing out changes nothing", (await count('[data-testid="experiment-registered"]')) === 1 && (await count('[data-testid="withdraw-confirm"]')) === 0);
    exp = await page.evaluate(async () => (await window.__marginMock.bookExperiments(1)).current);
    await page.click('[data-testid="experiment-withdraw-open"]');
    await page.click('[data-testid="withdraw-go"]');
    await page.waitForSelector('[data-testid="experiment-none"]');
    check("the book can have a new one, and lists the withdrawn one", (await count('[data-testid="experiments-past"] li')) === 1 && /Autumn run/.test(await text('[data-testid="experiments-past"]')));
    const after = await page.evaluate(
      async (ids) => {
        const m = window.__marginMock;
        const tests = await m.sealedTests();
        const out = [];
        for (const id of ids) {
          const ch = await m.chapter(Number(id));
          out.push({ id, condition: ch.condition, tests: tests.filter((x) => x.chapter_id === Number(id) && x.kind === "chapter").map((x) => `${x.label}:${x.experiment_id}`) });
        }
        return out;
      },
      units.map((u) => u.id),
    );
    check("its chapters are ordinary: no arm, and one ordinary unseen test (+7d)", after.every((a) => a.condition === null && a.tests.length === 1 && a.tests[0] === "+7d:null"), JSON.stringify(after));
  });

  await step("the withdrawn record", async () => {
    await page.click('[data-testid="experiments-past"] a');
    await page.waitForSelector('[data-testid="experiment-withdrawn"]');
    check("its own page, under Stats", page.url().endsWith(`/experiments/${exp.id}`) && /\bactive\b/.test((await page.getAttribute('.nav a[href="/stats"]', "class")) || ""));
    const kill = await text('[data-testid="kill-rule"]');
    check("says it was withdrawn and is kept as the record", (await page.getAttribute('[data-testid="kill-rule"]', "data-kill")) === "withdrawn" && /Withdrawn on \d{4}-\d\d-\d\d/.test(kill) && /kept as the record/.test(kill), kill);
    check("nothing more is asked of it", (await count('[data-testid="experiment-withdraw"]')) === 0 && (await count(".unit-next")) === 0 && (await count(".test-chip")) === 0);
    check("the frozen text is still there", /[0-9a-f]{64}/.test(await text('[data-testid="prereg-frozen"]')));
  });

  // ---------------------------------------------------------------- the states the mock starts in
  await step("a draft to start from", async () => {
    await fixture("draft");
    await page.waitForSelector('[data-testid="experiment-draft"]');
    check("two pairs, nothing assigned", (await count('[data-testid="draft-pairs"] li')) === 2);
  });

  await step("partial results: one pair done, one half-way, one not started", async () => {
    await fixture("partial");
    await page.waitForSelector('[data-testid="experiment-registered"]');
    const kill = await text('[data-testid="kill-rule"]');
    check("kill rule: too early, with the figure so far", (await page.getAttribute('[data-testid="kill-rule"]', "data-kill")) === "too_early" && /speed-up so far: \d\.\d\dx over 1 pair/.test(kill) && /it has been 5\.2/.test(kill), kill);
    const by = await text('[data-testid="by-delay"]');
    check("one pair is too few for an interval, and that is said", (by.match(/1 pair: too few for an interval/g) || []).length === 3 && /×/.test(await text('[data-delay="28"]')), by);
    check("pair 1 has all three speed-ups, pair 2 and 3 none", /\+1d\d.*×\+7d\d.*×\+28d\d.*×/.test((await text('[data-pair="1"] [data-testid="pair-speedups"]')).replace(/\s/g, "")) && (await text('[data-pair="2"] [data-testid="pair-speedups"]')).replace(/\s/g, "") === "+1d–+7d–+28d–");
    check("a taken test shows its score and date", /\+1d\s*83% 5\/6/.test(await text('[data-unit="8"] .test-chip >> nth=0')), await text('[data-unit="8"] .test-chip >> nth=0'));
    check("study time, completion and efficiency per chapter", /1h 30m of study/.test(await text('[data-unit="8"] .unit-facts')) && /score per hour \+1d 0\.556/.test(await text('[data-unit="8"] .unit-facts')), await text('[data-unit="8"] .unit-facts'));
    check("a test that has opened links to the test", (await count('[data-unit="10"] .test-chip[data-test-status="available"] a:has-text("Take it")')) === 1 && /opens/.test(await text('[data-unit="10"] .test-chip >> nth=2')));
    check("a chapter still being read: not complete, tests wait", /not marked complete/.test(await text('[data-unit="11"] .unit-facts')) && (await count('[data-unit="11"] .test-chip[data-test-status="locked"]')) === 3 && (await count('[data-unit="11"] .unit-next')) === 1);
    check("a chapter not started", /not studied yet/.test(await text('[data-unit="3"] .unit-facts')));
    await shot("experiment-9-partial");
    const unitMenu = await menuLabels('[data-unit="10"]');
    check("its menu offers the test that has opened", unitMenu.length === 3 && /^Take the \+\d+-day test$/.test(unitMenu[2]), unitMenu.join("|"));
    await menu('[data-unit="10"]', /^Take the \+\d+-day test$/);
    await page.waitForSelector("text=Ready when you are");
    check("the menu opens that unseen test", /\/tests\/\d+$/.test(page.url()) && /Probability and Induction — (\+7d|7 days after study)/.test(await text("h1")), await text("h1"));
  });

  await step("complete results: interval, kill rule read, an exclusion", async () => {
    await fixture("complete");
    await page.waitForSelector('[data-testid="experiment-registered"]');
    check("every test taken", /18 of 18 unseen tests taken/.test(await text('[data-testid="experiment-registered"]')));
    const kill = await text('[data-testid="kill-rule"]');
    check("kill rule read: met, in the server's words", (await page.getAttribute('[data-testid="kill-rule"]', "data-kill")) === "met" && /is at or above 1\.3x: continue/.test(kill), kill);
    const by = await text('[data-testid="by-delay"]');
    check("geometric mean with its interval and the number of pairs", /95% interval \d(\.\d+)?× to \d(\.\d+)?× · 3 pairs/.test(by) && /2 pairs/.test(by), by);
    check("an excluded test is listed, never dropped silently", /"Utility" \+7d: only 4 verified sealed item\(s\)/.test(await text('[data-testid="exclusions"]')), await text('[data-testid="exclusions"]'));
    check("the excluded pair has no +7d speed-up", /\+7d–/.test((await text('[data-pair="3"] [data-testid="pair-speedups"]')).replace(/\s/g, "")));
    check("no chapter asks for anything more", (await count(".unit-next")) === 0 && (await count('.test-chip[data-test-status="taken"]')) === 18);
    await shot("experiment-10-complete");
  });

  await step("withdrawn after five weeks: the results by then, kept", async () => {
    await fixture("withdrawn");
    await page.waitForSelector('[data-testid="experiment-none"]');
    await page.click('[data-testid="experiments-past"] a');
    await page.waitForSelector('[data-testid="experiment-withdrawn"]');
    check("withdrawn 5.2 weeks after registration", /5\.2 weeks after registration/.test(await text('[data-testid="kill-rule"]')), await text('[data-testid="kill-rule"]'));
    check("the speed-ups of the tests taken by then stay", /\+1d\d.*×\+7d\d.*×\+28d\d.*×/.test((await text('[data-pair="1"] [data-testid="pair-speedups"]')).replace(/\s/g, "")) && /when withdrawn/.test(await text("main")));
    check("only tests taken by then are shown", (await count(".test-chip")) === 7 && (await count('.test-chip[data-test-status="taken"]')) === 7 && /No unseen test was taken before it was withdrawn/.test(await text('[data-unit="11"]')));
    await shot("experiment-11-withdrawn");
  });

  // ---------------------------------------------------------------- the ways in
  await step("Stats: every experiment, and a book picker", async () => {
    await fixture("withdrawn", "/stats");
    await page.waitForSelector('[data-testid="stats-experiment"] [data-testid="experiment-list"] li');
    check("the withdrawn one is listed", /withdrawn/.test(await text('[data-testid="experiment-list"]')) && (await count('[data-testid="experiment-list"] li')) === 1);
    const listed = await menuLabels('[data-testid="experiment-list"] li');
    check("its menu: Open, the book's experiments, the book", listed.join("|") === "Open|The book's experiments|Open the book", listed.join("|"));
    await page.selectOption('[data-testid="experiment-book"]', { label: "Rivers and the Land" });
    await page.locator('[data-testid="stats-experiment"]').scrollIntoViewIfNeeded();
    await shot("experiment-12-stats");
    await page.click('[data-testid="experiment-book-open"]');
    await page.waitForSelector('[data-testid="experiment-none"]');
    const n = await free(3);
    check("a Read-only book can have one, and says what that means", /\/books\/3\/experiment$/.test(page.url()) && /chapters with Margin are studied/.test(await text('[data-testid="experiment-read-only"]')) && n >= 2 && (await options(1, 0)).length === n + 1, `${n} free`);
    await shot("experiment-13-read-only-book");
  });

  await step("a book with nothing prepared: every chapter can join", async () => {
    await fixture(null, "/books/2/experiment");
    await page.waitForSelector('[data-testid="experiment-none"]');
    const n = await free(2);
    check("every chapter of an unprepared book can join", n >= 20 && (await options(1, 0)).length === n + 1, `${n}`);
  });

  await step("a book's page: where its experiment stands, Withdraw, the withdrawn record", async () => {
    await fixture(null, "/books/3");
    await page.waitForSelector('[data-testid="book-experiment"] [data-testid="book-experiment-controls"]');
    check("a Read-only book's page offers one", /None running/.test(await text('[data-testid="book-experiment-state"]')) && (await count('[data-testid="book-experiment"] a[href="/books/3/experiment"]')) === 1);
    await fixture("registered", "/books/1");
    await page.waitForSelector('[data-testid="book-experiment-controls"][data-status="registered"]');
    check("a running one: in a line, with Open it, and no Withdraw button", /running since .*3 pairs · 0 of 18 unseen tests taken/.test(await text('[data-testid="book-experiment-state"]')) && /Open it/.test(await text('[data-testid="book-experiment"]')) && (await count('[data-testid="book-experiment"] button')) === 0, await text('[data-testid="book-experiment-state"]'));
    await page.locator('[data-testid="book-experiment"]').scrollIntoViewIfNeeded();
    await shot("experiment-14-book-page");
    const labels = await menuLabels('[data-testid="book-experiment-current"]');
    check("its menu: Open it, Withdraw…", labels.join("|") === "Open it|Withdraw…", labels.join("|"));
    await menu('[data-testid="book-experiment-current"]', "Withdraw…");
    await page.waitForSelector('[data-testid="withdraw-confirm"]');
    check("the same confirmation as on the experiment's page", /cannot be undone/.test(await text('[data-testid="withdraw-confirm"]')) && /The 3 reading-only chapters become ordinary chapters/.test(await text('[data-testid="withdraw-confirm"]')));
    await page.click('[data-testid="withdraw-go"]');
    await page.waitForSelector('[data-testid="book-experiment-controls"][data-status="none"]');
    check("withdrawn: none running, and the record listed", (await count('[data-testid="book-experiments-past"] li')) === 1 && /withdrawn/.test(await text('[data-testid="book-experiments-past"]')));
    check("its chapters are ordinary on the page: no reading-only badge", (await count('[data-testid="book-chapters"] .badge:has-text("reading only")')) === 0);
    const none = await menuLabels('[data-testid="book-experiment-current"]');
    check("none running: the menu sets one up", none.join("|") === "Set one up", none.join("|"));
    await menu('[data-testid="book-experiments-past"] li', "Open");
    await page.waitForSelector('[data-testid="experiment-withdrawn"]');
    check("a withdrawn one's menu opens its record", /\/experiments\/\d+$/.test(page.url()));
    await page.goBack();
    await page.waitForSelector('[data-testid="book-experiments-past"] li');
    await page.click('[data-testid="book-experiments-past"] a');
    await page.waitForSelector('[data-testid="experiment-withdrawn"]');
    await page.evaluate(() => localStorage.removeItem("margin.mock.experiment"));
  });

  await t.finish("self-experiment");
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
