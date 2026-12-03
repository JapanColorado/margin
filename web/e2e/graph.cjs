// Graph questions and figures against the MOCK build (see run.cjs): every way of answering on a
// figure (shaded areas, a point, a curve, a shift, placing a point), each chosen both by tapping
// the drawing and with the buttons under it; the key absent from the page before the answer;
// the reveal (right marks, a wrong pick set apart, the figure afterwards); a numeric question
// with a drawing; the unseen test and the placement quiz (a graph answer sent, nothing
// revealed); the question check with the key marked. An offline graph answer is in offline.cjs.
// Screenshots into e2e/shots/. Exits non-zero on a failed check, a layout problem (see lib.cjs)
// or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open, fillAnswer, answerOf } = require("./lib.cjs");

(async () => {
  const t = await open();
  const { page, BASE, check, text, count, shot, step } = t;
  const clickText = (label) => page.locator(`button:has-text("${label}")`).first().click();
  const waitItem = (id) => page.waitForSelector(`.item-answer[data-item-id="${id}"]`);
  const canvas = '[data-testid="figure-canvas"]';
  const chip = (id) => `.fig-chip[data-mark="${id}"]`;
  const pressed = async (id) => (await page.getAttribute(chip(id), "aria-pressed")) === "true";
  const pressedIds = () => page.$$eval('[data-testid="figure-chips"] .fig-chip[aria-pressed="true"]', (els) => els.map((e) => e.dataset.mark));
  const checkDisabled = () => page.locator('.item-answer button:has-text("Check")').isDisabled();

  // Tap the drawing at a point given in the figure's own units (offset in pixels, to show a near miss still counts).
  const tapAt = async (x, y, dx = 0, dy = 0, sel = canvas) => {
    const el = page.locator(sel).first();
    await page.waitForFunction((s) => !!document.querySelector(s)?.dataset.plot, sel);
    await el.evaluate((e) => e.scrollIntoView({ block: "center" }));
    const plot = JSON.parse(await el.getAttribute("data-plot"));
    const box = await el.boundingBox();
    const px = box.x + plot.l + ((x - plot.x0) / (plot.x1 - plot.x0)) * plot.w + dx;
    const py = box.y + plot.t + (1 - (y - plot.y0) / (plot.y1 - plot.y0)) * plot.h + dy;
    await page.mouse.click(px, py);
  };
  // Nothing on the page may hold the key before the answer is in.
  const keyAbsent = async (name, solutionWords) => {
    const main = await text("main");
    const label = (await page.getAttribute(canvas, "aria-label")) || "";
    check(`${name}: nothing marked right before the answer`, (await count(".fig-chip.is-right, .fig-chip.is-wrong, [data-revealed='1']")) === 0);
    check(`${name}: the solution is not on the page`, !solutionWords.test(main), main.slice(0, 120));
    check(`${name}: the text alternative describes the figure, without coordinates`, /^A drawing with/.test(label) && !/\bat Quantity/.test(label) && !solutionWords.test(label), label);
  };
  const commit = async (conf = 2) => {
    await page.locator(".item-answer .conf-btn").nth(conf - 1).click();
    await clickText("Check");
    await page.waitForSelector('[data-testid="answer-result"]');
    return text('[data-testid="answer-result"]');
  };
  const next = async (label = "Next question") => page.locator(`.item-answer button:has-text("${label}")`).click();

  // ---------------------------------------------------------------- into the practice block
  await step("session: to the practice of the tax wedge", async () => {
    await page.goto(BASE + "/books/1/today");
    await page.waitForSelector('[data-testid="today-counts"]');
    await page.click('.frontier-card[data-node="49"]');
    await clickText("Start session");
    await page.waitForSelector('[data-testid="forecast-block"]');
    // Every block before the practice is marked done through the mock; the page resumes at the first one not done.
    await page.evaluate(async () => {
      const id = Number(location.pathname.split("/").pop());
      const api = window.__marginMock;
      const s = await api.dailySession(id);
      await api.dailyForecast(id, { score: 0.6 });
      const at = s.blocks.findIndex((b) => b.type === "practice");
      for (let i = 1; i < at; i++) await api.blockDone(id, i, { seconds: 0 });
      window.__answers = [];
      const answer = api.answer;
      api.answer = (itemId, body) => {
        window.__answers.push(body);
        return answer(itemId, body);
      };
    });
    await page.click('.session-tools a:has-text("Leave")');
    await page.waitForSelector("text=Session in progress");
    await clickText("Continue session");
    await waitItem(5601);
  });

  // ---------------------------------------------------------------- regions
  await step("regions: tap areas on the drawing and with the buttons; a wrong pick", async () => {
    await page.waitForSelector(`${canvas}[data-plot]`);
    check("the figure is the answer field, not a picture in the prompt", (await count('.item-answer .commit [data-figure-mode="regions"]')) === 1 && (await count('.item-prompt [data-testid="figure"]')) === 0);
    await keyAbsent("regions", /triangle under demand|consumer surplus is/i);
    check("regions: a button per lettered area", (await page.$$eval('[data-testid="figure-chips"] .fig-chip', (els) => els.map((e) => e.textContent.trim()).join(","))) === "A,B,C,D");
    await page.locator(".item-answer .conf-btn").nth(2).click();
    check("regions: Check waits for a mark", await checkDisabled());
    await tapAt(26.5, 41.5); // inside D
    check("regions: a tap on the drawing selects the area under it", (await pressedIds()).join() === "r4", (await pressedIds()).join());
    await tapAt(5, 70); // inside A
    check("regions: several areas can be chosen", (await pressedIds()).join() === "r1,r4", (await pressedIds()).join());
    await shot("graph-1-regions-selected");
    await tapAt(26.5, 41.5);
    check("regions: tapping again takes it back", (await pressedIds()).join() === "r1");
    await page.click(chip("r2"));
    check("regions: the buttons do the same, in step with the drawing", (await pressedIds()).join() === "r1,r2");
    check("regions: Check is on once something is marked", !(await checkDisabled()));
    const result = await commit(3);
    check("regions: A and B is graded wrong", /Not quite/.test(result), result);
    const sent = await page.evaluate(() => window.__answers[window.__answers.length - 1]);
    check("regions: the answer goes as graph.marks", JSON.stringify(sent.graph) === JSON.stringify({ marks: ["r1", "r2"] }) && sent.text === undefined, JSON.stringify(sent));
    await page.waitForSelector('[data-testid="figure"][data-revealed="1"]');
    check("regions reveal: the right area marked right, the wrong pick set apart", (await count(`${chip("r1")}.is-right`)) === 1 && (await count(`${chip("r2")}.is-wrong`)) === 1 && /your answer, right/.test(await text(chip("r1"))) && /your answer/.test(await text(chip("r2"))));
    check("regions reveal: the buttons no longer change anything", await page.locator(chip("r3")).isDisabled());
    check("regions reveal: the solution", /triangle under demand/.test(await text(".item-answer")));
    await shot("graph-2-regions-reveal");
    await next();
  });

  // ---------------------------------------------------------------- point
  await step("point: a tap near the point, a button, the right one", async () => {
    await waitItem(5602);
    await page.waitForSelector(`${canvas}[data-plot]`);
    await keyAbsent("point", /curves cross: \$|the point \*\*B/i);
    await tapAt(30, 40, 12, -10); // a finger's width off the point
    check("point: a tap near a marked point chooses it", (await pressedIds()).join() === "p2", (await pressedIds()).join());
    await page.click(chip("p1"));
    check("point: one point at a time", (await pressedIds()).join() === "p1");
    await tapAt(5, 10); // far from any point: nothing changes
    check("point: a tap far from every point changes nothing", (await pressedIds()).join() === "p1");
    await tapAt(30, 40);
    await shot("graph-3-point-selected");
    const result = await commit();
    check("point: graded right", /Correct/.test(result), result);
    check("point reveal: the right point marked", (await count(`${chip("p2")}.is-right`)) === 1 && (await count(".fig-chip.is-wrong")) === 0);
    await next();
  });

  // ---------------------------------------------------------------- curve
  await step("curve: tap a curve, then the other with its button", async () => {
    await waitItem(5603);
    await page.waitForSelector(`${canvas}[data-plot]`);
    await keyAbsent("curve", /flatter curve is the more elastic/i);
    await tapAt(60, 5, 0, 6); // near Demand B
    check("curve: a tap near a curve chooses it", (await pressedIds()).join() === "c2", (await pressedIds()).join());
    await shot("graph-4-curve-selected");
    await page.click(chip("c1"));
    check("curve: the button chooses the other", (await pressedIds()).join() === "c1");
    const result = await commit();
    check("curve: graded right", /Correct/.test(result), result);
    await next();
  });

  // ---------------------------------------------------------------- shift
  await step("shift: the curve that moves, and which way", async () => {
    await waitItem(5604);
    await page.waitForSelector(`${canvas}[data-plot]`);
    await keyAbsent("shift", /supply moves left/i);
    check("shift: the served figure has no moved curve", !/before/i.test(await text('[data-testid="figure"]')) && !/before/.test(await page.getAttribute(canvas, "aria-label")));
    await page.locator(".item-answer .conf-btn").nth(1).click();
    await page.click(chip("s"));
    check("shift: a curve alone is not enough", await checkDisabled());
    await page.click('.fig-chip[data-direction="left"]');
    check("shift: curve and direction, then Check", !(await checkDisabled()) && (await page.getAttribute('.fig-chip[data-direction="left"]', "aria-pressed")) === "true");
    await tapAt(10, 80, 0, 0); // on demand (P = 100 - 2Q)
    check("shift: a tap on the drawing changes the curve, keeps the direction", (await pressedIds()).join() === "d" && (await page.getAttribute('.fig-chip[data-direction="left"]', "aria-pressed")) === "true", (await pressedIds()).join());
    await page.click(chip("s"));
    await shot("graph-5-shift-selected");
    const result = await commit();
    check("shift: graded right", /Correct/.test(result), result);
    const sent = await page.evaluate(() => window.__answers[window.__answers.length - 1]);
    check("shift: sent as curve and direction", sent.graph.curve === "s" && sent.graph.direction === "left", JSON.stringify(sent.graph));
    check("shift reveal: the figure afterwards, with the old curve dashed", /Supply \(before\)/.test(await text(".figure-legend")) && /New equilibrium/.test(await page.getAttribute(canvas, "aria-label")));
    check("shift reveal: says what moved", /Supply moves to the left/.test(await text('[data-testid="figure-note"]')), await text('[data-testid="figure-note"]'));
    await shot("graph-6-shift-reveal");
    await next();
  });

  // ---------------------------------------------------------------- place
  await step("place: a tap puts the point, the boxes move it", async () => {
    await waitItem(5605);
    await page.waitForSelector(`${canvas}[data-plot]`);
    await keyAbsent("place", /Set the two prices equal/i);
    check("place: the target is not in the served figure", !/Equilibrium/.test(await page.getAttribute(canvas, "aria-label")) && /No point placed yet/.test(await text('[data-testid="figure-readout"]')));
    await tapAt(12, 80);
    const x = await page.inputValue('[data-testid="place-x"]');
    const y = await page.inputValue('[data-testid="place-y"]');
    check("place: a tap fills both boxes, rounded to the axis", x === "12" && y === "80", `${x}, ${y}`);
    check("place: the point is read back in words", /Your point: Quantity \(units\) 12, Price \(dollars\) 80/.test(await text('[data-testid="figure-readout"]')), await text('[data-testid="figure-readout"]'));
    // a drag moves it
    await page.locator(canvas).evaluate((e) => e.scrollIntoView({ block: "center" }));
    const el = await page.locator(canvas).boundingBox();
    const plot = JSON.parse(await page.getAttribute(canvas, "data-plot"));
    const toPx = (qx, qy) => [el.x + plot.l + (qx / 50) * plot.w, el.y + plot.t + (1 - qy / 100) * plot.h];
    await page.mouse.move(...toPx(12, 80));
    await page.mouse.down();
    await page.mouse.move(...toPx(20, 60), { steps: 4 });
    await page.mouse.move(...toPx(29, 41), { steps: 4 });
    await page.mouse.up();
    const dragged = [Number(await page.inputValue('[data-testid="place-x"]')), Number(await page.inputValue('[data-testid="place-y"]'))];
    check("place: a drag moves the point", Math.abs(dragged[0] - 29) <= 1 && Math.abs(dragged[1] - 41) <= 2, dragged.join(", "));
    await page.fill('[data-testid="place-x"]', "31.5");
    await page.fill('[data-testid="place-y"]', "41");
    check("place: typing moves it too", /Quantity \(units\) 31\.5, Price \(dollars\) 41/.test(await text('[data-testid="figure-readout"]')), await text('[data-testid="figure-readout"]'));
    await shot("graph-7-place");
    const result = await commit();
    check("place: within 6% of the plot is right", /Correct/.test(result), result);
    const sent = await page.evaluate(() => window.__answers[window.__answers.length - 1]);
    check("place: sent in the figure's units", sent.graph.x === 31.5 && sent.graph.y === 41, JSON.stringify(sent.graph));
    check("place reveal: where it belongs, and the figure with the point", /Where it belongs: Quantity \(units\) 30, Price \(dollars\) 40/.test(await text('[data-testid="figure-readout"]')) && /Equilibrium/.test(await page.getAttribute(canvas, "aria-label")));
    await shot("graph-8-place-reveal");
    await next();
  });

  // ---------------------------------------------------------------- a numeric item with a figure
  await step("a numeric question with a drawing", async () => {
    await waitItem(5606);
    await page.waitForSelector(`.item-prompt ${canvas}[data-plot]`);
    check("the figure is under the setup, drawn only", (await count('.item-prompt [data-figure-mode="static"]')) === 1 && (await count('.item-prompt [data-testid="figure-chips"]')) === 0);
    check("no values stated: no table, no numbers beside the drawing", (await count('.item-prompt [data-testid="figure"] table')) === 0 && !/\d/.test((await text('.item-prompt [data-testid="figure"]')).replace(/\(units\)|\(dollars\)/g, "")), await text('.item-prompt [data-testid="figure"]'));
    await shot("graph-9-numeric-figure");
    await fillAnswer(page, ".input-answer", "375");
    const result = await commit();
    check("numeric with a figure: graded as any number", /Correct/.test(result) && /exact 375/.test(result), result);
    await next("Finish practice");
    await page.waitForSelector('[data-testid="mission-case"]');
  });

  // ---------------------------------------------------------------- unseen test
  await step("unseen test: a graph answer is sent, nothing is revealed", async () => {
    await page.goto(BASE + "/tests/1");
    await page.click("text=Start early…");
    await page.click("text=Start early anyway");
    await page.waitForSelector(".test-item");
    check("test: five questions, the last on a figure", (await count(".test-item")) === 5 && (await count(".test-item [data-figure-mode='regions']")) === 1);
    await page.evaluate(() => {
      const api = window.__marginMock;
      const submit = api.submitTest;
      api.submitTest = (id, body) => {
        window.__submitted = body;
        return submit(id, body);
      };
    });
    const item = page.locator(".test-item").nth(4);
    await item.locator(chip("r1")).click();
    await tapAt(6, 28); // inside C: the only figure on the page
    check("test: the drawing and the buttons work here too", (await pressedIds()).join() === "r1,r3", (await pressedIds()).join());
    await item.locator(".conf-btn").nth(1).click();
    await shot("graph-10-test");
    await clickText("Submit test");
    await page.click("text=Submit anyway");
    await page.waitForSelector('[data-testid="test-score"]');
    const sent = await page.evaluate(() => window.__submitted.answers.find((a) => a.item_id === 2005));
    check("test: the graph answer goes with the others", JSON.stringify(sent.graph) === JSON.stringify({ marks: ["r1", "r3"] }), JSON.stringify(sent));
    check("test: scored, no solutions, no key", (await count('.block-label:has-text("Solution")')) === 0 && (await count(".fig-chip.is-right")) === 0 && /20%/.test(await text('[data-testid="test-score"]')), await text('[data-testid="test-score"]'));
  });

  // ---------------------------------------------------------------- placement quiz
  await step("placement quiz: a graph question, answered without feedback", async () => {
    await page.goto(BASE + "/books/1/diagnostic");
    await clickText("Begin");
    await page.evaluate(() => {
      const api = window.__marginMock;
      const answer = api.diagnosticAnswer;
      window.__diag = [];
      api.diagnosticAnswer = (id, body) => {
        window.__diag.push(body);
        return answer(id, body);
      };
    });
    for (let i = 0; i < 3; i++) {
      await page.waitForSelector("[data-diagnostic-item]");
      const id = await page.getAttribute("[data-diagnostic-item]", "data-diagnostic-item");
      if (id === "3007") break;
      if (await page.locator(".choice").count()) await page.click(".choice >> nth=1");
      else await fillAnswer(page, ".input-answer", "16/52");
      await page.locator(".conf-btn").nth(2).click();
      await clickText("Submit");
      await page.waitForFunction((prev) => !document.querySelector(`[data-diagnostic-item='${prev}']`), id);
    }
    await page.waitForSelector("[data-diagnostic-item='3007']");
    await page.waitForSelector(`${canvas}[data-plot]`);
    check("placement: Submit waits for a mark", await page.locator('button:has-text("Submit")').isDisabled());
    await tapAt(30, 40, -8, 8);
    await page.locator(".conf-btn").nth(1).click();
    await shot("graph-11-placement");
    await clickText("Submit");
    await page.waitForFunction(() => !document.querySelector("[data-diagnostic-item='3007']"));
    const sent = await page.evaluate(() => window.__diag[window.__diag.length - 1]);
    check("placement: the point is sent as graph.marks", sent.item_id === 3007 && JSON.stringify(sent.graph) === JSON.stringify({ marks: ["p2"] }), JSON.stringify(sent));
    check("placement: no right or wrong shown", (await page.locator("text=/Correct|Not quite/").count()) === 0 && (await count(".fig-chip.is-right")) === 0);
  });

  // ---------------------------------------------------------------- the question check
  await step("question check: the figure with the key marked", async () => {
    await page.goto(BASE + "/audit");
    await page.waitForSelector("[data-audit-item]");
    for (let i = 0; i < 16 && (await page.getAttribute("[data-audit-item]", "data-audit-item")) !== "5601"; i++) {
      const cur = await page.getAttribute("[data-audit-item]", "data-audit-item");
      await page.keyboard.press("c");
      await page.waitForFunction((c) => document.querySelector("[data-audit-item]")?.getAttribute("data-audit-item") !== c, cur, { timeout: 8000 });
    }
    check("audit: reached the graph item", (await page.getAttribute("[data-audit-item]", "data-audit-item")) === "5601");
    await page.waitForSelector(`${canvas}[data-plot]`);
    check("audit: the right area is marked, nothing can be changed", (await count(`${chip("r1")}.is-right`)) === 1 && (await count(".fig-chip.is-wrong")) === 0 && (await page.locator(chip("r2")).isDisabled()));
    check("audit: the figure code is offered", /Figure code/.test(await text("[data-audit-item]")));
    await shot("graph-12-audit");
    await page.keyboard.press("c");
    await page.waitForSelector("[data-audit-item='5605']");
    check("audit: a place question shows where the point belongs", /Where it belongs: Quantity \(units\) 30, Price \(dollars\) 40/.test(await text('[data-testid="figure-readout"]')), await text('[data-testid="figure-readout"]'));
  });

  await t.finish("graph questions");
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
