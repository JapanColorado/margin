// The calculator (calc/Panel.tsx, after Study Reader's), against the MOCK build (see run.cjs):
// opened from an item of a sealed test, the level each item allows, typing in its MathLive field,
// results with their decimal / fraction switch and thousands separators (thin spaces in the typed
// line, gaps in both math fields as typed), Greek letters typed by name, functions with their
// derivative and plot, solutions to click, ↑ for earlier lines, the history kept per book, the
// formulas of a question taken over in one click, a result put into the answer box, and the answer box (a MathLive field too) reading
// expressions. Screenshots into e2e/shots/. Exits non-zero on a
// failed check, a layout problem (see lib.cjs) or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open, fillAnswer, answerOf } = require("./lib.cjs");

(async () => {
  const t = await open();
  const { page, BASE, VIEW, check, text, count, shot, step } = t;
  const calc = '[data-testid="calculator"]';
  const field = `${calc} math-field`;
  const rows = () => page.locator(`${calc} [data-testid="calc-row"]`);
  const lastRow = () => rows().last();
  const lastResult = async () => (await lastRow().locator('[data-testid="calc-out"]').getAttribute("data-result")) || "";
  /** The TeX a KaTeX rendering was made from. */
  const tex = async (loc) => ((await loc.locator("annotation").first().textContent()) || "").trim();
  const preview = async () => text(`${calc} [data-testid="calc-preview"]`);
  const refused = async () => ((await page.locator(`${calc} .calc-preview.is-bad`).count()) ? preview() : "");
  /** Focus a math field and wait until it has the focus: MathLive takes it a moment later, and
   * keys pressed before then go to whatever had it. */
  const focus = async (loc, click = false) => {
    if (click) await loc.click();
    else await loc.evaluate((el) => el.focus());
    await loc.evaluate((el) => new Promise((resolve) => {
      const done = () => (document.activeElement === el ? resolve() : requestAnimationFrame(done));
      done();
    }));
  };
  /** Put LaTeX in the calculator's field as if typed, and press Enter. */
  const enter = async (latex) => {
    const before = await rows().count();
    await page.locator(field).evaluate((el, v) => {
      el.value = v;
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    }, latex);
    await focus(page.locator(field));
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      ([sel, n]) => document.querySelectorAll(sel).length > n || !!document.querySelector('[data-testid="calculator"] .calc-preview.is-bad'),
      [`${calc} [data-testid="calc-row"]`, before],
    );
  };
  /** A math field's digits as drawn, with ␣ where a digit group starts (calc/mathlive.ts, groupDigits). */
  const gaps = (loc) => loc.evaluate((el) => [...el.shadowRoot.querySelectorAll("[data-atom-id]")].filter((e) => !e.childElementCount && e.textContent).map((e) => (e.style.paddingLeft ? "␣" : "") + e.textContent).join(""));
  /** `gaps` once it is `want`, or as it is after 3 s: MathLive redraws a moment after its value is set. */
  const gapsBecome = async (loc, want) => {
    const until = Date.now() + 3000;
    let got = await gaps(loc);
    while (!want.includes(got) && Date.now() < until) {
      await page.waitForTimeout(50);
      got = await gaps(loc);
    }
    return got;
  };
  const fieldValue = () => page.locator(field).evaluate((el) => el.value);
  // MathLive's own keyboard comes up on a phone while its field has focus, over the lower part of
  // the page: put it away before tapping the page, as a thumb would by tapping elsewhere. A tap
  // takes the focus from the element inside the field that holds it, and so does this: the
  // field's own blur() would leave MathLive believing it still had the focus, and its keyboard
  // would put the focus back and come back up 300 ms after going.
  const away = async () => {
    await page.evaluate(() => {
      let el = document.activeElement;
      while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
      if (el && el.blur) el.blur();
    });
    const gone = () => page.waitForFunction(() => !window.mathVirtualKeyboard || !window.mathVirtualKeyboard.visible, null, { timeout: 5000 });
    await gone();
  };
  // On a phone the open sheet covers the lower part of the page: bring the second item's button
  // up beside it.
  const second = async () => {
    await away();
    const button = page.locator('.test-item [data-testid="calc-button"]').nth(1);
    await button.evaluate((el) => window.scrollBy(0, el.getBoundingClientRect().top - 140));
    await button.click();
  };

  await step("a sealed test offers the calculator", async () => {
    await page.goto(BASE + "/tests/2");
    await page.click("text=Start early…");
    await page.click("text=Start early anyway");
    await page.waitForSelector(".test-item");
    check("each item has its button", (await count('.test-item [data-testid="calc-button"]')) === 2, `${await count('.test-item [data-testid="calc-button"]')} buttons`);
    check("levels come from the items", (await page.locator(".test-item .item-prompt").nth(0).getAttribute("data-calculator")) === "arithmetic" && (await page.locator(".test-item .item-prompt").nth(1).getAttribute("data-calculator")) === "full");
    check("the panel is not loaded until asked for", (await count(calc)) === 0);
    await page.waitForSelector(".test-item math-field.input-answer");
    check("the answer boxes are math fields", (await count(".test-item math-field.input-answer")) === 2);
  });

  await step("arithmetic only", async () => {
    await page.locator('.test-item [data-testid="calc-button"]').nth(0).click();
    await page.waitForSelector(field);
    check("says what is left out", /Arithmetic only/.test(await text(`${calc} .calc-head`)));
    check("an empty history says how to type", /for a fraction/.test(await text(`${calc} .calc-empty`)));
    // Typed key by key: / makes a stacked fraction, Enter works it out.
    await focus(page.locator(field), true);
    await page.keyboard.type("15/36");
    await page.waitForFunction(() => /0\.416666666667/.test(document.querySelector('[data-testid="calc-preview"]')?.textContent || "")).catch(() => undefined);
    check("the result shows while typing", /0\.416666666667/.test(await preview()), await preview());
    await page.keyboard.press("Enter");
    await page.waitForFunction((sel) => document.querySelectorAll(sel).length === 1, `${calc} [data-testid="calc-row"]`);
    check("typing made a fraction", (await tex(lastRow().locator(".calc-expr"))) === "\\frac{15}{36}", await tex(lastRow().locator(".calc-expr")));
    check("an exact result", (await lastResult()) === "0.416666666667", await lastResult());
    check("the input is cleared", (await fieldValue()) === "");
    await lastRow().locator('[data-testid="calc-toggle"]').click();
    check("the switch shows it as a fraction", (await tex(lastRow().locator(".calc-value"))) === "=\\frac{5}{12}", await tex(lastRow().locator(".calc-value")));
    await enter("f(x)=x^3+2x");
    check("a function can be defined", (await lastRow().getAttribute("data-kind")) === "function");
    check("its plot is drawn", (await lastRow().locator('[data-testid="calc-plot"] canvas').count()) === 1);
    check("no derivative on this question", (await lastRow().locator('[data-testid="calc-derivative"]').count()) === 0);
    await enter("f(2)");
    check("and used", (await lastResult()) === "12", await lastResult());
    await enter("f^{\\prime}(2)");
    check("derivatives are refused", /switched off for this question/.test(await refused()), await refused());
    await enter("\\operatorname{solve}(x^2=2,x)");
    check("solving is refused", /switched off for this question/.test(await refused()), await refused());
    await enter("\\sum_{n=1}^{10}n");
    check("sums are refused", /switched off for this question/.test(await refused()), await refused());
    await enter("12345\\cdot10");
    check("thousands separators as Desmos shows them", (await tex(lastRow().locator(".calc-value"))) === "=123{,}450", await tex(lastRow().locator(".calc-value")));
    check("the typed line grouped with a thin space, not a comma", (await tex(lastRow().locator(".calc-expr"))) === "12\\,345\\cdot10", await tex(lastRow().locator(".calc-expr")));
    await page.locator(field).evaluate((el) => {
      el.value = "1234567.891234+1234+x_{12345}";
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    });
    const drawn = await gapsBecome(page.locator(field), ["1␣234␣567.891234+1234+x12345"]);
    check("the input spaces long numbers as they are typed, not its value", drawn === "1␣234␣567.891234+1234+x12345" && (await fieldValue()) === "1234567.891234+1234+x_{12345}", drawn);
    await enter("\\frac{15}{36}");
    await page.locator(field).evaluate((el) => {
      el.value = "";
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    });
    await shot("calculator-1-arithmetic", false);
    await away();
    await page.click('[data-testid="calc-use"]');
    check("a result goes into that item's answer box", (await answerOf(page, page.locator(".test-item .input-answer").nth(0))) === "0.416666666667", await answerOf(page, page.locator(".test-item .input-answer").nth(0)));
  });

  await step("the full calculator", async () => {
    await second();
    await page.waitForFunction(() => document.querySelector('[data-testid="calculator"]')?.getAttribute("data-level") === "full");
    check("the book's history came along", (await rows().count()) === 5, `${await rows().count()} rows`);
    await enter("a=0.4");
    await enter("b=0.5");
    await enter("a+b-ab");
    check("variables, and ab is a times b", (await lastResult()) === "0.7", await lastResult());
    await away();
    await page.click('[data-testid="calc-use"]');
    check("the result goes into the second answer box", (await answerOf(page, page.locator(".test-item .input-answer").nth(1))) === "0.7");
    await enter("f^{\\prime}(2)");
    check("a derivative", (await lastResult()) === "14", await lastResult());
    await enter("f^{\\prime\\prime}(x)");
    check("a formula when the variable has no value", (await lastRow().getAttribute("data-kind")) === "formula" && /6/.test(await lastResult()), await lastResult());
    await enter("g(x)=\\sin(x)x^2");
    check("a definition shows its derivative", /\\cos/.test(await tex(lastRow().locator('[data-testid="calc-derivative"]'))), await tex(lastRow().locator('[data-testid="calc-derivative"]')));
    await enter("\\operatorname{solve}(x^2=2,x)");
    check("an equation solved", /-1\.41421356237/.test(await lastResult()) && /1\.41421356237/.test(await lastResult()), await lastResult());
    await lastRow().locator(".calc-root").nth(1).click();
    check("a solution goes into the input when clicked", (await fieldValue()) === "1.41421356237", await fieldValue());
    await enter("\\int_{-\\infty}^{\\infty}e^{-t^2}dt");
    check("an integral", (await lastResult()) === "1.77245385091", await lastResult());
    await enter("\\sum_{n=1}^{100}n^2");
    check("a sum", (await lastResult()) === "338350", await lastResult());
    // Greek letters, typed by name, are names of one letter: \lambda\theta is λ·θ.
    await page.locator(field).evaluate((el) => {
      el.value = "";
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    });
    await focus(page.locator(field));
    const before = await rows().count();
    await page.keyboard.type("lambda=0.5");
    check("typing lambda gives λ", (await fieldValue()) === "\\lambda=0.5", await fieldValue());
    await page.keyboard.press("Enter");
    await page.waitForFunction(([sel, n]) => document.querySelectorAll(sel).length > n, [`${calc} [data-testid="calc-row"]`, before]);
    await page.keyboard.type("theta");
    check("and theta θ, not t·h·η", (await fieldValue()) === "\\theta", await fieldValue());
    await enter("\\theta=3");
    await enter("2\\lambda\\theta");
    check("Greek letters hold values, side by side a product", (await lastResult()) === "3", await lastResult());
    await enter("h(\\mu)=\\mu^2\\lambda");
    check("a function of a Greek letter, with its derivative", /\\mu/.test(await tex(lastRow().locator('[data-testid="calc-derivative"]'))), await tex(lastRow().locator('[data-testid="calc-derivative"]')));
    await enter("\\sin(30)");
    check("radians by default", (await lastResult()) === "-0.988031624093", await lastResult());
    await page.click(`${calc} button:has-text("RAD")`);
    await enter("\\sin(30)");
    check("degrees on request", (await lastResult()) === "0.5", await lastResult());
    await page.click(`${calc} button:has-text("DEG")`);
    await enter("2m");
    check("an unknown name is named", /Unknown name 'm'/.test(await refused()), await refused());
    await page.locator(field).evaluate((el) => {
      el.value = "\\frac{\\sqrt{a^2+b^2}}{2}";
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    });
    check("the result is typeset as it is typed", (await count(`${calc} [data-testid="calc-preview"] .katex`)) >= 1, await preview());
    await away();
    await shot("calculator-2-full", false);
    if (VIEW === "phone") {
      // The sheet follows MathLive's keyboard down once it has gone.
      await page.waitForFunction(() => Math.round(document.querySelector('[data-testid="calculator"]').getBoundingClientRect().bottom) === window.innerHeight, null, { timeout: 10000 }).catch(() => undefined);
      const box = await page.locator(calc).boundingBox();
      check("phone: a sheet across the bottom", box.x === 0 && Math.round(box.width) === 390 && Math.round(box.y + box.height) === 844, JSON.stringify(box));
      const small = await page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="calculator"] button')).filter((b) => b.getBoundingClientRect().height > 0 && b.getBoundingClientRect().height < 39.5).map((b) => `${b.className} ${Math.round(b.getBoundingClientRect().height)}px`));
      check("phone: every button at least 40px", small.length === 0, small.join(" | "));
      await focus(page.locator(field), true);
      await page.waitForFunction(() => window.mathVirtualKeyboard && window.mathVirtualKeyboard.visible);
      await page.waitForTimeout(400);
      const kb = await page.evaluate(() => window.mathVirtualKeyboard.boundingRect.top);
      const sheet = await page.locator(calc).boundingBox();
      check("phone: MathLive's keyboard comes up, and the sheet stays above it", Math.round(sheet.y + sheet.height) <= Math.round(kb) + 1, `sheet ends at ${Math.round(sheet.y + sheet.height)}, keyboard starts at ${Math.round(kb)}`);
      await shot("calculator-2b-keyboard", false);
    }
    // Escape clears what is typed, then closes.
    await page.locator(field).evaluate((el) => {
      el.value = "2+2";
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    });
    await focus(page.locator(field));
    await page.keyboard.press("Escape");
    check("Escape clears the input first", (await fieldValue()) === "" && (await count(calc)) === 1);
    await page.keyboard.press("Escape");
    check("then closes it", (await count(calc)) === 0);
  });

  await step("↑ and the history", async () => {
    await second();
    await page.waitForSelector(field);
    const n = await rows().count();
    check("history is kept", n >= 14, `${n} rows`);
    await focus(page.locator(field), true);
    await page.keyboard.press("ArrowUp");
    check("↑ brings back the last line", (await fieldValue()) === "2m" || (await fieldValue()) === "\\sin(30)", await fieldValue());
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    check("↓ goes back to what was typed", (await fieldValue()) === "", await fieldValue());
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("margin.calc.history.1") || "[]").length);
    check("kept for the book in the browser", stored === n, `${stored} saved`);
    await rows().nth(0).click({ button: "right" });
    await page.waitForSelector(`${calc} [data-testid="calc-menu"]`);
    check("a row has a menu", /Copy result/.test(await text(`${calc} [data-testid="calc-menu"]`)) && /Delete/.test(await text(`${calc} [data-testid="calc-menu"]`)));
    await page.click(`${calc} [data-testid="calc-menu"] button:has-text("Delete")`);
    check("Delete takes the row out", (await rows().count()) === n - 1);
    await away();
    await page.click(`${calc} button[aria-label="Clear the history"]`);
    check("Clear empties it", (await rows().count()) === 0);
    await enter("b");
    check("and forgets the variables", /Unknown name 'b'/.test(await refused()), await refused());
    check("the test is still open", (await count('[data-testid="test-score"]')) === 0);
    await away();
    await page.click(`${calc} button[aria-label="Close the calculator"]`);
  });

  await step("a formula in the question goes to the calculator in one click", async () => {
    const item = page.locator(".test-item").nth(1);
    await page.waitForFunction(() => document.querySelectorAll(".test-item")[1].querySelectorAll('[data-testid="calc-import"]').length === 2);
    check("only formulas the calculator can read get a button", (await count('.test-item [data-testid="calc-import"]')) === 2, `${await count('.test-item [data-testid="calc-import"]')} buttons`);
    check("the button says what it does", (await item.locator('[data-testid="calc-import"]').nth(0).getAttribute("aria-label")) === "Define a in the calculator");
    await item.locator('[data-testid="calc-import"]').nth(0).click();
    await page.waitForFunction((sel) => document.querySelectorAll(sel).length === 1, `${calc} [data-testid="calc-row"]`);
    check("it opens the calculator with the value defined", (await lastResult()) === "0.4" && (await page.locator(calc).getAttribute("data-level")) === "full", await lastResult());
    await page.locator(field).evaluate((el) => {
      el.value = "1-";
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    });
    await away();
    const b = item.locator('[data-testid="calc-import"]').nth(1);
    await b.evaluate((el) => window.scrollBy(0, el.getBoundingClientRect().top - 140));
    await b.click();
    await page.waitForFunction((sel) => document.querySelectorAll(sel).length === 2, `${calc} [data-testid="calc-row"]`);
    check("a second one is added, and what was being typed stays", (await lastResult()) === "0.5" && (await fieldValue()) === "1-", `${await lastResult()} | ${await fieldValue()}`);
    await enter("ab");
    check("both are variables", (await lastResult()) === "0.2", await lastResult());
    await shot("calculator-4-import", false);
    await away();
    await page.click(`${calc} button[aria-label="Close the calculator"]`);
  });

  await step("the answer box reads expressions", async () => {
    const inputs = page.locator(".test-item .input-answer");
    await fillAnswer(page, inputs.nth(0), "-12345.6789");
    const answerDrawn = await gapsBecome(inputs.nth(0), ["−12␣345.6789", "-12␣345.6789"]);
    check("the answer box spaces long numbers too", ["−12␣345.6789", "-12␣345.6789"].includes(answerDrawn), answerDrawn);
    await fillAnswer(page, inputs.nth(0), "\\frac{\\operatorname{comb}\\left(6,2\\right)}{6^2}");
    await page.locator(".test-item").nth(0).locator(".conf-btn").nth(2).click();
    if (VIEW === "desktop") {
      // Typed: exp and ln turn into functions, ( makes a pair of brackets.
      await focus(inputs.nth(1), true);
      await page.keyboard.press("Control+a");
      await page.keyboard.type("1-exp(ln(0.6)+ln(0.5))");
      check("typed into the answer box", /\\exp/.test(await answerOf(page, inputs.nth(1))), await answerOf(page, inputs.nth(1)));
    } else await fillAnswer(page, inputs.nth(1), "1-\\exp\\left(\\ln(0.6)+\\ln(0.5)\\right)");
    await page.locator(".test-item").nth(1).locator(".conf-btn").nth(2).click();
    await shot("calculator-5-answers", false);
    await page.click("text=Submit test");
    await page.waitForSelector('[data-testid="test-score"]');
    check("both expressions are graded right", /2\s*\/\s*2|100/.test(await text('[data-testid="test-score"]')), await text('[data-testid="test-score"]'));
    check("no calculator once the test is handed in", (await count('[data-testid="calc-button"]')) === 0 || (await count(calc)) === 0);
    await shot("calculator-3-graded", false);
  });

  await t.finish("calculator");
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
