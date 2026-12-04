// The setup guide and the starter textbooks against the MOCK build (see run.cjs): a deep link
// is left alone, a first visit to / goes to /welcome, the setup checks with the fix for a
// missing Claude sign-in, the starter shelf (licence and credit line on every card), importing a
// starter, skipping "About you", a plan for the chapters that are ready, the summary, and Today.
// Then the Library's folded shelf (a failed download and its retry), resuming a half-done
// guide, Back and focus, "Skip setup", the shelf of an empty library, and "Run the setup guide
// again" in Settings. Screenshots into e2e/shots/. Exits non-zero on a failed check, a layout
// problem (see lib.cjs) or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
//
// `?mockwelcome=new|started|0` switches the mock's guide (see src/api/mock_starters.ts). A full
// page load starts the mock afresh, so within a walk the script follows links and buttons.
const { open } = require("./lib.cjs");

(async () => {
  const t = await open();
  const { page, BASE, check, text, count, shot, step } = t;
  const path = () => new URL(page.url()).pathname;
  const at = (key) => page.waitForSelector(`.welcome[data-step="${key}"]`);
  const nav = (label) => page.locator(".welcome-nav button", { hasText: label });
  const guide = () => page.evaluate(() => window.__marginMock.onboarding());
  const focused = () => page.evaluate(() => document.activeElement?.tagName ?? "");
  const card = (slug) => `[data-starter="${slug}"]`;
  const PROB = "grinstead-snell-probability";
  const CALC = "openstax-calculus-1";
  const ECON = "openstax-microeconomics";

  // ---------------------------------------------------------------- the way in
  await step("a deep link is not taken away", async () => {
    await page.goto(BASE + "/settings?mockwelcome=new");
    await page.waitForSelector('[data-testid="guide-again"]');
    await page.waitForTimeout(500);
    check("still on /settings", path() === "/settings", path());
  });

  await step("a first visit to / goes to the guide", async () => {
    await page.goto(BASE + "/");
    await at("setup");
    check("on /welcome", path() === "/welcome", path());
    check("five steps, the first current", (await count(".welcome-steps li")) === 5 && /Setup/.test(await text('.welcome-steps li[aria-current="step"]')));
    check("step 1 of 5", /step 1 of 5/.test(await text(".welcome-head")));
    await page.waitForSelector('[data-testid="welcome-checks"] li');
    const claude = '[data-check="Claude Agent SDK"]';
    check("the failing sign-in is shown as failing", (await page.getAttribute(claude, "data-ok")) === "false");
    const fix = await text(`${claude} [data-testid="check-fix"]`);
    check("with the fix in plain words", /run claude/.test(fix) && /\/login/.test(fix) && /write or grade/.test(fix), fix);
    check("checks that pass have no fix", (await count('[data-ok="true"] [data-testid="check-fix"]')) === 0);
    check("starters can be studied right away", /starter textbook can be studied right away/.test(await text("main")) && /uses your Claude plan/.test(await text("main")));
    check("how it works, in four lines, linking to /help", (await count('[data-testid="welcome-how"] li')) === 4 && (await count('[data-testid="welcome-how"] a[href="/help"]')) === 1);
    check("no Back on the first step", (await nav("Back").count()) === 0);
    const g = await guide();
    check("the guide is recorded as started, at setup", g.started_at !== null && g.step === "setup" && g.completed_at === null, JSON.stringify(g));
    await shot("welcome-1-setup");
  });

  // ---------------------------------------------------------------- book
  let bookId = null;
  await step("book: the starter shelf", async () => {
    await nav("Continue").click();
    await at("book");
    check("the step's heading has the focus", (await focused()) === "H1", await focused());
    check("Continue waits for a book", await nav("Continue").isDisabled());
    await page.waitForSelector(`${card(PROB)}`);
    check("three starters", (await count("[data-starter]")) === 3);
    for (const slug of [PROB, CALC, ECON]) {
      const lic = await text(`${card(slug)} [data-testid="starter-licence"]`);
      check(`${slug}: licence and credit line shown`, /Licence/.test(lic) && /(CC BY|GNU)/.test(lic) && lic.length > 80, lic.slice(0, 90));
    }
    check("a licence links to its text", (await page.getAttribute(`${card(CALC)} [data-testid="starter-licence"] a >> nth=0`, "href")) === "https://creativecommons.org/licenses/by-nc-sa/4.0/");
    const built = await text(`${card(CALC)} .starter-built`);
    check("what is prebuilt, in plain words", /Chapters 1–2 are ready to study; 92 concepts mapped\./.test(built) && /131 checked questions/.test(await text(card(CALC))), built);
    check("a partly mapped book says so", /mapped in 5 of 8 chapters/.test(await text(`${card(ECON)} .starter-built`)) && /Chapter 3 is ready to study/.test(await text(`${card(ECON)} .starter-built`)));
    check("download size shown", /46 MB/.test(await text(card(CALC))) && /3\.4 MB/.test(await text(card(PROB))));
    check("the placement quiz is mentioned where there is one", /placement quiz/.test(await text(card(PROB))) && !/placement quiz/.test(await text(card(CALC))));
    check("upload your own is offered", (await count(".welcome .dropzone")) === 1);
    await shot("welcome-2-book");
  });

  await step("book: import a starter", async () => {
    await page.click(`${card(PROB)} button:has-text("Import")`);
    await page.waitForSelector(`${card(PROB)} .spinner`);
    check("busy while it downloads", /Downloading and importing… this can take a minute/.test(await text(`${card(PROB)} .spinner`)) && (await page.locator(`${card(PROB)} button:has-text("Importing")`).isDisabled()));
    await shot("welcome-3-importing", false);
    await page.waitForSelector(`${card(PROB)}[data-in-library="true"]`, { timeout: 8000 });
    check("chosen once imported", /Chosen/.test(await text(`${card(PROB)} .starter-head`)) && /Introduction to Probability/.test(await text('[data-testid="welcome-chosen"]')));
    check("the card says it was downloaded", /Downloaded and added/.test(await text(card(PROB))));
    check("Continue is enabled", !(await nav("Continue").isDisabled()));
    const g = await guide();
    bookId = g.book_id;
    check("the guide remembers the book", typeof bookId === "number", JSON.stringify(g));
    await shot("welcome-3-chosen");
  });

  // ---------------------------------------------------------------- interests
  await step("you: interests, optional, skipped", async () => {
    await nav("Continue").click();
    await at("you");
    await page.waitForSelector('[data-testid="welcome-interests"]');
    check("why it is asked", /Missions/.test(await text("main")));
    check("Settings is pointed to for later", (await count('main a[href="/settings"]')) === 1);
    check("no memory import here", !/Choose a file|\.zip/i.test(await text("main")));
    check("the save button moves on", /Save and continue/.test(await text('[data-testid="welcome-interests-save"]')));
    await shot("welcome-4-you");
    await nav("Skip for now").click();
  });

  // ---------------------------------------------------------------- plan
  await step("plan: the ready chapters, saved, forecast", async () => {
    await at("plan");
    await page.waitForSelector('[data-testid="chapter-pick"]');
    check("the goal starts with the chapters that are ready", (await page.locator('[data-testid="chapter-pick"] input:checked').count()) === 2 && /that are ready to study/.test(await text(".welcome-lead")));
    check("no forecast before saving", (await count('[data-testid="plan-result"]')) === 0);
    check("continuing unsaved says so", (await nav("Continue without saving").count()) === 1);
    check("no link away to Today here", (await page.locator("main a", { hasText: "Back to Today" }).count()) === 0);
    await page.fill('input[type="number"]', "30");
    await page.click('.days-pick button:has-text("4")');
    await page.click('button:has-text("Save plan")');
    await page.waitForSelector("text=Plan saved.");
    check("the forecast after saving", /study days? left/.test(await text('[data-testid="plan-forecast"]')), await text('[data-testid="plan-forecast"]'));
    check("Continue once saved", (await nav("Continue without saving").count()) === 0 && (await nav("Continue").count()) === 1);
    await shot("welcome-5-plan");
    await nav("Continue").click();
  });

  // ---------------------------------------------------------------- start
  await step("start: what is set up, and Today", async () => {
    await at("start");
    await page.waitForSelector('[data-testid="welcome-summary"] .plan-line');
    const sum = await text('[data-testid="welcome-summary"]');
    check("the summary", /Introduction to Probability/.test(sum) && /Chapters 1–2/.test(sum) && /30 min a day, 4 days a week, 2 chapters/.test(sum) && /Skipped/.test(sum), sum.slice(0, 220));
    check("placement quiz and map offered", (await count('.welcome-entries button:has-text("placement quiz")')) === 1 && (await count('.welcome-entries button:has-text("concept map")')) === 1);
    check("the phone, in a sentence, with Settings", /installed on your phone/.test(await text("main")) && (await count('main a[href="/settings"]')) === 1);
    check("no Skip setup on the last step", (await page.locator("button", { hasText: "Skip setup" }).count()) === 0);
    await shot("welcome-6-start");
    await page.click('button:has-text("Open Today")');
    await page.waitForURL(/\/today$/);
    await page.waitForSelector(`.book-row[data-book-id="${bookId}"] [data-testid="book-read"]`);
    check("Today, with the chosen book's line: Read and Practice", path() === "/today" && (await count(`.book-row[data-book-id="${bookId}"] [data-testid="book-play"]`)) === 1, path());
    const g = await guide();
    check("the guide is finished", g.completed_at !== null && g.show === false, JSON.stringify(g));
    check("something is ready to read", (await count('[data-testid="book-read"]')) === 1 && (await count('[data-testid="today-continue"]')) === 1);
    await shot("welcome-7-today");
  });

  // ---------------------------------------------------------------- the Library's shelf
  await step("library: the starters behind a button, a failed download and its retry", async () => {
    await page.click('.nav a:has-text("Library")');
    await page.waitForSelector("[data-book-id]");
    check("the imported book is in the library", (await count("[data-book-id]")) === 1 && /Introduction to Probability/.test(await text("[data-book-id]")));
    const more = '[data-testid="starter-more"]';
    check("with books in it, adding is a button", (await count(".dropzone")) === 0 && (await count('[data-testid="add-book"]')) === 1);
    await page.click('[data-testid="add-book"]');
    await page.waitForSelector(".dropzone");
    check("starters are not on the page: a button beside Choose file opens them", (await count(more)) === 0 && (await count('.dropzone [data-testid="choose-starter"]')) === 1 && (await count("main details.starter-more")) === 0);
    await page.click('[data-testid="choose-starter"]');
    await page.waitForSelector(more);
    check("counting the ones not imported", /2 not in your library yet/.test(await text(more)), (await text(more)).slice(0, 160));
    check("the imported one is not listed", (await count(`${more} [data-starter]`)) === 2 && (await count(`${more} ${card(PROB)}`)) === 0);
    await page.click(`${more} ${card(CALC)} button:has-text("Import")`);
    await page.waitForSelector(`${more} ${card(CALC)} [data-testid="starter-missing"]`, { timeout: 8000 });
    const miss = await text(`${more} ${card(CALC)}`);
    check("a missing PDF: page images unavailable, with the server's note", /pages of the book/.test(miss) && /unavailable/.test(miss) && /did not finish/.test(miss), miss.slice(0, 200));
    await page.waitForFunction(() => document.querySelectorAll("[data-book-id]").length === 2, null, { timeout: 5000 });
    check("in the library anyway, with Today", (await count(`${more} ${card(CALC)} a.btn:has-text("Study today")`)) === 1);
    await shot("library-starters-missing");
    await page.click(`${more} ${card(CALC)} button:has-text("Try the download again")`);
    await page.waitForSelector(`${more} ${card(CALC)} .starter-done`, { timeout: 8000 });
    check("the retry downloads it", (await count(`${more} ${card(CALC)} [data-testid="starter-missing"]`)) === 0 && /Downloaded/.test(await text(`${more} ${card(CALC)} .starter-done`)));
    await page.keyboard.press("Escape");
    check("still two books, and the starters close", (await count("[data-book-id]")) === 2 && (await count(more)) === 0);
  });

  // ---------------------------------------------------------------- resume, Back, skip
  await step("a half-done guide resumes, Back moves the focus, Skip setup ends it", async () => {
    await page.goto(BASE + "/?mockwelcome=started");
    await at("book");
    check("resumed at the step it was left at", path() === "/welcome" && /step 2 of 5/.test(await text(".welcome-head")));
    await page.waitForSelector('.welcome-own [role="radiogroup"], .welcome-own');
    check("books already in the library can be picked", /Odds & Ends/.test(await text(".welcome-own")));
    await page.locator(".welcome-own label.check-row", { hasText: "Odds & Ends" }).click();
    await page.waitForSelector('[data-testid="welcome-chosen"]');
    check("picked", /Odds & Ends/.test(await text('[data-testid="welcome-chosen"]')) && !(await nav("Continue").isDisabled()));
    check("and remembered", (await guide()).book_id === 1);
    await nav("Back").click();
    await at("setup");
    check("Back: the heading has the focus", (await focused()) === "H1");
    await page.click('button:has-text("Skip setup")');
    await page.waitForSelector("[data-book-id='1']");
    check("Skip setup goes to the Library", path() === "/");
    check("and ends the guide", (await guide()).completed_at !== null);
  });

  await step("an empty library offers the starters first", async () => {
    const more = '[data-testid="starter-more"]';
    await page.goto(BASE + "/?mockwelcome=new");
    await at("setup");
    await page.click('button:has-text("Skip setup")');
    await page.waitForSelector('[data-testid="choose-starter"]');
    check("no books; Choose starter is the main button", (await count("[data-book-id]")) === 0 && /btn-primary/.test(await page.getAttribute('[data-testid="choose-starter"]', "class")) && !/btn-primary/.test(await page.getAttribute('.dropzone button:has-text("Choose file")', "class")));
    await shot("library-empty");
    await page.click('[data-testid="choose-starter"]');
    await page.waitForSelector(`${more} [data-starter]`);
    check("three starters", (await count(`${more} [data-starter]`)) === 3);
    await page.click(`${more} ${card(ECON)} button:has-text("Import")`);
    await page.waitForSelector(`${more} ${card(ECON)}[data-in-library="true"]`, { timeout: 8000 });
    check("the shelf stays, the card says so", (await count(`${more} [data-starter]`)) === 3 && (await count(`${card(ECON)} a.btn:has-text("Study today")`)) === 1);
    await shot("library-starters-modal");
    await page.keyboard.press("Escape");
    await page.waitForSelector("[data-book-id]");
    check("the book appears", /Principles of Microeconomics/.test(await text("[data-book-id]")));
  });

  // ---------------------------------------------------------------- Settings
  await step("Settings: run the setup guide again", async () => {
    await page.goto(BASE + "/settings?mockwelcome=0");
    await page.waitForSelector('[data-testid="guide-again"]');
    check("finished at first", (await guide()).completed_at !== null);
    await shot("system-guide", false);
    await page.click('button:has-text("Run the setup guide again")');
    await at("setup");
    const g = await guide();
    check("restarted", path() === "/welcome" && g.completed_at === null && g.step === "setup", JSON.stringify(g));
  });

  await t.finish("welcome");
})();
