// Smoke test of every non-study route against the MOCK build (see run.cjs). Exits non-zero on
// any failed step or browser console error.
const { chromium } = require("playwright");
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
    await page.waitForSelector("[data-book-id='1']");
    await shot("library");
    // start a chapter build and watch the job progress
    await page.locator("[data-book-id='1'] tr", { hasText: "Truth Tables" }).locator("button", { hasText: /^Build$/ }).click();
    await page.waitForSelector('.job[data-job-status="running"]', { timeout: 8000 });
    await page.waitForTimeout(2500);
    await shot("library-job-running");
    await page.waitForSelector("[data-book-id='1'] tr:has-text('Truth Tables') >> text=ready", { timeout: 20000 });
    console.log("    job finished and chapter row flipped to ready");
  });

  await step("upload", async () => {
    await page.setInputFiles("input[type=file]", { name: "My Economics Text.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 mock") });
    await page.waitForSelector("text=Added “My Economics Text”");
  });

  await step("chapter (crucible)", async () => {
    await page.goto(BASE + "/chapters/1");
    await page.waitForSelector(".concepts");
    await shot("chapter-crucible");
  });

  await step("chapter (baseline timer)", async () => {
    await page.goto(BASE + "/chapters/2");
    await page.waitForSelector('[data-testid="baseline-timer"]');
    await shot("chapter-baseline");
  });

  await step("chapter (unbuilt)", async () => {
    await page.goto(BASE + "/chapters/5");
    await page.waitForSelector("text=Build for Crucible study");
  });

  await step("audit", async () => {
    await page.goto(BASE + "/audit");
    await page.waitForSelector("[data-audit-item]");
    await page.click("text=Run the simulation");
    await page.waitForSelector('.sim[data-sim-status="done"]', { timeout: 30000 });
    await shot("audit");
    await page.keyboard.press("c"); // correct -> next item
    await page.waitForSelector("[data-audit-item='1101']");
    await page.click("button:has-text('Wrong')");
    await page.selectOption("[data-audit-item] select", "ambiguous");
    await page.click("text=Record as wrong and retire the item");
    await page.waitForSelector("[data-audit-item='1002']");
    console.log("    stats:", (await page.textContent(".stats")).replace(/\s+/g, " ").slice(0, 160));
    await shot("audit-2", false);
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
    await inputs.nth(0).fill("15/36");
    await page.locator(".test-item").nth(0).locator(".conf-btn").nth(2).click();
    await inputs.nth(1).fill("0.6");
    await page.locator(".test-item").nth(1).locator(".conf-btn").nth(0).click();
    await shot("test-take");
    await page.click("text=Submit test");
    await page.waitForSelector('[data-testid="test-score"]');
    console.log("    score:", await page.textContent('[data-testid="test-score"]'), "| solutions shown:", await page.locator("text=Solution").count());
    await shot("test-result", false);
  });

  await step("experiment", async () => {
    await page.goto(BASE + "/experiment");
    await page.waitForSelector("table");
    await shot("experiment");
  });

  await step("graph (48 nodes) + node panel + edits", async () => {
    await page.goto(BASE + "/books/1/graph");
    await page.waitForSelector('[data-testid="graph-canvas"] canvas');
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="graph-canvas"]');
      return el && el.__cy && el.__cy.nodes().length > 0 && el.__cy.nodes()[0].position().y !== 0;
    });
    await page.waitForTimeout(500);
    const info = await page.evaluate(() => {
      const cy = document.querySelector('[data-testid="graph-canvas"]').__cy;
      return { nodes: cy.nodes().length, edges: cy.edges().length, visibleEdges: cy.edges(":visible").length, zoom: cy.zoom() };
    });
    console.log("    cy:", JSON.stringify(info));
    await shot("graph", false);
    // select a node through the search box
    await page.fill('input[type=search]', "Bayes");
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="node-panel"]');
    await page.waitForTimeout(500);
    await shot("graph-node", false);
    // edit the name
    await page.click("button:has-text('Edit')");
    await page.fill('[data-testid="node-panel"] input.input', "Bayes' theorem (edited)");
    await page.click("button:has-text('Save')");
    await page.waitForSelector("h2:has-text(\"Bayes' theorem (edited)\")");
    // show the other edge types
    await page.locator("label.check", { hasText: "contrasts with" }).click();
    await page.locator("label.check", { hasText: "confused with" }).click();
    await page.waitForTimeout(300);
    await shot("graph-all-edges", false);
  });

  await step("graph review mode", async () => {
    await page.click("button:has-text('Review links')");
    await page.waitForSelector("[data-review-edge]");
    await shot("graph-review", false);
    const first = await page.getAttribute("[data-review-edge]", "data-review-edge");
    await page.keyboard.press("c");
    await page.waitForFunction((f) => document.querySelector("[data-review-edge]")?.getAttribute("data-review-edge") !== f, first);
    await page.keyboard.press("d");
    await page.waitForTimeout(600);
    console.log("    review stats:", (await page.textContent(".review .stats")).replace(/\s+/g, " ").slice(0, 140));
  });

  await step("graph (400 nodes)", async () => {
    let t0 = Date.now();
    await page.goto(BASE + "/books/2/graph");
    await page.waitForSelector('[data-testid="graph-canvas"] canvas');
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="graph-canvas"]');
      return el && el.__cy && el.__cy.nodes().length >= 400 && el.__cy.nodes().some((n) => n.position().y !== 0);
    }, null, { timeout: 30000 });
    console.log("    400 nodes, by-chapter layout ready in", Date.now() - t0, "ms; zoom", await page.evaluate(() => document.querySelector('[data-testid="graph-canvas"]').__cy.zoom().toFixed(3)));
    await page.waitForTimeout(500);
    await shot("graph-400-chapters", false);
    // hover tooltip
    const pos = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="graph-canvas"]');
      const n = el.__cy.nodes().not(".chapter-label")[37];
      const r = el.getBoundingClientRect();
      const p = n.renderedPosition();
      return { x: r.left + p.x, y: r.top + p.y };
    });
    await page.mouse.move(pos.x, pos.y);
    await page.waitForTimeout(200);
    console.log("    tooltip:", await page.textContent(".graph-tip"));
    // click selects + zooms in
    await page.mouse.click(pos.x, pos.y);
    await page.waitForSelector('[data-testid="node-panel"]');
    await page.waitForTimeout(600);
    console.log("    zoom after select:", await page.evaluate(() => document.querySelector('[data-testid="graph-canvas"]').__cy.zoom().toFixed(3)));
    await shot("graph-400-selected", false);
    // wheel-zoom responsiveness
    t0 = Date.now();
    for (let i = 0; i < 8; i++) { await page.mouse.wheel(0, 240); await page.waitForTimeout(16); }
    console.log("    8 wheel steps handled in", Date.now() - t0, "ms");
    // chapter filter + fit
    await page.selectOption('select[aria-label="Chapter"]', { index: 3 });
    await page.waitForTimeout(600);
    await shot("graph-400-chapter-filter", false);
    await page.selectOption('select[aria-label="Chapter"]', { index: 0 });
    // dagre on 400 nodes
    t0 = Date.now();
    await page.click("button:has-text('Layers')");
    await page.waitForFunction(() => !document.querySelector(".graph-note"), null, { timeout: 60000 });
    await page.waitForTimeout(300);
    console.log("    400 nodes, layered (dagre) layout in", Date.now() - t0, "ms");
    await shot("graph-400-layers", false);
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
        await page.fill(".input-answer", i === 0 ? "16/52" : "2");
        await page.keyboard.press("Enter");
        await page.keyboard.press("3");
        await page.keyboard.press("Enter");
      }
      await page.waitForFunction((prev) => !document.querySelector(`[data-diagnostic-item='${prev}']`), id);
      console.log("    answered", i + 1, "| feedback leaked:", await page.locator("text=/Correct|Not quite|Incorrect/").count());
    }
    await page.waitForSelector('[data-testid="diagnostic-summary"]');
    await shot("diagnostic-summary", false);
    await page.click("text=Take the diagnostic check");
    await page.waitForSelector("text=diagnostic check");
  });

  // Note: the mock is in-memory, so this reload shows the map reset to unknown.
  await step("graph reload", async () => {
    await page.goto(BASE + "/books/1/graph");
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="graph-canvas"]');
      return el && el.__cy && el.__cy.nodes().length > 0 && el.__cy.nodes()[0].position().y !== 0;
    });
    await page.waitForTimeout(500);
    await shot("graph-after-diagnostic", false);
  });

  await step("system", async () => {
    await page.goto(BASE + "/system");
    await page.waitForSelector(".checks");
    await shot("system");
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
