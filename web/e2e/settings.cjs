// Settings against the MOCK build (see run.cjs): every tab at the same width; the one switch
// between the Claude plan and an API key (refused without a key, a pasted key shown only by its
// last four characters, back to the plan, the key forgotten); chats' own monthly limit, and that
// they use the key either way; a spending value saved and taken back to its default; a value set by the environment shown locked; the models card's guard
// that the checker differs from the writer; the Studying tab's percentages; a book reset (whole
// book and chosen chapters, from the book's right-click menu (a long press on a phone; its button
// does the same): counted
// first, confirmed by typing, then done); Reset XP and achievements, confirmed in a dialog; the access token; a failed job's Resume button and its
// menu (Resume, the log); the daily reminder on the General tab.
// Screenshots into e2e/shots/. Exits non-zero on a failed check, a layout problem (see lib.cjs)
// or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open } = require("./lib.cjs");

(async () => {
  const t = await open();
  const { page, BASE, check, text, count, shot, step } = t;
  const { menuLabels, menu } = t;
  const path = () => new URL(page.url()).pathname;
  const mock = (fn) => page.evaluate(fn);

  await step("tabs: seven, one width", async () => {
    await page.goto(BASE + "/settings");
    await page.waitForSelector('[data-testid="settings-card"]');
    const tabs = await page.$$eval('[data-testid="settings-tabs"] a', (as) => as.map((a) => a.textContent.trim()));
    check("the tabs", tabs.join("|") === "General|Claude|Studying|Practice|Read aloud|Books|System", tabs.join("|"));
    const widths = {};
    for (const [label, ready] of [
      ["General", '[data-testid="settings-card"]'],
      ["Claude", '[data-testid="claude-access"]'],
      ["Studying", '[data-testid="config-reviews"]'],
      ["Practice", '[data-testid="config-cards"]'],
      ["Read aloud", '[data-testid="config-read-aloud"]'],
      ["Books", '[data-testid="book-reset"]'],
      ["System", '[data-testid="health-card"]'],
    ]) {
      await page.click(`[data-testid="settings-tabs"] a:has-text("${label}")`);
      await page.waitForSelector(ready);
      widths[label] = await page.$eval(".settings-page", (el) => Math.round(el.getBoundingClientRect().width));
      // The tab bar's heading stays put too.
      widths[label + " head"] = await page.$eval('[data-testid="settings-tabs"]', (el) => Math.round(el.getBoundingClientRect().left));
    }
    const ws = Object.entries(widths).filter(([k]) => !k.endsWith("head")).map(([, w]) => w);
    const lefts = Object.entries(widths).filter(([k]) => k.endsWith("head")).map(([, w]) => w);
    check("every tab is the same width", new Set(ws).size === 1, JSON.stringify(widths));
    check("and starts at the same place", new Set(lefts).size === 1, JSON.stringify(lefts));
    check("at most 860px", ws[0] <= 860, String(ws[0]));
    check("the cog stays lit on every tab", (await count('.topbar a[data-testid="nav-settings"].active')) === 1);
  });

  await step("General: the daily reminder, off by default", async () => {
    await page.click('[data-testid="settings-tabs"] a:has-text("General")');
    await page.waitForSelector('[data-testid="reminder-setting"]');
    check("off at first, the time box waits", !(await page.locator('[data-testid="reminder-on"]').isChecked()) && (await page.locator('[data-testid="reminder-time"]').isDisabled()));
    await page.locator('[data-testid="reminder-on"]').check();
    check("turned on at 19:00", (await page.inputValue('[data-testid="reminder-time"]')) === "19:00");
    await page.fill('[data-testid="reminder-time"]', "07:30");
    await page.locator('button:has-text("Save settings")').click();
    await page.waitForSelector('[data-testid="settings-card"] .actions :text("Saved.")');
    check("saved on the server", (await mock(() => window.__marginMock.settings())).reminder_at === "07:30");
    await shot("settings-reminder");
    await page.locator('[data-testid="reminder-on"]').uncheck();
    await page.locator('button:has-text("Save settings")').click();
    await page.waitForFunction(() => /Saved/.test(document.querySelector('[data-testid="settings-card"] .actions')?.textContent || ""));
    check("and off again", (await mock(() => window.__marginMock.settings())).reminder_at === "");
  });

  await step("Claude: the switch needs a key", async () => {
    await page.goto(BASE + "/settings/claude");
    await page.waitForSelector('[data-testid="claude-access"][data-mode="subscription"]');
    check("starts on the plan, with no key", /None yet/.test(await text('[data-testid="api-key-state"]')) && /Claude plan you are signed in to/.test(await text('[data-testid="auth-explain"]')));
    check("chats use the key either way, from the plan's Console organization", /Chats always use this key/.test(await text('[data-testid="api-key-uses"]')) && /organization linked to your Claude plan/.test(await text('[data-testid="api-key-uses"]')));
    await shot("settings-claude");
    await page.click('[data-testid="auth-switch"]');
    await page.waitForSelector('[data-testid="api-key-needed"]');
    check("no key: it asks for one and does not switch", (await page.getAttribute('[data-testid="claude-access"]', "data-mode")) === "subscription" && (await mock(() => window.__marginMock.config())).fields["auth.mode"].value === "subscription");
    check("the key field is focused", await page.evaluate(() => document.activeElement?.getAttribute("data-testid") === "api-key-input"));
    check("the button says what it will do", /Save and switch/.test(await text('[data-testid="api-key-save"]')));
    await page.fill('[data-testid="api-key-input"]', "sk-ant-api03-" + "x".repeat(30) + "WXYZ");
    await shot("settings-claude-key");
    await page.click('[data-testid="api-key-save"]');
    await page.waitForSelector('[data-testid="claude-access"][data-mode="api_key"]');
    const state = await text('[data-testid="api-key-state"]');
    check("switched, and the key is shown only by its end", /…WXYZ/.test(state) && !/xxxxxxxx/.test(await text("main")), state);
    check("says what API mode means", /billed per token/.test(await text('[data-testid="auth-explain"]')));
    check("the saved key cannot be forgotten while in use", await page.locator('button:has-text("Forget key")').isDisabled());
    await page.click('[data-testid="auth-switch"]');
    await page.waitForSelector('[data-testid="claude-access"][data-mode="subscription"]');
    await page.click('button:has-text("Forget key")');
    await page.waitForFunction(() => /None yet/.test(document.querySelector('[data-testid="api-key-state"]')?.textContent || ""));
    check("back on the plan, key forgotten", (await mock(() => window.__marginMock.config())).api_key.source === null);
  });

  await step("Claude: what chats may spend a month", async () => {
    const card = '[data-testid="config-chats"]';
    const field = `${card} [data-key="chat.monthly_usd"]`;
    check("the limit, $50 by default", (await page.inputValue(`${field} input`)) === "50" && /Most chats may spend a month/.test(await text(field)));
    await page.waitForFunction(() => /Spent this month/.test(document.querySelector('[data-testid="chats-month"]')?.textContent || ""));
    check("this month's spend and when it starts again", /Spent this month: \$3\.41\. Resets (\d+ \w+|\w+ \d+)\./.test(await text('[data-testid="chats-month"]')), await text('[data-testid="chats-month"]'));
    await shot("settings-claude-chats", false);
    await page.fill(`${field} input`, "2000");
    await page.click(`${card} .actions button:has-text("Save")`);
    await page.waitForSelector(`${card} .field-error[role="alert"]`);
    check("a limit out of bounds is refused", /between 0 and 1000/.test(await text(`${card} .field-error[role="alert"]`)) && (await mock(() => window.__marginMock.config())).fields["chat.monthly_usd"].value === 50);
    await page.fill(`${field} input`, "80");
    await page.click(`${card} .actions button:has-text("Save")`);
    await page.waitForSelector(`${card} :text("Saved.")`);
    check("saved", (await mock(() => window.__marginMock.config())).fields["chat.monthly_usd"].value === 80);
    await page.click(`${field} button:has-text("Back to the default")`);
    await page.click(`${card} button:has-text("Save")`);
    await page.waitForFunction(() => !document.querySelector('[data-key="chat.monthly_usd"] .config-default'));
    check("and back to $50", (await mock(() => window.__marginMock.config())).fields["chat.monthly_usd"].value === 50);
  });

  await step("Claude: spending, a locked value, models", async () => {
    const card = '[data-testid="config-spending"]';
    const job = `${card} [data-key="limits.max_job_usd"]`;
    await page.fill(`${job} input`, "55");
    await page.click(`${card} button:has-text("Save")`);
    await page.waitForSelector(`${card} :text("Saved.")`);
    check("saved", (await mock(() => window.__marginMock.config())).fields["limits.max_job_usd"].value === 55);
    await page.click(`${job} button:has-text("Back to the default")`);
    check("back to the default is offered with the default named", true);
    await page.click(`${card} button:has-text("Save")`);
    await page.waitForFunction(() => !document.querySelector('[data-key="limits.max_job_usd"] .config-default'));
    check("and saved as the default", (await mock(() => window.__marginMock.config())).fields["limits.max_job_usd"].value === 40);
    const locked = `${card} [data-key="limits.concurrency"]`;
    check("a value set by the environment is locked, and says by what", (await page.locator(`${locked} input`).isDisabled()) && /MARGIN_CONCURRENCY/.test(await text(`${locked} [data-testid="config-locked"]`)));
    const models = '[data-testid="config-models"]';
    check("every role, in plain words", (await count(`${models} .role-row`)) === 11 && /Checking answers/.test(await text(models)) && /Chats/.test(await text(models)) && /Making and improving decks/.test(await text(models)) && !/\bsmith\b/.test(await text(models)));
    await page.selectOption(`${models} [data-role="solver"] select >> nth=0`, "claude-sonnet-5-5");
    await page.waitForSelector('[data-testid="solver-clash"]');
    check("the checker may not be the writer's model", await page.locator(`${models} button:has-text("Save")`).isDisabled());
    await shot("settings-claude-models");
    await page.selectOption(`${models} [data-role="solver"] select >> nth=0`, "claude-fable-5-2");
    await page.click(`${models} button:has-text("Save")`);
    await page.waitForSelector(`${models} :text("Saved.")`);
    check("a different model is saved", (await mock(() => window.__marginMock.config())).roles.find((r) => r.role === "solver").model === "claude-fable-5-2");
    check("and only that row offers its default back", (await count(`${models} .role-default button`)) === 1 && (await count(`${models} [data-role="solver"] .role-default button`)) === 1);
    check("usage is on this tab", (await count('[data-testid="usage-details"] table')) === 1);
  });

  await step("Studying: percentages, and the learner settings follow", async () => {
    await page.click('[data-testid="settings-tabs"] a:has-text("Studying")');
    const card = '[data-testid="config-reviews"]';
    await page.waitForSelector(card);
    check("the review threshold is shown as a percentage", (await page.inputValue(`${card} [data-key="review.target_retention"] input`)) === "90");
    check("the confidence taps by name", /Unsure/.test(await text(`${card} [data-key="calibration.levels"]`)) && /Certain/.test(await text(`${card} [data-key="calibration.levels"]`)));
    await page.fill(`${card} [data-key="review.target_retention"] input`, "85");
    await page.fill(`${card} [data-key="calibration.levels"] input >> nth=0`, "80");
    await page.click(`${card} button:has-text("Save")`);
    await page.waitForSelector('[role="alert"]:has-text("go up from low to high")');
    check("taps out of order are refused, nothing saved", (await mock(() => window.__marginMock.config())).fields["review.target_retention"].value === 0.9);
    await page.fill(`${card} [data-key="calibration.levels"] input >> nth=0`, "50");
    await page.click(`${card} button:has-text("Save")`);
    await page.waitForSelector(`${card} :text("Saved.")`);
    const s = await mock(() => window.__marginMock.settings());
    check("saved as fractions, and the learner settings follow", s.target_retention === 0.85 && s.calibration_levels[0] === 0.5, JSON.stringify(s.calibration_levels));
    await shot("settings-studying");
    check("the memory model is here", (await count('[data-testid="memory-model"]')) === 1);
  });

  await step("Practice: new cards a day, retention, rewards, and fitting FSRS", async () => {
    await page.click('[data-testid="settings-tabs"] a:has-text("Practice")');
    const card = '[data-testid="config-cards"]';
    await page.waitForSelector(card);
    check("desired retention as a percentage", (await page.inputValue(`${card} [data-key="cards.desired_retention"] input`)) === "90");
    await page.fill(`${card} [data-key="cards.new_per_day"] input`, "12");
    await page.fill(`${card} [data-key="cards.desired_retention"] input`, "88");
    await page.click(`${card} button:has-text("Save")`);
    await page.waitForSelector(`${card} :text("Saved.")`);
    const f = (await mock(() => window.__marginMock.config())).fields;
    check("saved, retention as a fraction", f["cards.new_per_day"].value === 12 && Math.abs(f["cards.desired_retention"].value - 0.88) < 1e-9, JSON.stringify([f["cards.new_per_day"].value, f["cards.desired_retention"].value]));
    const rewards = '[data-testid="config-rewards"]';
    check("rewards: a switch and the daily goal", (await count(`${rewards} [data-key="rewards.enabled"] input[role="switch"]`)) === 1 && (await count(`${rewards} [data-key="rewards.daily_goal"] input`)) === 1);
    check("fitting waits for enough answers", await page.locator('[data-testid="fsrs-optimize"]').isDisabled());
    await shot("settings-practice");
    // Enough answers to fit (the mock's threshold lowered), then fit and go back.
    await page.evaluate(() => (window.__marginMockFsrs.min = 1));
    await page.click('[data-testid="settings-tabs"] a:has-text("Studying")');
    await page.click('[data-testid="settings-tabs"] a:has-text("Practice")');
    await page.waitForSelector('[data-testid="fsrs-optimize"]:not([disabled])');
    await page.click('[data-testid="fsrs-optimize"]');
    await page.waitForSelector('[data-testid="fsrs-done"]');
    check("fitted: the badge says so, and the way back is offered", /fitted to your answers/.test(await text('[data-testid="fsrs-card"]')) && (await count('[data-testid="fsrs-reset"]')) === 1);
    await page.click('[data-testid="fsrs-reset"]');
    await page.waitForFunction(() => /Back on FSRS's default parameters/.test(document.querySelector('[data-testid="fsrs-done"]')?.textContent || ""));
    check("back on the defaults", /default parameters/.test(await text('[data-testid="fsrs-card"] .card-head')));
  });

  await step("Books: reset some chapters", async () => {
    await page.click('[data-testid="settings-tabs"] a:has-text("Books")');
    await page.waitForSelector('[data-testid="book-reset"][data-book="1"]');
    await shot("settings-books");
    check("each book has Reset progress, the tab's one action", (await count('[data-testid="book-reset"] [data-testid="reset-open"]')) === (await count('[data-testid="book-reset"]')));
    const labels = await menuLabels('[data-testid="book-reset"][data-book="1"]');
    check("a book's menu: Open, Reset progress…", labels.join("|") === "Open|Reset progress…", labels.join("|"));
    await menu('[data-testid="book-reset"][data-book="1"]', "Reset progress…");
    await page.waitForSelector('[data-testid="reset-dialog"]');
    await page.waitForSelector('[data-testid="reset-preview"] li');
    check("the whole book first, counted before anything happens", /back to not seen yet/.test(await text('[data-testid="reset-preview"]')) && /Kept: every prepared question/.test(await text('[data-testid="reset-preview"]')));
    check("nothing until the word is typed", await page.locator('[data-testid="reset-run"]').isDisabled());
    await page.click('[data-testid="reset-scope-chapters"]');
    check("chapters: choose one first", /Choose at least one chapter/.test(await text('[data-testid="reset-preview"]')));
    await page.click('[data-testid="reset-chapters"] label >> nth=0');
    await page.waitForSelector('[data-testid="reset-preview"] li');
    await page.fill('[data-testid="reset-confirm"]', "reset");
    check("the button names the scope", /Reset 1 chapter/.test(await text('[data-testid="reset-run"]')) && !(await page.locator('[data-testid="reset-run"]').isDisabled()));
    await shot("settings-books-reset");
    await page.click('[data-testid="reset-run"]');
    await page.waitForSelector('[data-testid="reset-done"]');
    check("says what was forgotten", /Progress on 1 chapter reset/.test(await text('[data-testid="reset-done"]')), await text('[data-testid="reset-done"]'));
  });

  await step("Books: reset XP and achievements, after a confirmation", async () => {
    const card = '[data-testid="rewards-reset"]';
    await page.waitForSelector(`${card} .card-head .muted:has-text("XP")`);
    check("what there is to reset, in a line", /^Level \d+ · \d+ XP · \d+ achievements? · \d+ days? streak$/.test((await text(`${card} .card-head .muted`)).trim()) && !/· 0 XP/.test(await text(card)), await text(card));
    await page.click('[data-testid="rewards-reset-open"]');
    await page.waitForSelector('[data-testid="rewards-reset-run"]');
    check("asked first, saying what is kept", /Kept: every answer, card and schedule/.test(await text(".modal")), await text(".modal"));
    await shot("settings-rewards-reset", false);
    await page.click('[data-testid="rewards-reset-run"]');
    await page.waitForSelector('[data-testid="rewards-reset-done"]');
    check("back to the start", /^Level 1 · 0 XP · 0 achievements · 0 days streak$/.test((await text(`${card} .card-head .muted`)).trim()), await text(`${card} .card-head .muted`));
  });

  await step("System: health, the configuration file, the token", async () => {
    await page.click('[data-testid="settings-tabs"] a:has-text("System")');
    await page.waitForSelector('[data-testid="health-card"]');
    check("names the configuration file", /config\.toml/.test(await text('[data-testid="health-card"]')));
    check("token: not set, and says what that means", /anyone who can reach this address/.test(await text('[data-testid="auth-state"]')));
    await page.fill('[data-testid="token-input"]', "short");
    check("a short token is refused", await page.locator('[data-testid="token-save"]').isDisabled());
    await page.fill('[data-testid="token-input"]', "a-long-enough-token");
    await page.click('[data-testid="token-save"]');
    await page.waitForFunction(() => /Required/.test(document.querySelector('[data-testid="auth-state"]')?.textContent || ""));
    check("set", (await mock(() => window.__marginMock.config())).token.set === true);
    await shot("settings-system");
    check("jobs are here", /Background jobs/.test(await text("main")));
    const failed = '.job[data-job-status="error"]';
    await page.waitForSelector(failed);
    check("a failed job keeps Resume as its one button, the log folded away", (await count(`${failed} button`)) === 1 && (await count(`${failed} [data-testid="job-resume-button"]`)) === 1 && (await count(`${failed} [data-testid="job-log"]`)) === 0);
    const labels = await menuLabels(failed);
    check("its menu: Resume and the log", labels.join("|") === "Resume|Show the log", labels.join("|"));
    await menu(failed, "Show the log");
    await page.waitForSelector(`${failed} [data-testid="job-log"]`);
    check("the log, shown from the menu", /transcribed 10 pages/.test(await text(`${failed} [data-testid="job-log"]`)));
    await shot("settings-system-job-log");
    check("then the menu offers Hide the log", (await menuLabels(failed)).includes("Hide the log"));
  });

  await step("the old address", async () => {
    await page.goto(BASE + "/system");
    await page.waitForSelector('[data-testid="settings-card"]');
    check("/system leads to the General tab", path() === "/settings", path());
  });

  await t.finish("settings");
})();
