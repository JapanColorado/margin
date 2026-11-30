// The self-experiment proper against the MOCK build (see run.cjs): no experiment yet (the
// protocol, the pair builder, a refused unit), the draft (edit text with preview, edit pairs),
// registration behind its confirmation, the registered report while the units build and before
// any test is taken, and the two later states the mock can start in:
//   localStorage["crucible.mock.experiment"] = "partial" | "complete"
// Screenshots into e2e/shots/. Exits non-zero on a failed check, a layout problem (see
// lib.cjs) or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open } = require("./lib.cjs");

(async () => {
  const t = await open();
  const { page, BASE, check, text, count, shot, step } = t;
  const clickText = (label) => page.locator(`button:has-text("${label}")`).first().click();
  const pick = (pair, side, title) => page.selectOption(`[data-pair="${pair}"] select >> nth=${side}`, { label: title });
  const options = (pair, side) => page.locator(`[data-pair="${pair}"] select >> nth=${side} >> option`).allTextContents();

  // ---------------------------------------------------------------- none yet
  await step("no experiment: protocol and pair builder", async () => {
    await page.goto(BASE + "/experiment");
    await page.waitForSelector('[data-testid="proper-link"]');
    check("pilot report links to the experiment proper, per book", (await count("[data-proper-book]")) === 2 && /pilot/i.test(await text("h1")));
    await page.click('[data-proper-book="1"]');
    await page.waitForSelector('[data-testid="experiment-none"]');
    check("nav: Progress (holding the experiments) stays lit, and there is a way back to the pilot", /\bactive\b/.test((await page.getAttribute('.nav a[href="/progress"]', "class")) || "") && (await count('a:has-text("Pilot report")')) === 1);
    const proto = await text('[data-testid="protocol"]');
    check("protocol in plain steps", (await count('[data-testid="protocol"] li')) === 6 && /assigned by chance/.test(proto) && /1, 7 and 28 days/.test(proto), proto.slice(0, 100));
    check("says nothing happens before registration", /Nothing is assigned or prepared until you register/.test(await text('[data-testid="experiment-none"]')));
    const first = await options(1, 0);
    check("only untouched chapters are offered", first.length === 8 && !first.some((o) => /Monty Hall|Logic and Arguments|Gambler|Conditional Probability$/.test(o)) && first.some((o) => /Bayes' Theorem/.test(o)), first.join(" | "));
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

  await step("a unit that is no longer untouched is refused (422)", async () => {
    // Someone starts building chapter 8 after this page was loaded.
    await page.evaluate(() => window.__crucibleMock.build(1, { kind: "chapter", chapter_ids: [8] }));
    await page.click('[data-testid="experiment-create"]');
    await page.waitForSelector('[data-testid="experiment-error"]');
    check("the server's reason is shown", /"Bayes' Theorem" has already been built or studied; an experimental unit must be untouched/.test(await text('[data-testid="experiment-error"]')), await text('[data-testid="experiment-error"]'));
    await pick(1, 0, "12. Utility");
    await page.click('[data-testid="experiment-create"]');
    await page.waitForSelector('[data-testid="experiment-draft"]');
  });

  // ---------------------------------------------------------------- draft
  await step("draft: pairs, text with preview, edit pairs", async () => {
    check("draft says nothing is assigned yet", /Nothing has been assigned or prepared/.test(await text('[data-testid="experiment-draft"]')) && (await count('[data-testid="draft-pairs"] li')) === 2 && /not assigned yet/.test(await text('[data-testid="draft-pairs"]')));
    const draft = await page.inputValue('[data-testid="prereg-edit"]');
    check("a pre-registration is drafted from the pairs", /^# Pre-registration: Autumn run/.test(draft) && /"Utility" and "Multiple Conditions"/.test(draft) && /Decision rule/.test(draft), draft.slice(0, 80));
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
    check("names the hash and time, the unseen tests at +1, +7, +28, and the model calls", /hash and the time are recorded/.test(c) && /unseen tests for 1, 7 and 28 days/.test(c) && /uses model calls/.test(c) && /all 4 chapters/.test(c));
    await shot("experiment-4-register-confirm", false);
    await clickText("Keep editing");
    check("backing out changes nothing", (await count('[data-testid="experiment-draft"]')) === 1 && (await count('[data-testid="register-confirm"]')) === 0);
    await page.click('[data-testid="experiment-register"]');
    await page.click('[data-testid="register-go"]');
    await page.waitForSelector('[data-testid="experiment-registered"]');
  });

  await step("registered: frozen text, builds, units with their condition, nothing taken yet", async () => {
    check("status and name", (await page.getAttribute('[data-testid="experiment-registered"]', "data-status")) === "registered" && /Autumn run/.test(await text('[data-testid="experiment-registered"] h2 >> nth=0')));
    const frozen = await text('[data-testid="prereg-frozen"]');
    check("frozen text with its hash, time and seed", /[0-9a-f]{64}/.test(frozen) && /Seed of the assignment\W*\d+/.test(frozen) && /Frozen/.test(frozen), frozen.slice(0, 160));
    check("the frozen text can be read, and is no longer editable", (await count('[data-testid="prereg-edit"]')) === 0 && (await count('[data-testid="prereg-text"] .prereg-view')) === 1);
    await page.waitForSelector('[data-testid="experiment-builds"] .job');
    check("a build job per unit", (await count('[data-testid="experiment-builds"] .job')) === 4);
    units = await page.evaluate(() => Array.from(document.querySelectorAll("[data-unit]")).map((u) => ({ id: u.getAttribute("data-unit"), condition: u.getAttribute("data-condition"), pair: u.closest("[data-pair]").getAttribute("data-pair") })));
    const perPair = (p) => units.filter((u) => u.pair === p).map((u) => u.condition).sort().join("+");
    check("each pair has one Crucible and one baseline unit", units.length === 4 && perPair("1") === "baseline+crucible" && perPair("2") === "baseline+crucible", JSON.stringify(units));
    check("kill rule: waiting, with the rule itself stated", (await page.getAttribute('[data-testid="kill-rule"]', "data-kill")) === "pending" && /No pair has both \+28-day tests yet/.test(await text('[data-testid="kill-rule"]')) && /at least 1\.3×, read 8 weeks after registration/.test(await text('[data-testid="kill-rule"]')));
    const by = await text('[data-testid="by-delay"]');
    check("summary by delay: empty, and says why", (by.match(/no pair has both tests yet/g) || []).length === 3 && /\+28 days · primary/.test(by), by);
    check("per-pair speed-ups: none yet", (await text('[data-testid="pair-speedups"] >> nth=0')).replace(/\s/g, "") === "+1d–+7d–+28d–");
    check("no exclusions, said plainly", /^Exclusions\s*\??\s*None\./.test(await text('[data-testid="exclusions"]')));
    await shot("experiment-5-registered-building");
    await page.waitForFunction(() => document.querySelectorAll(".test-chip").length === 12, null, { timeout: 30000 });
    check("each unit gets three sealed tests, locked until its study is complete", (await count('.test-chip[data-test-status="locked"]')) === 12 && /after study is complete/.test(await text(".test-chip >> nth=0")));
    check("each unit says what to do next", (await count(".unit-next")) === 4);
    await shot("experiment-6-registered-built");
  });

  await step("a unit marked complete starts the clock on its tests", async () => {
    const baseline = units.find((u) => u.condition === "baseline");
    await page.click(`[data-unit="${baseline.id}"] a:has-text("Open the chapter")`);
    await page.waitForSelector('[data-testid="baseline-timer"]');
    check("the baseline unit's chapter page has the timer", /Study this chapter from the textbook/.test(await text("main")));
    await clickText("Mark study complete");
    await page.waitForSelector("text=study completed");
    await page.goBack();
    await page.waitForSelector(`[data-unit="${baseline.id}"] .test-chip`);
    const chips = await text(`[data-unit="${baseline.id}"] .unit-tests`);
    check("its tests now have opening dates", (chips.match(/opens/g) || []).length === 3, chips);
    check("and it no longer asks to be studied", (await count(`[data-unit="${baseline.id}"] .unit-next`)) === 0);
  });

  // ---------------------------------------------------------------- later states
  const fixture = async (mode) => {
    await page.evaluate((m) => localStorage.setItem("crucible.mock.experiment", m), mode);
    await page.goto(BASE + "/books/1/experiment");
    await page.waitForSelector('[data-testid="experiment-registered"]');
  };

  await step("partial results: one pair done, one half-way, one not started", async () => {
    await fixture("partial");
    const kill = await text('[data-testid="kill-rule"]');
    check("kill rule: too early, with the figure so far", (await page.getAttribute('[data-testid="kill-rule"]', "data-kill")) === "too_early" && /speed-up so far: \d\.\d\dx over 1 pair/.test(kill) && /it has been 5\.2/.test(kill), kill);
    const by = await text('[data-testid="by-delay"]');
    check("one pair is too few for an interval, and that is said", (by.match(/1 pair: too few for an interval/g) || []).length === 3 && /×/.test(await text('[data-delay="28"]')), by);
    check("pair 1 has all three speed-ups, pair 2 and 3 none", /\+1d\d.*×\+7d\d.*×\+28d\d.*×/.test((await text('[data-pair="1"] [data-testid="pair-speedups"]')).replace(/\s/g, "")) && (await text('[data-pair="2"] [data-testid="pair-speedups"]')).replace(/\s/g, "") === "+1d–+7d–+28d–");
    check("a taken test shows its score and date", /\+1d\s*83% 5\/6/.test(await text('[data-unit="8"] .test-chip >> nth=0')), await text('[data-unit="8"] .test-chip >> nth=0'));
    check("study time, completion and efficiency per unit", /1h 30m of study/.test(await text('[data-unit="8"] .unit-facts')) && /score per hour \+1d 0\.556/.test(await text('[data-unit="8"] .unit-facts')), await text('[data-unit="8"] .unit-facts'));
    check("a test that has opened links to the test", (await count('[data-unit="10"] .test-chip[data-test-status="available"] a:has-text("Take it")')) === 1 && /opens/.test(await text('[data-unit="10"] .test-chip >> nth=2')));
    check("a unit still being studied: not complete, tests wait", /not marked complete/.test(await text('[data-unit="11"] .unit-facts')) && (await count('[data-unit="11"] .test-chip[data-test-status="locked"]')) === 3 && (await count('[data-unit="11"] .unit-next')) === 1);
    check("a unit not started", /not studied yet/.test(await text('[data-unit="3"] .unit-facts')));
    await shot("experiment-7-partial");
    await page.click('[data-unit="10"] a:has-text("Take it")');
    await page.waitForSelector("text=Ready when you are");
    check("the link opens that sealed test", /\/tests\/\d+$/.test(page.url()) && /Probability and Induction — (\+7d|7 days after study)/.test(await text("h1")), await text("h1"));
  });

  await step("complete results: interval, kill rule read, an exclusion", async () => {
    await fixture("complete");
    check("finished", (await page.getAttribute('[data-testid="experiment-registered"]', "data-status")) === "finished" && /18 of 18 unseen tests taken/.test(await text('[data-testid="experiment-registered"]')));
    const kill = await text('[data-testid="kill-rule"]');
    check("kill rule read: met, in the server's words", (await page.getAttribute('[data-testid="kill-rule"]', "data-kill")) === "met" && /is at or above 1\.3x: continue/.test(kill), kill);
    const by = await text('[data-testid="by-delay"]');
    check("geometric mean with its interval and the number of pairs", /95% interval \d(\.\d+)?× to \d(\.\d+)?× · 3 pairs/.test(by) && /2 pairs/.test(by), by);
    check("an excluded test is listed, never dropped silently", /"Utility" \+7d: only 4 verified sealed item\(s\)/.test(await text('[data-testid="exclusions"]')), await text('[data-testid="exclusions"]'));
    check("the excluded pair has no +7d speed-up", /\+7d–/.test((await text('[data-pair="3"] [data-testid="pair-speedups"]')).replace(/\s/g, "")));
    check("no unit asks for anything more", (await count(".unit-next")) === 0 && (await count('.test-chip[data-test-status="taken"]')) === 18);
    await shot("experiment-8-complete");
    await page.evaluate(() => localStorage.removeItem("crucible.mock.experiment"));
  });

  await step("a book with nothing built: plenty of units", async () => {
    await page.goto(BASE + "/books/2/experiment");
    await page.waitForSelector('[data-testid="experiment-none"]');
    check("every chapter of an unbuilt book can be a unit", (await options(1, 0)).length === 21);
  });

  await t.finish("self-experiment");
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
