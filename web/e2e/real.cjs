// Smoke test against a REAL running server (`crucible serve`) with at least one built chapter.
//   BASE=http://127.0.0.1:8000 CHAPTER=<chapter id> [NODE=<node id>] OUT=<dir> node e2e/real.cjs
// Drives one concept end to end (predict -> simulation -> explain -> instruction -> practice)
// and visits every other screen, failing on any browser console error.
const { chromium } = require("playwright");
const path = require("path");
const fs = require("fs");
const BASE = process.env.BASE || "http://127.0.0.1:8000";
const CHAPTER = process.env.CHAPTER;
const OUT = process.env.OUT || path.join(__dirname, "shots-real");
fs.mkdirSync(OUT, { recursive: true });

(async () => {
  if (!CHAPTER) throw new Error("set CHAPTER to the id of a chapter with built study material");
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: Number(process.env.DSF || 1), colorScheme: process.env.SCHEME || "light" });
  const page = await ctx.newPage();
  const errors = [];
  page.on("console", (m) => m.type() === "error" && errors.push("console: " + m.text()));
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  const shot = (name) => page.screenshot({ path: path.join(OUT, name + ".png"), fullPage: true });
  const api = async (p) => (await ctx.request.get(BASE + p)).json();

  const chapter = await api(`/api/chapters/${CHAPTER}`);
  const concept = chapter.concepts.find((c) => (process.env.NODE ? String(c.node_id) === process.env.NODE : c.ready && !c.studied_at)) || chapter.concepts.find((c) => c.ready);
  console.log("chapter:", chapter.title, "| concept:", concept.name);

  await page.goto(BASE + "/");
  await page.waitForSelector("text=" + chapter.book_title);
  await shot("01-library");

  await page.goto(`${BASE}/chapters/${CHAPTER}`);
  await page.waitForSelector("text=" + chapter.title); // concepts are listed only once the build is done
  await page.waitForTimeout(800);
  await shot("02-chapter");

  // ---- study one concept
  await page.goto(`${BASE}/chapters/${CHAPTER}/study?node=${concept.node_id}`);
  await page.waitForSelector(".item-title");
  console.log("scenario:", await page.textContent(".item-title"));
  console.log("placeholders substituted:", !(await page.textContent(".item-prompt")).includes("{{"), "| katex nodes:", await page.locator(".katex").count());
  await shot("03-predict");
  await page.fill(".input-answer", "0.5");
  await page.keyboard.press("Enter"); // no confidence yet: the UI asks for it
  await page.keyboard.press("3");
  await page.keyboard.press("Enter");
  await page.waitForSelector("[data-sim-status]").catch(async (e) => {
    await shot("03-predict-stuck");
    throw e;
  });
  await page.waitForTimeout(1500);
  await shot("04-collide-running");
  await page.waitForSelector('[data-sim-status="done"]', { timeout: 60000 });
  const isModel = (await page.locator(".sim-model").count()) > 0;
  console.log("simulation kind:", isModel ? "model (response curve)" : "trial (Monte Carlo)");
  console.log("sandbox mode:", await page.evaluate(() => window.__simSandboxMode), "| value shown:", await page.textContent('[data-testid="sim-estimate"]'));
  if (isModel) {
    console.log("curve:", ((await page.textContent('[data-testid="curve-sentence"]').catch(() => "")) || "").trim());
    console.log("model/exact disagreement flagged:", (await page.locator('[data-testid="curve-disagree"]').count()) > 0);
  }
  console.log("verdict:", (await page.textContent('[data-testid="verdict"]')).replace(/\s+/g, " ").trim());
  await shot("05-collide-done");
  await page.keyboard.press("Enter");
  if (await page.locator("textarea").count()) {
    await page.fill("textarea", "I assumed the two possibilities were equally likely and ignored how the condition changes the count.");
    await shot("06-explain");
    await page.keyboard.press("Control+Enter");
  }
  await page.waitForSelector("text=Explanation", { timeout: 20000 });
  const bridged = await page.waitForSelector('[data-testid="bridge"]', { timeout: 45000 }).then(() => true, () => false);
  console.log("live bridge arrived:", bridged, "| citations:", await page.locator(".cite").count(), "| formulas that failed to render:", await page.locator(".katex-error").count());
  await shot("07-learn");
  if (await page.locator(".cite").count()) {
    await page.click(".cite");
    const img = await page.waitForSelector(".cite-page img, img.cite-page", { timeout: 15000 }).then(() => true, () => false);
    await page.waitForTimeout(800);
    console.log("citation page image shown:", img);
    await shot("08-citation");
    await page.keyboard.press("Escape");
  }
  const slider = page.locator('input[type="range"]').first();
  if (await slider.count()) {
    const max = await slider.getAttribute("max");
    await slider.fill(max);
    await page.waitForSelector('[data-sim-status="done"]', { timeout: 60000 });
    await page.waitForTimeout(1500);
    console.log("after slider -> value shown:", await page.textContent('[data-testid="sim-estimate"]'));
    await shot("09-explore");
  }
  await page.click('button:has-text("Practise")');
  await page.waitForSelector("text=Practice 1 of");
  if (await page.locator(".input-answer").count()) {
    await page.fill(".input-answer", "0.25");
    await page.keyboard.press("Enter");
    await page.keyboard.press("2");
    await page.keyboard.press("Enter");
  } else {
    // a multiple-choice practice item: pick the first option, set confidence, submit
    await page.locator('input[type="radio"], [role="radio"], .option').first().click();
    await page.keyboard.press("2");
    await page.keyboard.press("Enter");
  }
  await page.waitForSelector('[data-testid="answer-result"]', { timeout: 15000 });
  await shot("10-practice-feedback");

  // ---- every other screen loads on real data
  for (const [name, url, wait] of [
    ["11-audit", "/audit", "text=/Audit/i"],
    ["12-tests", "/tests", "text=/Sealed/i"],
    ["13-experiment", "/experiment", "text=/Experiment|Efficiency/i"],
    ["14-graph", `/books/${chapter.book_id}/graph`, "canvas"],
    ["15-diagnostic", `/books/${chapter.book_id}/diagnostic`, "text=/diagnostic/i"],
    ["16-system", "/system", "text=/Usage|Health/i"],
  ]) {
    await page.goto(BASE + url);
    await page.waitForSelector(wait, { timeout: 20000 });
    await page.waitForTimeout(1200);
    await shot(name);
    console.log("loaded", url);
  }

  await browser.close();
  if (errors.length) {
    console.log("BROWSER ERRORS:\n" + errors.join("\n"));
    process.exit(1);
  }
  console.log("ok: no browser errors");
})().catch((e) => {
  console.error("FAILED:", e.message);
  process.exit(1);
});
