// Smoke test against a REAL running server (`margin serve`) with at least one built chapter.
//   BASE=http://127.0.0.1:8000 CHAPTER=<chapter id> [NODE=<node id>] OUT=<dir> node e2e/real.cjs
// Opens Today, reads one section of the chapter in the Reader (every question answered with "I
// have no idea", faded problems skipped), practises one concept (a card linked to it may come
// first: a self-rated one is shown and rated), and visits every other screen (Stats and the
// Practice settings included), failing on any browser console error. UNIT=<unit id> picks the section; NODE=<node id> the
// concept to practise.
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
  const contents = await api(`/api/chapters/${CHAPTER}/reader`);
  const unit = contents.units.find((u) => (process.env.UNIT ? String(u.id) === process.env.UNIT : u.status === "ready")) || contents.units[0];
  if (!unit) throw new Error("this chapter has no sections to read");
  const concept = chapter.concepts.find((c) => (process.env.NODE ? String(c.node_id) === process.env.NODE : c.n_variants > 0)) || chapter.concepts[0];
  console.log("chapter:", chapter.title, "| section:", unit.title, "| concept to practise:", concept && concept.name);

  await page.goto(BASE + "/");
  await page.waitForSelector("text=" + chapter.book_title);
  await shot("01-library");

  await page.goto(BASE + "/today");
  await page.waitForSelector('[data-testid="today-books"], [data-testid="today-empty"]', { timeout: 20000 });
  await shot("01b-today");

  await page.goto(`${BASE}/chapters/${CHAPTER}`);
  await page.waitForSelector("text=" + chapter.title); // concepts are listed only once the build is done
  await page.waitForTimeout(800);
  await shot("02-chapter");

  // ---- read one section in the Reader
  await page.goto(`${BASE}/read/${unit.id}`);
  await page.waitForSelector('[data-testid="reader-unit"]', { timeout: 20000 });
  console.log("katex nodes:", await page.locator(".katex").count(), "| formulas that failed to render:", await page.locator(".katex-error").count(), "| figures:", await page.locator(".reader-figure").count());
  await shot("03-reader");
  for (let i = 0; i < 60 && !(await page.locator('[data-testid="reader-end"]').count()); i++) {
    const open = page.locator('[data-testid="reader-stop"][data-dealt="0"]').last();
    const kind = await open.getAttribute("data-kind");
    if (kind === "ladder") await open.locator('[data-testid="reader-ladder-skip"]').click();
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
    // The Reader's text of the cited section (or, with no units or not reached yet, the page).
    const shown = await page.waitForSelector('[data-testid="cite-excerpt"], .cite-page, .cite-chunk', { timeout: 15000 }).then((el) => el.evaluate((e) => (e.matches('[data-testid="cite-excerpt"]') ? "excerpt" : e.className)), () => null);
    console.log("citation shown as:", shown, "| cited block:", await page.locator('[data-testid="cite-excerpt"] [data-cited="1"]').count());
    await page.keyboard.press("Escape");
  }

  // ---- practise one concept
  if (concept) {
    await page.goto(`${BASE}/practice?node=${concept.node_id}`);
    await page.waitForSelector('[data-testid="practice-counts"]', { timeout: 20000 });
    if (await page.locator('[data-testid="card-reveal"]').count()) {
      await page.locator('[data-testid="card-reveal"]').click();
      await page.waitForSelector('[data-testid="card-result"]', { timeout: 15000 });
      await shot("10a-practise-card");
      await page.locator('[data-testid="rate-3"]').click();
      await page.waitForTimeout(1500);
    }
    if (await page.locator('[data-testid="no-idea"]').count()) {
      await page.locator('[data-testid="no-idea"]').click();
      await page.waitForSelector('[data-testid="answer-result"]', { timeout: 15000 });
    }
    await shot("10-practise");
  }

  // ---- every other screen loads on real data
  for (const [name, url, wait] of [
    ["11-stats", "/stats", '[data-testid="stats-counts"]'],
    ["12-tests", "/tests", "text=/Unseen tests/i"],
    ["13-experiment", `/books/${chapter.book_id}/experiment`, "text=/Self-experiment/i"],
    ["14-graph", `/books/${chapter.book_id}/graph`, "canvas"],
    ["15-diagnostic", `/books/${chapter.book_id}/diagnostic`, "text=/placement quiz/i"],
    ["16-settings", "/settings", "text=/Theme|Interests/i"],
    ["16b-settings-claude", "/settings/claude", "text=/Claude plan/i"],
    ["16c-settings-system", "/settings/system", "text=/Health/i"],
    ["16d-settings-practice", "/settings/practice", '[data-testid="fsrs-card"]'],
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
