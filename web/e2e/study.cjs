// Smoke test of the whole study flow against the MOCK build (see run.cjs). Screenshots each
// phase into e2e/shots/. Exits non-zero on any failed step or browser console error.
const { chromium } = require("playwright");
const path = require("path");
const BASE = process.env.BASE || "http://127.0.0.1:4173";
const OUT = path.join(__dirname, "shots");
require("fs").mkdirSync(OUT, { recursive: true });

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1, colorScheme: process.env.SCHEME || "light" });
  const page = await ctx.newPage();
  const errors = [];
  page.on("console", (m) => m.type() === "error" && errors.push("console: " + m.text()));
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  const shot = (name) => page.screenshot({ path: path.join(OUT, name + ".png"), fullPage: true });

  await page.goto(BASE + "/chapters/1/study?node=101");
  await page.waitForSelector(".item-title");
  console.log("title:", await page.textContent(".item-title"));
  console.log("setup has placeholder substituted:", !(await page.textContent(".item-prompt")).includes("{{"));
  console.log("katex rendered:", await page.locator(".katex").count());
  await shot("study-1-predict");

  // Enter without confidence -> nudge; then 3; then Enter
  await page.fill(".input-answer", "1/2");
  await page.keyboard.press("Enter");
  console.log("nudge shown:", await page.locator("text=How sure are you?").count());
  await page.keyboard.press("3");
  await page.keyboard.press("Enter");

  await page.waitForSelector(".sim");
  await page.waitForTimeout(1200);
  await shot("study-2-collide-running");
  await page.waitForSelector('.sim[data-sim-status="done"]', { timeout: 30000 });
  console.log("sandbox mode:", await page.evaluate(() => window.__simSandboxMode));
  console.log("iframe sandbox attr:", await page.getAttribute("iframe[data-sim-sandbox]", "sandbox"));
  console.log("estimate:", await page.textContent('[data-testid="sim-estimate"]'));
  console.log("verdict:", (await page.textContent('[data-testid="verdict"]')).replace(/\s+/g, " "));
  await shot("study-2-collide-done");

  console.log("confident-miss line:", await page.locator("text=You were certain, and it came out differently").count());
  await page.keyboard.press("Enter"); // focused Continue button

  // After the prediction: the note on the tempting answer, the book's own passage, the exploration. Nothing model-written.
  await page.waitForSelector('[data-testid="book-passage"]');
  console.log("misconception shown:", await page.locator(".callout-misconception").count());
  console.log("no explanation, no worked example:", (await page.locator("text=Explanation").count()) === 0 && (await page.locator("[data-scaffold]").count()) === 0 && (await page.locator("textarea").count()) === 0);
  await shot("study-4-learn");

  // citation popover
  await page.click(".cite");
  await page.waitForSelector(".cite-page");
  await shot("study-4-citation");
  await page.keyboard.press("Escape");

  // unlock sliders: move doors to 5 -> placeholder text follows, sim re-runs, exact fetched
  await page.locator("#param-doors").fill("5");
  await page.waitForSelector('.sim[data-sim-status="done"]', { timeout: 30000 });
  console.log("prompt after slider:", (await page.textContent(".item-prompt")).slice(0, 40));
  console.log("explore estimate:", await page.textContent('[data-testid="sim-estimate"]'), "legend:", (await page.textContent(".sim-legend")).replace(/\s+/g, " "));
  await shot("study-4-explore");

  await page.click("button:has-text(\"Practise\")");
  await page.waitForSelector("text=Practice 1 of 2");
  await page.fill(".input-answer", "abc");
  await page.keyboard.press("Enter");
  await page.keyboard.press("2");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".field-error");
  console.log("422 inline:", await page.textContent(".field-error"));
  await page.fill(".input-answer", "2/3");
  await page.keyboard.press("Enter");
  await page.waitForSelector('[data-testid="answer-result"]');
  console.log("variant 1:", (await page.textContent('[data-testid="answer-result"]')).replace(/\s+/g, " "));
  await shot("study-5-practise-numeric");
  await page.keyboard.press("Enter"); // Next problem (focused button) -> must advance exactly one

  await page.waitForSelector("text=Practice 2 of 2");
  await page.click(".choice >> nth=0");
  await page.keyboard.press("1");
  await page.keyboard.press("Enter");
  await page.waitForSelector('[data-testid="answer-result"]');
  console.log("variant 2:", (await page.textContent('[data-testid="answer-result"]')).replace(/\s+/g, " "));
  await shot("study-5-practise-choice");
  await page.click("text=Finish concept");
  await page.waitForSelector("text=Concept complete");
  await page.click("text=Next concept");
  await page.waitForSelector("text=Session finished");

  // the queue: concept 2 is a conditional sim (rejections), no params
  await page.goto(BASE + "/chapters/1/study");
  await page.waitForSelector("text=Two children");
  console.log("progress label:", await page.textContent(".study-bar b"));
  await page.fill(".input-answer", "33%");
  await page.keyboard.press("Enter");
  await page.keyboard.press("2");
  await page.keyboard.press("Enter");
  await page.waitForSelector('.sim[data-sim-status="done"]', { timeout: 30000 });
  console.log("verdict 2:", (await page.textContent('[data-testid="verdict"]')).replace(/\s+/g, " "));
  console.log("tally:", (await page.textContent(".tally-text")).replace(/\s+/g, " "));
  await shot("study-6-conditional");

  // end session early
  await page.click("text=End session");
  await page.waitForSelector("text=Session finished");
  await page.click('.rating button >> nth=3');
  await shot("study-7-end");
  await page.click("text=Save and close session");
  await page.waitForSelector("text=Saved.");

  // concept 3 directly: numeric outcome with histogram
  await page.goto(BASE + "/chapters/1/study?node=103");
  await page.waitForSelector("text=Waiting for a particular face");
  await page.fill(".input-answer", "3.5");
  await page.keyboard.press("Enter");
  await page.keyboard.press("1");
  await page.keyboard.press("Enter");
  await page.waitForSelector('.sim[data-sim-status="done"]', { timeout: 30000 });
  console.log("hist canvas:", await page.locator(".chart-hist").count(), "estimate:", await page.textContent('[data-testid="sim-estimate"]'));
  await shot("study-8-numeric");

  console.log("ERRORS:", JSON.stringify(errors, null, 1));
  await browser.close();
  if (errors.length) process.exit(1);
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
