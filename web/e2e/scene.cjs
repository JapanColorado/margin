// A drawn scenario (sim.kind "scene") against the MOCK build (see run.cjs): the drawing is on
// show before the prediction with the answer held back, the reveal, the sliders redrawing it,
// a scene that throws, each on the Reader's "Try it" card at the end of a sitting (on a page of
// its own, and in a daily session), and the audit view. Screenshots into e2e/shots/. Exits non-zero on a failed check, a layout problem (see
// lib.cjs) or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open, fillAnswer, answerOf } = require("./lib.cjs");

// Every scene the sandbox hands to the page is recorded, so the test can look at what the
// page was actually given before the prediction (not only at what it chose to show).
const tap = () => {
  window.__sceneFrames = [];
  window.addEventListener("message", (e) => {
    if (e.data && e.data.type === "scene") window.__sceneFrames.push(JSON.parse(JSON.stringify(e.data)));
  });
};

(async () => {
  const t = await open({ init: [tap] });
  const { page, BASE, check, text, count, shot, step } = t;
  const scene = ".sim-scene";
  const summary = () => text('[data-testid="scene-summary"]');
  const aria = () => page.getAttribute('[data-testid="scene-canvas"]', "aria-label");
  const estimate = () => text(`${scene} [data-testid="sim-estimate"]`);
  const evals = async () => Number(await page.getAttribute(scene, "data-evals"));
  const drawn = () =>
    page.evaluate(() => {
      const c = document.querySelector('[data-testid="scene-canvas"]');
      const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 3; i < d.length; i += 4 * 53) if (d[i] > 0) n++;
      return n;
    });
  // Move a range input the way a drag does: several input events, one after the other.
  const slide = (sel, values) =>
    page.evaluate(
      ([s, vs]) => {
        const el = document.querySelector(s);
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        for (const v of vs) {
          set.call(el, String(v));
          el.dispatchEvent(new Event("input", { bubbles: true }));
        }
      },
      [sel, values],
    );
  const commit = async (answer, confidence) => {
    await fillAnswer(page, ".input-answer", answer);
    await page.keyboard.press("Enter");
    await page.keyboard.press(String(confidence));
    await page.keyboard.press("Enter");
  };

  // ---------------------------------------------------------------- predict: the answer is held back
  await step("predict: drawn, answer withheld", async () => {
    // Sitting 12.5 ends with the simulation of the tax wedge, a drawn scene.
    await page.goto(BASE + "/read/1205");
    await page.waitForSelector(`${scene}[data-sim-status="done"]`);
    check("scenario loaded", (await text(".item-title")) === "A tax in the supply-and-demand diagram");
    check("the drawing is on show before the prediction", (await page.getAttribute(scene, "data-scene-mode")) === "predict" && (await drawn()) > 40, `${await drawn()} painted samples`);
    check("ran in the sandboxed worker", (await page.evaluate(() => window.__simSandboxMode)) === "worker");
    check("iframe is sandboxed", (await page.getAttribute("iframe[data-sim-sandbox]", "sandbox")) === "allow-scripts");
    check("no number shown", (await estimate()) === "?");
    const sum = await summary();
    const label = await aria();
    const all = await text(scene);
    check("the visible key lists what is drawn", /Before the tax/.test(sum) && /30/.test(sum), sum);
    check("the hidden point is not in the key", !/Buyers pay/.test(sum) && !/Sellers keep/.test(sum), sum);
    check("the hidden point is not in the canvas's text alternative", !/Buyers pay/.test(label) && !/Sellers keep/.test(label) && /held back/.test(label), label);
    check("a region with an edge at the answer is held back too", !/Tax revenue/.test(all));
    check("the answer appears nowhere in the scene's DOM", !/\b48\b/.test(all) && !/\b36\b/.test(all), all.slice(0, 160));
    check("says what is held back", /2 marked points and 1 shaded area are held back/.test(await text('[data-testid="scene-status"]')), await text('[data-testid="scene-status"]'));
    check("curves named in the legend", /Demand/.test(await text(".scene-legend")) && /Supply with the tax/.test(await text(".scene-legend")));
    // What the page was handed by the sandbox, not just what it shows.
    const frames = await page.evaluate(() => window.__sceneFrames);
    check(
      "the sandbox kept the answer to itself",
      frames.length >= 1 && frames.every((f) => f.withheld && f.scene.answer === null && f.scene.derived.from_picture === null && !f.scene.points.some((p) => p.id === "after" || p.id === "keep") && f.scene.regions.length === 0),
      JSON.stringify(frames.map((f) => ({ withheld: f.withheld, answer: f.scene.answer, points: f.scene.points.map((p) => p.id) }))),
    );
    check("the withheld frames say only which axis the answer is read on", frames.every((f) => f.mark && f.mark.coord === "y" && Object.keys(f.mark).length === 1), JSON.stringify(frames.map((f) => f.mark)));
    await shot("scene-1-predict");
  });

  // ---------------------------------------------------------------- predict by marking the drawing
  await step("predict: marking the drawing fills the prediction box", async () => {
    check("the drawing can be marked on the price axis", (await page.getAttribute(scene, "data-scene-mark")) === "y" && /Tap or drag on the drawing to mark your prediction of Price \(dollars\)/.test(await text('[data-testid="scene-mark-hint"]')));
    check("the text alternative says so, still without the answer", /mark your prediction/.test(await aria()) && !/\b48\b/.test(await aria()));
    const el = page.locator('[data-testid="scene-canvas"]');
    await el.evaluate((e) => e.scrollIntoView({ block: "center" }));
    const plot = JSON.parse(await el.getAttribute("data-plot"));
    const box = await el.boundingBox();
    const at = (y) => [box.x + plot.l + plot.w * 0.3, box.y + plot.t + (1 - (y - plot.y0) / (plot.y1 - plot.y0)) * plot.h];
    await page.mouse.click(...at(60));
    check("a tap puts its value in the box", (await answerOf(page, ".input-answer")) === "60", await answerOf(page, ".input-answer"));
    await page.mouse.move(...at(60));
    await page.mouse.down();
    await page.mouse.move(...at(56), { steps: 3 });
    await page.mouse.move(...at(52), { steps: 3 });
    await page.mouse.up();
    check("a drag moves it", (await answerOf(page, ".input-answer")) === "52", await answerOf(page, ".input-answer"));
    check("marking reveals nothing: the number is still held back", (await estimate()) === "?" && !/Buyers pay/.test(await summary()) && !/\b48\b/.test(await text(scene)));
    const frames = await page.evaluate(() => window.__sceneFrames);
    check("no frame with the answer was asked for while marking", frames.every((f) => f.withheld && f.scene.answer === null));
    await shot("scene-1b-marked");
    await fillAnswer(page, ".input-answer", "");
  });

  // ---------------------------------------------------------------- reveal
  await step("reveal: the point fades in, prediction against truth", async () => {
    await commit("52", 3);
    await page.waitForSelector(`${scene}[data-scene-mode="reveal"][data-scene-withheld="0"]`);
    check("number withheld while the reveal runs", (await page.getAttribute(scene, "data-scene-settled")) === "1" || (await estimate()) === "…", await estimate());
    await page.waitForSelector(`${scene}[data-scene-settled="1"]`, { timeout: 10000 });
    await page.waitForSelector('[data-testid="verdict"]');
    check("true value shown", (await estimate()) === "48", await estimate());
    const sum = await summary();
    check("the answer point is now listed with its value", /Buyers pay/.test(sum) && /48/.test(sum) && /Sellers keep/.test(sum) && /Tax revenue/.test(sum) && /312/.test(sum), sum);
    check("text alternative names it", /Buyers pay at Quantity \(units\) 26, Price \(dollars\) 48/.test(await aria()), await aria());
    const legend = await text(".scene-legend");
    check("prediction set against the true value", /your prediction 52/.test(legend) && /true value 48/.test(legend), legend);
    check("says what the number is", /Buyers pay: Price \(dollars\)/.test(await text(".scene-what")));
    check("verdict from the server", /Near/.test(await text('[data-testid="verdict"]')), await text('[data-testid="verdict"]'));
    check("drawing agrees with the exact value", (await count('[data-testid="scene-disagree"]')) === 0);
    await shot("scene-2-reveal");
  });

  // ---------------------------------------------------------------- explore
  await step("explore: the sliders redraw it", async () => {
    await page.keyboard.press("Enter");
    await page.waitForSelector(`${scene}[data-scene-mode="explore"][data-sim-status="done"]`);
    await page.waitForSelector(".callout-misconception");
    check("misconception shown", (await count(".callout-misconception")) === 1);
    check("no explain step, no model-written explanation", (await count("textarea")) === 0 && (await count("[data-scaffold]")) === 0);
    check("explore starts with everything shown", (await estimate()) === "48" && /Buyers pay/.test(await summary()));
    check("no ghost while nothing has moved", !/where the drawing started/.test(await text(".scene-legend")));
    const before = await evals();
    // a drag: eight input events in one go
    await slide("#param-t", [15, 18, 21, 24, 27, 30, 27, 24]);
    await page.waitForFunction(() => document.querySelector('.sim-scene [data-testid="sim-estimate"]')?.textContent?.trim() === "56", null, { timeout: 8000 });
    await page.waitForTimeout(600);
    const after = await evals();
    check("a drag is redrawn at most once per frame, not once per event", after > before && after - before <= 3, `${after - before} evaluations for 8 events`);
    const sum = await summary();
    check("the key follows the slider", /22/.test(sum) && /56/.test(sum) && /528/.test(sum), sum);
    check("wording follows the slider", /tax of 24 dollars/.test(await text(".item-prompt")), (await text(".item-prompt")).slice(-120));
    const legend = await text(".scene-legend");
    check("ghost of the starting drawing", /where the drawing started/.test(legend), legend);
    check("prediction dropped away from its setting", !/your prediction/.test(legend));
    check("exact value from the server agrees", (await count('[data-testid="scene-disagree"]')) === 0 && (await estimate()) === "56");
    await shot("scene-3-explore");
    await slide("#param-t", [12]);
    await page.waitForFunction(() => document.querySelector('.sim-scene [data-testid="sim-estimate"]')?.textContent?.trim() === "48");
    check("back at the start the prediction returns", /your prediction 52/.test(await text(".scene-legend")));
  });

  // ---------------------------------------------------------------- a scene that throws; a region as the answer
  await step("a scene that throws, and an area as the answer", async () => {
    await page.goto(BASE + "/read/1209");
    await page.waitForSelector(`${scene}[data-sim-status="done"]`);
    const sum = await summary();
    check("region answer: the region is drawn, its size is not stated", /Revenue/.test(sum) && /not shown yet/.test(sum) && !/\b30\b/.test(await text(scene)), sum);
    check("region answer: says so", /size of a shaded area/.test(await text('[data-testid="scene-status"]')));
    check("region answer: nothing to mark on an axis", (await page.getAttribute(scene, "data-scene-mark")) === "" && (await count('[data-testid="scene-mark-hint"]')) === 0);
    await commit("30", 2);
    await page.waitForSelector(`${scene}[data-scene-settled="1"]`, { timeout: 10000 });
    check("region answer: area shown after the reveal", (await estimate()) === "30" && /30/.test(await summary()) && /area of “Revenue”/.test(await text(".scene-what")));
    check("region answer: a hit", /Hit/.test(await text('[data-testid="verdict"]')));
    await page.keyboard.press("Enter");
    await page.waitForSelector(`${scene}[data-scene-mode="explore"][data-sim-status="done"]`);
    await slide("#param-q", [11]);
    await page.waitForSelector(`${scene}[data-sim-status="error"]`);
    check("error state says what failed", /The drawing failed: .*only has 9 jars/.test(await text('[data-testid="scene-status"]')), await text('[data-testid="scene-status"]'));
    await shot("scene-4-error");
    await slide("#param-q", [8]);
    await page.waitForSelector(`${scene}[data-sim-status="done"]`);
    await page.waitForFunction(() => document.querySelector('.sim-scene [data-testid="sim-estimate"]')?.textContent?.trim() === "48");
    check("recovers when the slider moves back", /48/.test(await summary()));
  });

  // ---------------------------------------------------------------- inside a daily session's reading
  await step("session: a scene offered after the book's passage", async () => {
    await page.goto(BASE + "/books/1/today");
    await page.waitForSelector('[data-testid="today-counts"]');
    await page.click('.frontier-card[data-node="49"]');
    await page.locator('button:has-text("Start session")').first().click();
    await page.waitForSelector('[data-testid="forecast-block"]');
    await page.fill(".percent-num", "60");
    await page.locator('button:has-text("Lock in forecast")').click();
    await page.waitForSelector('.item-answer[data-item-id="5201"]');
    await commit("0.16", 2);
    await page.waitForSelector('[data-testid="answer-result"]');
    await page.locator('button:has-text("Next question")').click();
    await page.waitForSelector('.item-answer[data-item-id="5202"]');
    await page.locator(".choice").nth(2).click();
    await page.locator(".conf-btn").nth(1).click();
    await page.locator('button:has-text("Check")').click();
    await page.waitForSelector('[data-testid="answer-result"]');
    await page.locator('button:has-text("Next question")').click();
    await page.waitForSelector('.item-answer[data-item-id="5203"]');
    await page.fill(".item-answer textarea", "The host knows where the car is, so the other door carries 2/3.");
    await page.locator(".conf-btn").nth(1).click();
    await page.locator('button:has-text("Check")').click();
    await page.waitForSelector('[data-testid="free-grade"]');
    await page.locator('button:has-text("Finish reviews")').click();
    await page.waitForSelector('[data-testid="reader-unit"]');
    await page.waitForSelector(`${scene}[data-sim-status="done"]`);
    check("session: the book's section, then the simulation", /Read the book/.test(await text(".session-where")) && (await count('[data-testid="reader-stop"][data-kind="try"] [data-testid="try-scenario"]')) === 1);
    check("session: no finish before the simulation is dealt with", (await count('[data-testid="reader-end"]')) === 0);
    check("session: answer withheld in the block", (await page.getAttribute(scene, "data-scene-withheld")) === "1" && !/Buyers pay/.test(await summary()));
    await shot("scene-5-session-predict");
    await commit("48", 3);
    await page.waitForSelector(`${scene}[data-scene-settled="1"]`, { timeout: 10000 });
    check("session: a hit", /Hit/.test(await text('[data-testid="verdict"]')));
    await shot("scene-6-session-reveal");
    await page.locator('button:has-text("Explore it")').click();
    await page.waitForSelector(`${scene}[data-scene-mode="explore"][data-sim-status="done"]`);
    check("session: the passage is not repeated after the reading", (await count('[data-testid="try-scenario"] [data-testid="book-passage"]')) === 0);
    await page.locator('button:has-text("Back to the reading")').click();
    await page.waitForSelector('[data-testid="reader-try-done"]');
    await page.locator('[data-testid="reader-end"] button:has-text("Finished reading")').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="reader-unit"]'));
    check("session: moves on after the reading", (await count(".strip li.is-done")) === 3, `${await count(".strip li.is-done")} blocks done`);
  });

  // ---------------------------------------------------------------- audit: the whole drawing at once
  await step("audit: a scene is drawn, not run as a trial", async () => {
    await page.goto(BASE + "/audit");
    await page.waitForSelector("[data-audit-item]");
    for (let i = 0; i < 14 && (await page.getAttribute("[data-audit-item]", "data-audit-item")) !== "1008"; i++) {
      const cur = await page.getAttribute("[data-audit-item]", "data-audit-item");
      await page.keyboard.press("c");
      await page.waitForFunction((c) => document.querySelector("[data-audit-item]")?.getAttribute("data-audit-item") !== c, cur, { timeout: 8000 });
    }
    check("audit: reached the scene item", (await page.getAttribute("[data-audit-item]", "data-audit-item")) === "1008");
    await page.locator('button:has-text("Draw the scene")').click();
    await page.waitForSelector(`${scene}[data-scene-settled="1"]`);
    check("audit: everything shown, with the stored answer", (await estimate()) === "48" && /Buyers pay/.test(await summary()));
    check("audit: labelled as a scene", /Scene code/.test(await text("[data-audit-item]")) && !/Run the simulation/.test(await text("[data-audit-item]")));
    await shot("scene-7-audit");
  });

  await t.finish("scene");
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
