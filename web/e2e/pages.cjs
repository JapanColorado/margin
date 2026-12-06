// Smoke test of every non-study route against the MOCK build (see run.cjs). Exits non-zero on
// any failed step or browser console error.
const { chromium } = require("playwright");
const { fillAnswer } = require("./lib.cjs");
const path = require("path");
const BASE = process.env.BASE || "http://127.0.0.1:4173";
const OUT = path.join(__dirname, "shots");
require("fs").mkdirSync(OUT, { recursive: true });

(async () => {
  const browser = await chromium.launch();
  const scheme = process.env.SCHEME || "light";
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: 1, colorScheme: scheme });
  const page = await ctx.newPage();
  const errors = [];
  page.on("console", (m) => m.type() === "error" && errors.push("console: " + m.text()));
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  const sfx = scheme === "dark" ? "-dark" : "";
  const shot = (name, full = true) => page.screenshot({ path: path.join(OUT, name + sfx + ".png"), fullPage: full });
  let failed = 0;
  const step = async (name, fn) => {
    try {
      await fn();
      console.log("ok  ", name);
    } catch (e) {
      failed++;
      console.log("FAIL", name, "-", e.message.split("\n")[0]);
      await shot("fail-" + name.replace(/\W+/g, "-")).catch(() => {});
    }
  };

  await step("library", async () => {
    await page.goto(BASE + "/");
    await page.waitForSelector(".lib-row[data-book-id='1']");
    await shot("library");
  });

  await step("book page", async () => {
    await page.click(".lib-row[data-book-id='1'] [data-testid='book-open']");
    await page.waitForSelector("[data-testid='book-page'][data-book-id='1']");
    await shot("book");
    // start a chapter build from the chapter table and watch the job progress
    await page.locator("[data-testid='book-chapters'] tr[data-chapter-id]", { hasText: "Truth Tables" }).locator("button", { hasText: /^Prepare$/ }).click();
    await page.waitForSelector('.job[data-job-status="running"]', { timeout: 8000 });
    await page.waitForTimeout(2500);
    await shot("book-job-running");
    await page.waitForSelector("[data-testid='book-chapters'] tr[data-chapter-state='ready']:has-text('Truth Tables')", { timeout: 20000 });
    console.log("    job finished and chapter row flipped to ready");
  });

  await step("upload", async () => {
    await page.click('.nav a:has-text("Library")');
    await page.click('[data-testid="add-book"]');
    await page.setInputFiles("input[type=file]", { name: "My Economics Text.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 mock") });
    await page.waitForSelector("text=Added “My Economics Text”");
  });

  await step("chapter (margin)", async () => {
    await page.goto(BASE + "/chapters/1");
    await page.waitForSelector(".concepts");
    await shot("chapter-margin");
  });

  await step("chapter (reading only, in a running experiment)", async () => {
    await page.goto(BASE + "/");
    await page.evaluate(() => localStorage.setItem("margin.mock.experiment", "registered"));
    await page.goto(BASE + "/chapters/9");
    await page.waitForSelector('[data-testid="chapter-reading-only"]');
    await shot("chapter-reading-only");
    await page.evaluate(() => localStorage.removeItem("margin.mock.experiment"));
  });

  await step("chapter (unbuilt)", async () => {
    await page.goto(BASE + "/chapters/5");
    await page.waitForSelector("text=Prepare this chapter");
  });

  await step("tests list + take early", async () => {
    await page.goto(BASE + "/tests");
    await page.waitForSelector("table");
    await shot("tests");
    await page.goto(BASE + "/tests/2");
    await page.click("text=Start early…");
    await page.click("text=Start early anyway");
    await page.waitForSelector(".test-item");
    const inputs = page.locator(".test-item .input-answer");
    await fillAnswer(page, inputs.nth(0), "15/36");
    await page.locator(".test-item").nth(0).locator(".conf-btn").nth(2).click();
    await fillAnswer(page, inputs.nth(1), "0.6");
    await page.locator(".test-item").nth(1).locator(".conf-btn").nth(0).click();
    await shot("test-take");
    await page.click("text=Submit test");
    await page.waitForSelector('[data-testid="test-score"]');
    console.log("    score:", await page.textContent('[data-testid="test-score"]'), "| solutions shown:", await page.locator("text=Solution").count());
    await shot("test-result", false);
  });

  await step("experiment", async () => {
    await page.goto(BASE + "/books/1/experiment");
    await page.waitForSelector('[data-testid="experiment-none"]');
    await shot("experiment");
  });

  // The map never draws a whole book: one tile per chapter, then one chapter's concepts.
  const mapReady = (view) =>
    page.waitForFunction((v) => {
      const el = document.querySelector('[data-testid="graph-canvas"]');
      return el && el.__cy && Number(el.dataset.laidOut) > 0 && (v ? el.dataset.view === v : true) && el.__cy.nodes().length > 0;
    }, view);
  const mapCount = (sel) => page.evaluate((s) => document.querySelector('[data-testid="graph-canvas"]').__cy.nodes(s).length, sel);
  const must = (ok, what) => {
    if (!ok) throw new Error(what);
  };

  await step("map: chapters, one chapter, a concept, edits", async () => {
    await page.goto(BASE + "/books/1/graph");
    await page.waitForSelector('[data-testid="graph-canvas"] canvas');
    await mapReady("book");
    must((await mapCount(".chapter")) === 12 && (await mapCount(".concept")) === 0, "book view: one tile per chapter and no concepts");
    must((await page.locator('[data-testid="chapter-list"] .chapter-row').count()) === 12, "chapter list in the side panel");
    await page.locator('[data-testid="chapter-list"] li').first().click({ button: "right", position: { x: 8, y: 8 } });
    const rowMenu = (await page.locator('[data-testid="context-menu"] [role=menuitem]').allTextContents()).map((x) => x.trim());
    must(rowMenu.join("|") === "Show its concepts|Open the chapter|Read", `a chapter's menu: ${rowMenu.join("|")}`);
    await page.keyboard.press("Escape");
    // Chapters not open to read yet (their chapters on the map unread): faint tiles, "After …" in the list.
    const nLocked = await mapCount(".chapter.locked");
    const afterRows = page.locator('[data-testid="chapter-list"] [data-testid="map-chapter-after"]');
    must(nLocked > 0 && nLocked === (await afterRows.count()), `chapters not open yet: ${nLocked} faint tiles, ${await afterRows.count()} rows saying what they come after`);
    must(/^After (Chapters? |“)/.test(await afterRows.first().textContent()), "the row says what the chapter comes after");
    must((await page.textContent('[data-testid="graph-legend"]')).includes(`Not open yet ${nLocked}`), "the legend counts them");
    await shot("graph", false);
    // a chapter not open yet says what it comes after in its panel
    await page.locator('[data-testid="chapter-list"] .chapter-row-locked').first().click();
    await page.waitForSelector('[data-testid="chapter-panel"] [data-testid="map-chapter-after"]');
    await mapReady();
    await page.click('[data-testid="all-chapters"]');
    await mapReady("book");
    // open a chapter from the list
    await page.click('[data-testid="chapter-list"] .chapter-row >> nth=0');
    await mapReady();
    await page.waitForSelector('[data-testid="chapter-panel"]');
    const inChapter = await mapCount(".concept");
    must(inChapter >= 4 && inChapter <= 6 && (await mapCount(".chapter")) === 0, `chapter view: only its concepts (${inChapter})`);
    must((await mapCount(".stub")) > 0, "neighbouring chapters shown as stubs");
    await shot("graph-chapter", false);
    // find a concept through the search box: its chapter opens with it
    await page.fill('input[type=search]', "Bayes");
    await page.waitForSelector('[data-testid="search-results"]');
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="node-panel"]');
    await mapReady();
    must(/chapter=\d+&node=\d+/.test(page.url()), "the address holds the chapter and the concept");
    await page.waitForTimeout(300);
    await shot("graph-node", false);
    // the numbers and the editing tools are folded away
    await page.click('[data-testid="fix-details"] > summary');
    await page.click("button:has-text('Edit')");
    await page.fill('[data-testid="node-panel"] form input.input', "Bayes' theorem (edited)");
    await page.click("button:has-text('Save')");
    await page.waitForSelector("h2:has-text(\"Bayes' theorem (edited)\")");
    // a link's Reverse direction and Delete are in its right-click menu, not buttons beside it
    const link = page.locator('[data-testid="fix-details"] li[data-edge]').first();
    must((await link.locator("button").count()) === 0, "a link row has no buttons");
    await link.click({ button: "right", position: { x: 8, y: 8 } });
    const linkMenu = (await page.locator('[data-testid="context-menu"] [role=menuitem]').allTextContents()).map((x) => x.trim());
    must(linkMenu.includes("Delete link"), `a link's menu: ${linkMenu.join("|")}`);
    await page.keyboard.press("Escape");
    // the other kinds of link are an option
    await page.click('[data-testid="graph-options"] > summary');
    await page.locator("label.check", { hasText: "contrasts with" }).click();
    await page.locator("label.check", { hasText: "confused with" }).click();
    await page.waitForTimeout(300);
    await shot("graph-all-edges", false);
    await page.click('[data-testid="graph-options"] > summary');
    await page.click('[data-testid="all-chapters"]');
    await mapReady("book");
  });

  await step("map: link check", async () => {
    await page.click('[data-testid="graph-options"] > summary');
    await page.click("button:has-text('Check the links')");
    await page.waitForSelector("[data-review-edge]");
    await shot("graph-review", false);
    const first = await page.getAttribute("[data-review-edge]", "data-review-edge");
    await page.keyboard.press("c");
    await page.waitForFunction((f) => document.querySelector("[data-review-edge]")?.getAttribute("data-review-edge") !== f, first);
    await page.keyboard.press("d");
    await page.waitForTimeout(600);
    console.log("    review stats:", (await page.textContent(".review .stats")).replace(/\s+/g, " ").slice(0, 140));
  });

  await step("map: a 400-concept book stays readable", async () => {
    const t0 = Date.now();
    await page.goto(BASE + "/books/2/graph");
    await page.waitForSelector('[data-testid="graph-canvas"] canvas');
    await mapReady("book");
    must((await mapCount("*")) === 20, "400 concepts are drawn as 20 chapter tiles");
    // Its last four chapters have no links yet: each hangs under the one before it, and no
    // chapter but the first is in the top row, so the map grows down rather than sideways.
    const shape = await page.evaluate(() => {
      const cy = document.querySelector('[data-testid="graph-canvas"]').__cy;
      const tiles = cy.nodes(".chapter").map((n) => ({ id: n.id(), y: n.position("y") }));
      const rows = new Map();
      for (const t of tiles) rows.set(Math.round(t.y), (rows.get(Math.round(t.y)) ?? 0) + 1);
      const bb = cy.nodes(".chapter").boundingBox();
      return {
        top: tiles.filter((t) => t.y <= tiles[0].y + 1).map((t) => t.id),
        chain: cy.edges(".chain").map((e) => e.target().position("y") > e.source().position("y")),
        widest: Math.max(...rows.values()),
        size: `${Math.round(bb.w)} x ${Math.round(bb.h)}`,
      };
    });
    must(shape.top.length === 1 && shape.top[0] === "c100", `only the first chapter in the top row: ${shape.top}`);
    must(shape.chain.length === 4 && shape.chain.every(Boolean), `an unlinked chapter hangs under the one before it: ${shape.chain}`);
    console.log(`    book view ${shape.size}, at most ${shape.widest} tiles in a row`);
    console.log("    400 concepts, 20 tiles ready in", Date.now() - t0, "ms; zoom", await page.evaluate(() => document.querySelector('[data-testid="graph-canvas"]').__cy.zoom().toFixed(3)));
    await shot("graph-400-chapters", false);
    // hover says what a tile is; a click opens the chapter
    const pos = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="graph-canvas"]');
      const n = el.__cy.nodes(".chapter")[1];
      const r = el.getBoundingClientRect();
      const p = n.renderedPosition();
      return { x: r.left + p.x, y: r.top + p.y };
    });
    await page.mouse.move(pos.x, pos.y);
    await page.waitForTimeout(200);
    const tip = await page.textContent(".graph-tip");
    must(/20 concepts/.test(tip), `tooltip: ${tip}`);
    await page.mouse.click(pos.x, pos.y);
    await mapReady();
    await page.waitForSelector('[data-testid="chapter-panel"]');
    must((await mapCount(".concept")) === 20, "the chapter's 20 concepts, and no others");
    must((await page.evaluate(() => document.querySelector('[data-testid="graph-canvas"]').__cy.zoom())) > 0.4, "names are large enough to read");
    await shot("graph-400-chapter", false);
    // a concept, then the next chapter
    await page.click('[data-testid="chapter-panel"] .edge-list button.linkish >> nth=3');
    await page.waitForSelector('[data-testid="node-panel"]');
    await shot("graph-400-selected", false);
    await page.click('button[aria-label="Next chapter"]');
    await page.waitForSelector('[data-testid="chapter-panel"]');
    await mapReady();
    must(/3\./.test(await page.textContent('[data-testid="graph-where"]')), "next chapter");
  });

  await step("diagnostic", async () => {
    await page.goto(BASE + "/books/1/diagnostic");
    await page.click("button:has-text('Begin')");
    for (let i = 0; i < 6; i++) {
      await page.waitForSelector("[data-diagnostic-item]");
      if (i === 0) await shot("diagnostic-q", false);
      const id = await page.getAttribute("[data-diagnostic-item]", "data-diagnostic-item");
      if (i === 2) {
        await page.click("button:has-text(\"I don't know\")");
      } else if (await page.locator(".choice").count()) {
        await page.click(".choice >> nth=1");
        await page.keyboard.press("2");
        await page.keyboard.press("Enter");
      } else {
        await fillAnswer(page, ".input-answer", i === 0 ? "16/52" : "2");
        await page.keyboard.press("Enter");
        await page.keyboard.press("3");
        await page.keyboard.press("Enter");
      }
      await page.waitForFunction((prev) => !document.querySelector(`[data-diagnostic-item='${prev}']`), id);
      console.log("    answered", i + 1, "| feedback leaked:", await page.locator("text=/Correct|Not quite|Incorrect/").count());
    }
    await page.waitForSelector('[data-testid="diagnostic-summary"]');
    await shot("diagnostic-summary", false);
    await page.click("text=Take the placement check");
    await page.waitForSelector("h1:has-text('placement check')");
  });

  // Note: the mock is in-memory, so this reload shows the map reset to unknown.
  await step("map reload", async () => {
    await page.goto(BASE + "/books/1/graph");
    await mapReady("book");
    await page.waitForTimeout(300);
    await shot("graph-after-diagnostic", false);
  });

  await step("settings", async () => {
    // The old address still leads to the General tab.
    await page.goto(BASE + "/system");
    await page.waitForSelector('[data-testid="settings-card"]');
    if (new URL(page.url()).pathname !== "/settings") throw new Error("/system did not lead to /settings");
    await shot("settings");
  });

  await step("no screen introduces itself", async () => {
    const c = await browser.newContext({ viewport: { width: 1360, height: 900 }, colorScheme: scheme });
    const p = await c.newPage();
    p.on("pageerror", (e) => errors.push("pageerror: " + e.message));
    for (const path of ["/", "/today", "/settings"]) {
      await p.goto(BASE + path);
      await p.waitForSelector("main h1");
      if ((await p.locator(".intro, [data-testid=\"screen-intro\"]").count()) !== 0) throw new Error(`${path} opened with an introduction card`);
    }
    await c.close();
  });

  await step("404", async () => {
    await page.goto(BASE + "/nope");
    await page.waitForSelector("text=Nothing here");
  });

  console.log("ERRORS:", JSON.stringify(errors, null, 1));
  await browser.close();
  if (failed || errors.length) process.exit(1);
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
