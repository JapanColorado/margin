// Smoke test against a REAL running server (`margin serve`) with at least one built chapter.
//   BASE=http://127.0.0.1:8000 CHAPTER=<chapter id> [NODE=<node id>] OUT=<dir> node e2e/real.cjs
// Reads one section of the chapter in the Reader (every question answered with "I have no idea",
// faded problems and simulations skipped, or the first simulation run), practises one concept,
// and visits every other screen, failing on any browser console error. UNIT=<unit id> picks the
// section; NODE=<node id> the concept to practise.
const { chromium } = require("playwright");
const { fillAnswer } = require("./lib.cjs");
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
  const contents = await api(`/api/chapters/${CHAPTER}/reader`);
  const unit = contents.units.find((u) => (process.env.UNIT ? String(u.id) === process.env.UNIT : u.status === "ready")) || contents.units[0];
  if (!unit) throw new Error("this chapter has no sections to read");
  const concept = chapter.concepts.find((c) => (process.env.NODE ? String(c.node_id) === process.env.NODE : c.n_variants > 0)) || chapter.concepts[0];
  console.log("chapter:", chapter.title, "| section:", unit.title, "| concept to practise:", concept && concept.name);

  await page.goto(BASE + "/");
  await page.waitForSelector("text=" + chapter.book_title);
  await shot("01-library");

  await page.goto(`${BASE}/chapters/${CHAPTER}`);
  await page.waitForSelector("text=" + chapter.title); // concepts are listed only once the build is done
  await page.waitForTimeout(800);
  await shot("02-chapter");

  // ---- read one section in the Reader
  await page.goto(`${BASE}/read/${unit.id}`);
  await page.waitForSelector('[data-testid="reader-unit"]', { timeout: 20000 });
  console.log("katex nodes:", await page.locator(".katex").count(), "| formulas that failed to render:", await page.locator(".katex-error").count(), "| figures:", await page.locator(".reader-figure").count());
  await shot("03-reader");
  let ranSim = false;
  for (let i = 0; i < 60 && !(await page.locator('[data-testid="reader-end"]').count()); i++) {
    const open = page.locator('[data-testid="reader-stop"][data-dealt="0"]').last();
    const kind = await open.getAttribute("data-kind");
    if (kind === "ladder") await open.locator('[data-testid="reader-ladder-skip"]').click();
    else if (kind === "try" && !ranSim) {
      ranSim = true;
      await fillAnswer(page, open.locator(".input-answer"), "0.5");
      await open.locator(".conf-btn").nth(2).click();
      await open.locator('button:has-text("Lock in and see")').click();
      await open.locator('[data-sim-status="done"]').waitFor({ timeout: 60000 });
      console.log("simulation verdict:", ((await open.locator('[data-testid="verdict"]').textContent()) || "").replace(/\s+/g, " ").trim());
      await shot("04-try");
      await open.locator('button:has-text("Explore it")').click();
      await open.locator('button:has-text("Back to the reading")').click();
    } else if (kind === "try") await open.locator('[data-testid="reader-try-skip"]').click();
    else {
      await open.locator('[data-testid="reader-no-idea"]').last().click();
      await page.waitForTimeout(600);
    }
    await page.waitForTimeout(300);
  }
  await shot("05-reader-end");
  console.log("reached the end of the section:", (await page.locator('[data-testid="reader-end"]').count()) === 1);
  if (await page.locator(".cite").count()) {
    await page.click(".cite");
    const img = await page.waitForSelector(".cite-page", { timeout: 15000 }).then(() => true, () => false);
    console.log("citation page image shown:", img);
    await page.keyboard.press("Escape");
  }

  // ---- practise one concept
  if (concept) {
    await page.goto(`${BASE}/concepts/${concept.node_id}/practise`);
    await page.waitForSelector('[data-testid="practise-count"]', { timeout: 20000 });
    if (await page.locator('[data-testid="no-idea"]').count()) {
      await page.locator('[data-testid="no-idea"]').click();
      await page.waitForSelector('[data-testid="answer-result"]', { timeout: 15000 });
    }
    await shot("10-practise");
  }

  // ---- every other screen loads on real data
  for (const [name, url, wait] of [
    ["11-audit", "/audit", "text=/Audit/i"],
    ["12-tests", "/tests", "text=/Sealed/i"],
    ["13-experiment", "/experiment", "text=/Experiment|Efficiency/i"],
    ["14-graph", `/books/${chapter.book_id}/graph`, "canvas"],
    ["15-diagnostic", `/books/${chapter.book_id}/diagnostic`, "text=/diagnostic/i"],
    ["16-settings", "/settings", "text=/Theme|Bedtime/i"],
    ["16b-settings-claude", "/settings/claude", "text=/Claude plan/i"],
    ["16c-settings-system", "/settings/system", "text=/Health/i"],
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
