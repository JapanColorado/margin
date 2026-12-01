// The calculator, against the MOCK build (see run.cjs): opened from an item of a sealed test,
// the level each item allows, the givens taken from the question, a result put into the answer
// box, and the answer box's own reading of functions. Screenshots into e2e/shots/. Exits
// non-zero on a failed check, a layout problem (see lib.cjs) or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open } = require("./lib.cjs");

(async () => {
  const t = await open();
  const { page, BASE, VIEW, check, text, count, shot, step } = t;
  const calc = '[data-testid="calculator"]';
  const outs = () => page.locator(`${calc} [data-testid="calc-out"]`);
  const lastOut = async () => ((await outs().last().textContent()) || "").replace(/\s+/g, " ").trim();
  const enter = async (line) => {
    const before = await outs().count();
    await page.fill(`${calc} .calc-input`, line);
    await page.keyboard.press("Enter");
    await page.waitForFunction(([sel, n]) => document.querySelectorAll(sel).length > n || !!document.querySelector('[data-testid="calculator"] .calc-preview.is-bad'), [`${calc} [data-testid="calc-out"]`, before]);
  };
  const refused = async () => text(`${calc} .calc-preview`);
  // On a phone the open sheet covers the lower part of the page: bring the second item's button
  // up beside it, as a thumb would.
  const second = async () => {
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
  });

  await step("arithmetic only", async () => {
    await page.locator('.test-item [data-testid="calc-button"]').nth(0).click();
    await page.waitForSelector(calc);
    check("says what is left out", /Arithmetic only/.test(await text(`${calc} .calc-head`)));
    check("no symbolic keys", (await count(`${calc} .calc-key`)) === 6, `${await count(`${calc} .calc-key`)} keys`);
    await enter("15/36");
    check("a fraction keeps its exact form", /0\.416666666667/.test(await lastOut()) && /5\/12/.test(await lastOut()), await lastOut());
    await enter("f(x) = x^3 + 2x");
    check("a function can be defined", /f\(x\) is defined/.test(await lastOut()), await lastOut());
    await enter("f'(2)");
    check("derivatives are refused", /switched off for this question/.test(await refused()), await refused());
    await enter("solve(x^2 = 2, x)");
    check("solving is refused", /switched off for this question/.test(await refused()), await refused());
    await page.fill(`${calc} .calc-input`, "");
    await shot("calculator-1-arithmetic", false);
    await page.click('[data-testid="calc-use"]');
    check("a result goes into that item's answer box", (await page.locator(".test-item .input-answer").nth(0).inputValue()) === "0.416666666667", await page.locator(".test-item .input-answer").nth(0).inputValue());
  });

  await step("the full calculator, with the question's givens", async () => {
    await second();
    await page.waitForFunction(() => document.querySelector('[data-testid="calculator"]')?.getAttribute("data-level") === "full");
    check("givens offered", (await count(`${calc} [data-testid="calc-givens"] .calc-chip`)) === 2, `${await count(`${calc} [data-testid="calc-givens"] .calc-chip`)} chips`);
    const before = await outs().count();
    await page.locator(`${calc} [data-testid="calc-givens"] .calc-chip`).nth(0).click();
    await page.locator(`${calc} [data-testid="calc-givens"] .calc-chip`).nth(1).click();
    await page.waitForFunction(([sel, n]) => document.querySelectorAll(sel).length >= n + 2, [`${calc} [data-testid="calc-out"]`, before]);
    await enter("a + b - a b");
    check("givens are variables", /= 0\.7\b/.test(await lastOut()), await lastOut());
    await page.click('[data-testid="calc-use"]');
    check("the result goes into the second answer box", (await page.locator(".test-item .input-answer").nth(1).inputValue()) === "0.7");
    await enter("f'(2)");
    check("a derivative", /= 14\b/.test(await lastOut()), await lastOut());
    await enter("f''(x)");
    check("a formula when the variable has no value", (await outs().last().locator(".katex").count()) > 0);
    await enter("solve(x^2 = 2, x)");
    check("an equation solved", /-1\.41421356237/.test(await lastOut()) && /1\.41421356237/.test(await lastOut()), await lastOut());
    await enter("integral(exp(-t^2), t, -inf, inf)");
    check("an integral", /1\.77245385091/.test(await lastOut()), await lastOut());
    await enter("sin(30)");
    check("radians by default", /-0\.988031624093/.test(await lastOut()), await lastOut());
    await page.click(`${calc} button:has-text("RAD")`);
    await enter("sin(30)");
    check("degrees on request", /= 0\.5\b/.test(await lastOut()), await lastOut());
    await page.click(`${calc} button:has-text("DEG")`);
    await enter("2 m");
    check("an unset name is said to be unset", /m has no value yet/.test(await refused()), await refused());
    await page.fill(`${calc} .calc-input`, "sqrt(a^2 + b^2)/2");
    check("the line is typeset as it is typed", (await count(`${calc} .calc-preview .katex`)) === 1);
    await shot("calculator-2-full", false);
    if (VIEW === "phone") {
      const box = await page.locator(calc).boundingBox();
      check("phone: a sheet across the bottom", box.x === 0 && Math.round(box.width) === 390 && Math.round(box.y + box.height) === 844, JSON.stringify(box));
      const small = await page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="calculator"] button')).filter((b) => b.getBoundingClientRect().height < 39.5).map((b) => `${b.textContent} ${Math.round(b.getBoundingClientRect().height)}px`));
      check("phone: every key at least 40px", small.length === 0, small.join(" | "));
    }
    await page.keyboard.press("Escape");
    check("Escape closes it", (await count(calc)) === 0);
    await page.keyboard.press("Tab");
  });

  await step("typing in the calculator does not answer the page", async () => {
    await second();
    await page.waitForSelector(calc);
    check("history is kept", (await outs().count()) >= 8, `${await outs().count()} rows`);
    await page.click(`${calc} button:has-text("Clear")`);
    check("Clear empties it", (await outs().count()) === 0);
    await enter("b");
    check("and forgets the variables", /b has no value yet/.test(await refused()), await refused());
    check("the test is still open", (await count('[data-testid="test-score"]')) === 0);
    await page.click(`${calc} button:has-text("Close")`);
  });

  await step("a formula in the question goes to the calculator in one click", async () => {
    const item = page.locator(".test-item").nth(1);
    await page.waitForFunction(() => document.querySelectorAll(".test-item")[1].querySelectorAll('[data-testid="calc-import"]').length === 2);
    check("only formulas the calculator can read get a button", (await count('.test-item [data-testid="calc-import"]')) === 2, `${await count('.test-item [data-testid="calc-import"]')} buttons`);
    check("the button says what it does", (await item.locator('[data-testid="calc-import"]').nth(0).getAttribute("aria-label")) === "Use a in the calculator");
    await item.locator('[data-testid="calc-import"]').nth(0).click();
    await page.waitForFunction((sel) => document.querySelectorAll(sel).length === 1, `${calc} [data-testid="calc-out"]`);
    check("it opens the calculator with the value defined", /= 0\.4\b/.test(await lastOut()) && (await page.locator(calc).getAttribute("data-level")) === "full", await lastOut());
    await page.fill(`${calc} .calc-input`, "1 - ");
    const b = item.locator('[data-testid="calc-import"]').nth(1);
    await b.evaluate((el) => window.scrollBy(0, el.getBoundingClientRect().top - 140));
    await b.click();
    await page.waitForFunction((sel) => document.querySelectorAll(sel).length === 2, `${calc} [data-testid="calc-out"]`);
    check("a second one is added, and what was being typed stays", /= 0\.5\b/.test(await lastOut()) && (await page.inputValue(`${calc} .calc-input`)) === "1 - ", await lastOut());
    await enter("a b");
    check("both are variables", /= 0\.2\b/.test(await lastOut()), await lastOut());
    await shot("calculator-4-import", false);
    await page.click(`${calc} button:has-text("Close")`);
  });

  await step("the answer box reads functions", async () => {
    const inputs = page.locator(".test-item .input-answer");
    await inputs.nth(0).fill("comb(6, 2)/6^2");
    await page.locator(".test-item").nth(0).locator(".conf-btn").nth(2).click();
    await inputs.nth(1).fill("1 - exp(ln(0.6) + ln(0.5))");
    await page.locator(".test-item").nth(1).locator(".conf-btn").nth(2).click();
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
