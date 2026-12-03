// Smoke test of a deterministic ("model") scenario against the MOCK build (see run.cjs):
// the Reader's "Try it" card at the end of a sitting: predict -> response-curve reveal ->
// explore with slider moves -> back to the reading, then the audit view of the same item. Screenshots into e2e/shots/. Exits non-zero on a failed check
// or any browser console error.
const { chromium } = require("playwright");
const { fillAnswer } = require("./lib.cjs");
const path = require("path");
const BASE = process.env.BASE || "http://127.0.0.1:4173";
const SCHEME = process.env.SCHEME || "light";
const OUT = path.join(__dirname, "shots");
require("fs").mkdirSync(OUT, { recursive: true });

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1, colorScheme: SCHEME });
  const page = await ctx.newPage();
  const errors = [];
  const fails = [];
  page.on("console", (m) => m.type() === "error" && errors.push("console: " + m.text()));
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  const shot = (name) => page.screenshot({ path: path.join(OUT, `${name}${SCHEME === "dark" ? "-dark" : ""}.png`), fullPage: true });
  const check = (name, ok, detail = "") => {
    console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
    if (!ok) fails.push(name);
  };
  const text = async (sel) => ((await page.textContent(sel)) || "").replace(/\s+/g, " ").trim();
  const sweeps = async () => Number(await page.getAttribute(".sim-model", "data-sweeps"));

  // ---- predict
  // Sitting 12.6 ends with the simulation of tax incidence, offered after its passage.
  await page.goto(BASE + "/read/1206");
  await page.waitForSelector(".item-title");
  check("scenario loaded", (await text(".item-title")) === "A tax collected from sellers");
  check("placeholders substituted", !(await text(".item-prompt")).includes("{{"));
  await shot("model-1-predict");
  await fillAnswer(page, ".input-answer", "3");
  await page.keyboard.press("Enter");
  await page.keyboard.press("3");
  await page.keyboard.press("Enter");

  // ---- collide: the curve is revealed left to right; the value is withheld until it finishes
  await page.waitForSelector(".sim-model");
  await page.waitForSelector('.sim-model[data-sim-status="running"]', { timeout: 10000 });
  await page.waitForTimeout(900);
  check("value withheld during the reveal", (await text('[data-testid="sim-estimate"]')) === "…");
  check("no readout before the reveal ends", (await page.locator('[data-testid="curve-stats"]').count()) === 0);
  await shot("model-2-revealing");
  await page.waitForSelector('.sim-model[data-sim-status="done"]', { timeout: 15000 });
  check("ran in the sandboxed worker", (await page.evaluate(() => window.__simSandboxMode)) === "worker");
  check("iframe is sandboxed", (await page.getAttribute("iframe[data-sim-sandbox]", "sandbox")) === "allow-scripts");
  check("true value shown", (await text('[data-testid="sim-estimate"]')) === "2", await text('[data-testid="sim-estimate"]'));
  check("one sweep", (await sweeps()) === 1);
  const simText = await text(".sim-model");
  check("no trial wording", !/trial|standard error|±/i.test(simText), simText.slice(0, 120));
  check("header says MODEL", /^Model/.test(simText));
  check("three readout cells", (await page.locator(".curve-stat").count()) === 3);
  const sentence = await text('[data-testid="curve-sentence"]');
  check("sentence describes a falling curve", /falls from/.test(sentence), sentence);
  check("model agrees with exact", (await page.locator('[data-testid="curve-disagree"]').count()) === 0);
  check("verdict is a miss", /Miss/.test(await text('[data-testid="verdict"]')));
  await shot("model-3-collide-done");

  // ---- explore (no explain step, nothing model-written; the passage was just read, so not repeated)
  await page.keyboard.press("Enter");
  await page.waitForSelector(".callout-misconception");
  check("misconception shown", (await page.locator(".callout-misconception").count()) === 1);
  check("no model-written explanation, no repeated passage", (await page.locator("text=Explanation").count()) === 0 && (await page.locator("textarea").count()) === 0 && (await page.locator('[data-testid="try-scenario"] [data-testid="book-passage"]').count()) === 0);
  await page.waitForSelector('.sim-model[data-sim-status="done"]');
  const s0 = await sweeps();
  check("explore shows the prediction", /your prediction 3/.test(await text(".sim-legend")));

  // Moving the swept parameter travels along the curve: no new sweep, the number follows.
  await page.locator("#param-b").fill("4");
  await page.waitForFunction(() => document.querySelector('[data-testid="sim-estimate"]')?.textContent?.trim() === "1", null, { timeout: 8000 });
  await page.waitForTimeout(700); // past both debounces: a re-sweep would have happened by now
  check("swept slider does not recompute the curve", (await sweeps()) === s0, `sweeps ${s0} -> ${await sweeps()}`);
  check("wording follows the slider", /100\s*[-−]\s*4/.test(await text(".item-prompt")), (await text(".item-prompt")).slice(0, 90));
  check("prediction stays on its curve", /your prediction 3/.test(await text(".sim-legend")));
  await shot("model-4-explore-swept");

  // Moving another parameter changes the curve: one new sweep, and the old prediction is dropped.
  await page.locator("#param-t").fill("6");
  await page.waitForFunction((n) => Number(document.querySelector(".sim-model")?.getAttribute("data-sweeps")) === n + 1, s0, { timeout: 8000 });
  await page.waitForFunction(() => document.querySelector('[data-testid="sim-estimate"]')?.textContent?.trim() === "2", null, { timeout: 8000 });
  check("other slider recomputes once", (await sweeps()) === s0 + 1);
  check("prediction hidden on a different curve", !/your prediction/.test(await text(".sim-legend")));
  check("still no disagreement", (await page.locator('[data-testid="curve-disagree"]').count()) === 0);
  await shot("model-5-explore-other");

  // ---- back to the reading: the sitting can be finished
  await page.click('button:has-text("Back to the reading")');
  await page.waitForSelector('[data-testid="reader-try-done"]');
  check("the reading goes on to its end", (await page.locator('[data-testid="reader-end"]').count()) === 1);

  // ---- edge case: a gap in the curve (no answer at q = 0), every integer swept
  await page.goto(BASE + "/read/1207");
  await page.waitForSelector(".item-title");
  await fillAnswer(page, ".input-answer", "12");
  await page.keyboard.press("Enter");
  await page.keyboard.press("1");
  await page.keyboard.press("Enter");
  await page.waitForSelector('.sim-model[data-sim-status="done"]', { timeout: 15000 });
  check("gap: value at the current setting", (await text('[data-testid="sim-estimate"]')) === "15", await text('[data-testid="sim-estimate"]'));
  check("gap: the missing end reads as no value", (await text(".curve-stat >> nth=0")).endsWith("–"), await text(".curve-stat >> nth=0"));
  check("gap: sentence still describes the curve", /falls from 123 to 6/.test(await text('[data-testid="curve-sentence"]')), await text('[data-testid="curve-sentence"]'));
  check("gap: no model/exact disagreement", (await page.locator('[data-testid="curve-disagree"]').count()) === 0);
  await shot("model-8-gap");

  // ---- edge case: a model with no parameters is a single value, with no curve
  await page.goto(BASE + "/read/1208");
  await page.waitForSelector(".item-title");
  await fillAnswer(page, ".input-answer", "20");
  await page.keyboard.press("Enter");
  await page.keyboard.press("2");
  await page.keyboard.press("Enter");
  await page.waitForSelector('.sim-model[data-sim-status="done"]', { timeout: 15000 });
  check("no params: single value", (await text('[data-testid="sim-estimate"]')) === "20");
  check("no params: no chart", (await page.locator(".sim-model canvas").count()) === 0 && (await page.locator(".curve-single").count()) === 1);
  check("no params: verdict is a hit", /Hit/.test(await text('[data-testid="verdict"]')));
  await shot("model-9-single");

  // ---- audit: the model item is last in the sample
  await page.goto(BASE + "/audit");
  await page.waitForSelector("[data-audit-item]");
  for (let i = 0; i < 12 && (await page.getAttribute("[data-audit-item]", "data-audit-item")) !== "1005"; i++) {
    const cur = await page.getAttribute("[data-audit-item]", "data-audit-item");
    await page.keyboard.press("c");
    await page.waitForFunction((c) => document.querySelector("[data-audit-item]")?.getAttribute("data-audit-item") !== c, cur, { timeout: 8000 });
  }
  check("reached the model item", (await page.getAttribute("[data-audit-item]", "data-audit-item")) === "1005");
  await page.click('button:has-text("Draw the response curve")');
  await page.waitForSelector('.sim-model[data-sim-status="done"]', { timeout: 15000 });
  check("audit curve shows the stored answer", (await text('[data-testid="sim-estimate"]')) === "2");
  check("audit has no trial wording", !/trials|Run the simulation/i.test(await text("[data-audit-item]")));
  check("audit labels the code as a model", /Model code/.test(await text("[data-audit-item]")));
  await shot("model-7-audit");

  await browser.close();
  if (errors.length) console.log("BROWSER ERRORS:\n" + errors.join("\n"));
  if (errors.length || fails.length) {
    console.log(`FAILED: ${fails.length} check(s), ${errors.length} browser error(s)`);
    process.exit(1);
  }
  console.log(`model flow ok (${SCHEME})`);
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
