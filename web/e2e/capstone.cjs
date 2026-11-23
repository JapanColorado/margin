// The chapter capstone against the MOCK build (see run.cjs): a model-writing capstone (the
// starter fails the checks, a fix passes them, the code survives a reload), writing a new
// capstone through its job, a memo whose examiner is unreachable the first time (503) and
// then grades it, and a derivation with a history. Screenshots into e2e/shots/. Exits non-zero
// on a failed check, a layout problem (see lib.cjs) or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open } = require("./lib.cjs");

const FIXED = `function model(params) {
  function buyersPrice(tax) {
    let lo = 0, hi = 500;
    for (let i = 0; i < 80; i++) {
      const p = (lo + hi) / 2;
      const demanded = 100 - params.b * p;
      const supplied = 10 + 2 * (p - tax);
      if (demanded > supplied) lo = p; else hi = p;
    }
    return (lo + hi) / 2;
  }
  const p = buyersPrice(params.t);
  return params.t * (100 - params.b * p);
}`;

const MEMO =
  "The claim is not right. The 90% is the chance that spam gets flagged, given that it is spam, not the chance that a flagged message is spam. " +
  "Of 1000 messages 20 are spam and 18 are flagged, while 49 of the 980 ordinary ones are flagged too, so only 18 of 67 flagged messages are spam: about 27%. " +
  "Deleting flagged mail unread would only be reasonable with a much lower false-positive rate.";

(async () => {
  const t = await open();
  const { page, BASE, check, text, count, shot, step } = t;
  const card = '[data-testid="capstone-card"]';
  const code = '[data-testid="capstone-code"]';
  const result = '[data-testid="capstone-result"]';
  const runChecks = async () => {
    await page.click('[data-testid="capstone-run"]');
    await page.waitForFunction(() => document.querySelector('[data-testid="capstone-run"]')?.textContent?.trim() === "Run against the checks" && !document.querySelector('[data-testid="capstone-run"]').disabled, null, { timeout: 30000 });
  };

  // ---------------------------------------------------------------- sim: fail, fix, pass
  await step("sim capstone: brief, sliders, starter code", async () => {
    await page.goto(BASE + "/chapters/1");
    await page.waitForSelector(`${card}[data-capstone-kind="sim"]`);
    check("title and brief", /From the price to the revenue/.test(await text(card)) && /how many dollars of tax does the government collect/.test(await text(".capstone-brief")));
    check("brief is rendered Markdown with maths", (await count(".capstone-brief strong")) >= 1 && (await count(".capstone-brief .katex")) >= 1);
    const params = await text('[data-testid="capstone-params"]');
    check("the sliders are listed with their ranges", /params\.b/.test(params) && /Demand slope b/.test(params) && /0\.5 to 4/.test(params) && /params\.t/.test(params), params);
    check("editor starts from the starter code", /buyersPrice\(params\.t\) - buyersPrice\(0\)/.test(await page.inputValue(code)));
    check("no history yet", (await count('[data-testid="capstone-history"]')) === 0);
    await shot("capstone-1-sim");
  });

  await step("sim capstone: the starter fails", async () => {
    await runChecks();
    await page.waitForSelector(`${result}[data-passed="false"]`);
    const r = await text(result);
    check("score and count of passing checks", /1 of 5 checks pass/.test(r) && /score 20%/.test(r), r.slice(0, 80));
    check("a row per setting: setting, expected, got, verdict", (await count(".checks-table tbody tr")) === 5 && /b = 1, t = 3/.test(await text(".checks-table tbody tr >> nth=0")) && /204/.test(await text(".checks-table tbody tr >> nth=0")) && /differs/.test(await text(".checks-table tbody tr >> nth=0")), await text(".checks-table tbody tr >> nth=0"));
    check("the one setting where the starter is right is marked so", (await count(".checks-table tr.is-ok")) === 1 && /matches/.test(await text(".checks-table tr.is-ok")));
    check("hint shown when it fails", /price is only half of it/.test(await text('[data-testid="capstone-hint"]')));
    await page.waitForSelector('[data-testid="capstone-history"] li');
    check("history: one attempt, not passed", (await count('[data-testid="capstone-history"] li')) === 1 && /not passed/.test(await text('[data-testid="capstone-history"]')));
    await shot("capstone-2-sim-failed");
  });

  await step("sim capstone: editor keys, bad code", async () => {
    await page.fill(code, "x");
    await page.focus(code);
    await page.keyboard.press("End");
    await page.keyboard.press("Tab");
    check("Tab inserts two spaces and keeps the focus", (await page.inputValue(code)) === "x  " && (await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))) === "capstone-code", JSON.stringify(await page.inputValue(code)));
    await page.keyboard.press("Escape");
    await page.keyboard.press("Tab");
    check("Esc then Tab leaves the editor", (await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))) !== "capstone-code");
    await runChecks();
    await page.waitForSelector('[data-testid="capstone-error"]');
    check("code without a model is refused (422)", /must define `function model\(params\)`/.test(await text('[data-testid="capstone-error"]')), await text('[data-testid="capstone-error"]'));
    await page.fill(code, "function model(params) { throw new Error('boom'); }");
    await runChecks();
    await page.waitForFunction(() => /0 of 5 checks pass/.test(document.querySelector('[data-testid="capstone-result"]')?.textContent || ""));
    check("a model that fails says so in each row", /did not return a finite number/.test(await text(".checks-table tbody tr >> nth=0")), await text(".checks-table tbody tr >> nth=0"));
  });

  await step("sim capstone: the fix passes; the code survives a reload", async () => {
    await page.fill(code, FIXED);
    await runChecks();
    await page.waitForSelector(`${result}[data-passed="true"]`);
    check("every check passes", /Every check passes/.test(await text(result)) && (await count(".checks-table tr.is-ok")) === 5 && (await count('[data-testid="capstone-hint"]')) === 0);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="capstone-history"] li').length === 3);
    check("history and best score", (await count('[data-testid="capstone-history"] li')) === 3 && /best 100%/.test(await text(`${card} .card-head`)), await text(`${card} .card-head`));
    await shot("capstone-3-sim-passed");
    await page.reload();
    await page.waitForSelector(code);
    check("reload keeps the learner's code", (await page.inputValue(code)) === FIXED);
    await page.locator('button:has-text("Reset to the starter")').click();
    check("reset brings the starter back", /buyersPrice\(params\.t\) - buyersPrice\(0\)/.test(await page.inputValue(code)));
    await page.reload();
    await page.waitForSelector(code);
    check("and the reset survives a reload too", /buyersPrice\(params\.t\) - buyersPrice\(0\)/.test(await page.inputValue(code)));
  });

  // ---------------------------------------------------------------- none yet: write one; a memo
  await step("no capstone: write one, watch the job", async () => {
    await page.goto(BASE + "/chapters/6");
    await page.waitForSelector(`${card}[data-capstone-kind="none"]`);
    check("says there is none and what writing one costs", /No capstone has been written/.test(await text(card)) && /uses your Claude access/.test(await text(card)));
    await shot("capstone-4-none");
    await page.click('[data-testid="capstone-write"]');
    await page.waitForSelector(`${card} .job`);
    check("job labelled, with progress", /Capstone/.test(await text(`${card} .job`)));
    await page.waitForSelector(`${card} .job[data-job-status="running"]`, { timeout: 8000 });
    await shot("capstone-5-writing");
    await page.waitForSelector(`${card}[data-capstone-kind="memo"]`, { timeout: 20000 });
    check("the memo capstone appears when the job is done", /A memo about the spam filter/.test(await text(card)) && (await count(`${card} .job`)) === 0);
  });

  await step("memo: examiner unavailable (503), then graded", async () => {
    const area = '[data-testid="capstone-text"]';
    check("word count starts at nothing, cannot hand in an empty text", /^0 words$/.test(await text('[data-testid="capstone-words"]')) && (await page.locator('[data-testid="capstone-submit"]').isDisabled()));
    await page.fill(area, MEMO);
    check("word count follows the text", new RegExp(`^${MEMO.split(/\s+/).length} words$`).test(await text('[data-testid="capstone-words"]')), await text('[data-testid="capstone-words"]'));
    await page.click('[data-testid="capstone-submit"]');
    await page.waitForSelector('[data-testid="capstone-error"]');
    check("503: says the examiner is unavailable and nothing was submitted", /examiner is unavailable, so your text was not submitted/.test(await text('[data-testid="capstone-error"]')), await text('[data-testid="capstone-error"]'));
    check("503: the text is kept, nothing in the history", (await page.inputValue(area)) === MEMO && (await count('[data-testid="capstone-history"]')) === 0 && (await count(result)) === 0);
    await shot("capstone-6-memo-503");
    await page.click('[data-testid="capstone-submit"]');
    await page.waitForSelector(result, { timeout: 15000 });
    const r = await text(result);
    check("graded: score and rubric marks", /Score 100%/.test(r) && /passes/.test(r) && (await count(`${result} .rubric .is-met`)) === 3, r.slice(0, 80));
    check("graded: feedback, model answer, citation", /Feedback/.test(r) && /Model answer/.test(r) && /about 27%/.test(r) && (await count(`${result} .cite`)) === 1);
    await page.waitForSelector('[data-testid="capstone-history"] li');
    check("the error is gone, the attempt is in the history", (await count('[data-testid="capstone-error"]')) === 0 && (await count('[data-testid="capstone-history"] li')) === 1 && /passed/.test(await text('[data-testid="capstone-history"]')));
    await shot("capstone-7-memo-graded");
    // a weaker text: wrong claim and missing points
    await page.fill(area, "The colleague is right, the filter is very accurate and flags most spam.");
    await page.click('[data-testid="capstone-submit"]');
    await page.waitForFunction(() => /below the 60% pass mark/.test(document.querySelector('[data-testid="capstone-result"]')?.textContent || ""), null, { timeout: 15000 });
    check("a weak memo: missed points and the wrong claim are listed", (await count(`${result} .rubric .is-missed`)) >= 2 && /Wrong in your answer/.test(await text(result)));
  });

  // ---------------------------------------------------------------- derivation, with a history
  await step("derivation: brief and earlier attempts", async () => {
    await page.goto(BASE + "/chapters/7");
    await page.waitForSelector(`${card}[data-capstone-kind="derivation"]`);
    check("derivation capstone with display maths", /Derive the law of total probability/.test(await text(card)) && (await count(".capstone-brief .katex-display")) === 1);
    check("earlier attempt listed with its score", (await count('[data-testid="capstone-history"] li')) === 1 && /33%/.test(await text('[data-testid="capstone-history"]')) && /not passed/.test(await text('[data-testid="capstone-history"]')) && /best 33%/.test(await text(`${card} .card-head`)));
    check("graded against three key points", /3 key points/.test(await text(card)));
    await shot("capstone-8-derivation");
  });

  await step("baseline chapter: no capstone card", async () => {
    await page.goto(BASE + "/chapters/2");
    await page.waitForSelector('[data-testid="baseline-timer"]');
    check("a textbook-only chapter is not offered a model-written capstone", (await count(card)) === 0);
  });

  await t.finish("capstone");
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
