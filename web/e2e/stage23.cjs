// Smoke test of the Stage 2-3 screens other than Today's doors and Practice (practice.cjs),
// against the MOCK build (see run.cjs): navigation, Today with a line for every book, a book's page
// with its plan and preparing ahead (and the map without them), a brand-new book (material has to
// be prepared, from Today and from its page), the plan editor, Progress (three tabs, with
// data and empty), settings with the interests field, the knowledge map's memory colouring, and
// an apprentice exchange left in the middle.
// Screenshots into e2e/shots/. Exits non-zero on a failed check, a layout problem (see
// lib.cjs) or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open } = require("./lib.cjs");

(async () => {
  const t = await open();
  const { page, BASE, VIEW, check, text, count, shot, step } = t;
  const phone = VIEW === "phone";
  const clickText = (label) => page.locator(`button:has-text("${label}")`).first().click();
  const nav = (label) => page.locator(`.nav a:has-text("${label}")`).click();
  // Every canvas on the page has something drawn on it.
  const chartsDrawn = () =>
    page.evaluate(() =>
      Array.from(document.querySelectorAll("main canvas.chart")).map((c) => {
        const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
        let n = 0;
        for (let i = 3; i < d.length; i += 4 * 97) if (d[i] > 0) n++;
        return n;
      }),
    );

  // ---------------------------------------------------------------- navigation
  await step("navigation", async () => {
    await page.goto(BASE + "/");
    await page.waitForSelector(".lib-row[data-book-id='1']");
    const links = await page.locator(".nav a").allTextContents();
    check("nav: six destinations in the bar", links.join("|") === "Today|Library|Reader|Practice|Questions|Stats", links.join("|"));
    check("nav: the theme switch, Settings and About end the bar", (await count('.topbar [data-testid="theme-toggle"]')) === 1 && (await count('.topbar a[data-testid="nav-settings"][href="/settings"]')) === 1 && (await text('.topbar a.nav-help[href="/help"]')).trim() === "About");
    const before = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    await page.click('[data-testid="theme-toggle"]');
    const after = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    check("nav: the theme switch changes the theme, and back", before !== after, `${before} -> ${after}`);
    await page.click('[data-testid="theme-toggle"]');
    await page.evaluate(() => window.localStorage.removeItem("margin-theme"));
    await page.reload();
    await page.waitForSelector(".lib-row[data-book-id='1']");
    check("library: each book's row opens its page", (await page.getAttribute(".lib-row[data-book-id='1'] [data-testid='book-open']", "href")) === "/books/1");
    // A 360px screen: the top bar keeps the name, the theme, Settings and About on one row; the
    // six destinations are one row in the bar at the bottom; nothing scrolls sideways.
    const size = page.viewportSize();
    await page.setViewportSize({ width: 360, height: 740 });
    const bar = await page.evaluate(() => {
      const top = document.querySelector(".topbar");
      const rows = (sel) => new Set(Array.from(top.querySelectorAll(sel)).map((a) => Math.round(a.getBoundingClientRect().top))).size;
      const nav = top.querySelector(".nav").getBoundingClientRect();
      const right = Math.max(...Array.from(top.children).map((c) => c.getBoundingClientRect().right));
      return {
        height: Math.round(top.getBoundingClientRect().height),
        topRows: rows(".nav-icon, .nav-help"),
        tabRows: rows(".nav a"),
        tabsAtBottom: Math.round(nav.bottom) === window.innerHeight,
        right: Math.round(right),
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    check("nav at 360px: a one-row top bar, the six destinations in one row at the bottom, all of it on screen", bar.height <= 56 && bar.topRows === 1 && bar.tabRows === 1 && bar.tabsAtBottom && bar.right <= 360 && bar.overflow <= 1, JSON.stringify(bar));
    await page.screenshot({ path: require("path").join(__dirname, "shots", `nav-360${t.SCHEME === "dark" ? "-dark" : ""}.png`) });
    await page.click('[data-testid="nav-settings"]');
    await page.waitForSelector('[data-testid="settings-card"]');
    const tabs = await page.locator('[data-testid="settings-tabs"] a').allTextContents();
    check("nav at 360px: the cog reaches Settings and its tabs", /\/settings$/.test(page.url()) && tabs.join("|") === "General|Claude|Studying|Practice|Read aloud|Books|System", tabs.join("|"));
    await page.goto(BASE + "/map");
    await page.waitForFunction(() => /\/books\/\d+\/graph$/.test(location.pathname) || document.querySelector("[data-pick-book]"), null, { timeout: 8000 });
    check("map: the bare /map goes to a book's concept map, or asks which book", true);
    await page.goto(BASE + "/help");
    await page.waitForSelector('[data-testid="help-loop"]');
    check("help: the loop in six steps, and every term", (await count('[data-testid="help-loop"] > li')) === 6 && (await count('[data-testid="glossary"] dt')) > 30);
    await shot("help");
    await page.setViewportSize(size);
  });

  await step("/today: every book on one page, and a book's own page", async () => {
    await page.goto(BASE + "/today");
    await page.waitForSelector('.book-row[data-book-id="1"] [data-testid="book-read"]');
    check("today: one line per book, each with its title", (await count('[data-testid="today-books"] .book-row')) === 3 && (await count(".book-row-title")) === 3); // with the Read-only book (3)
    await shot("today-books");
    await page.click('.book-row[data-book-id="1"] .book-row-title');
    await page.waitForURL(/\/books\/1$/);
    check("nav: Library is lit on a book's page", (await page.getAttribute('.nav a:has-text("Library")', "class")) === "active");
    // The book's page: its plan and what is being prepared.
    await page.waitForSelector('[data-testid="book-preparing"] [data-testid="material-card"]');
    check("book page: the plan's finish date and pace", /reach your goal on/.test(await text('[data-testid="plan-card"]')) && /45 min a day, 5 days a week/.test(await text('[data-testid="plan-details"]')), await text('[data-testid="plan-card"]'));
    check(
      "book page: preparing ahead, with what is still needed, Prepare now and the budget",
      /Still to write: practice on 2 concepts · reviews for 4 concepts/.test(await text('[data-testid="material-card"]')) && (await count('[data-testid="material-card"] [data-testid="prepare-now"]')) === 1 && /\$0\.420 used today/.test(await text('[data-testid="material-card"]')),
      await text('[data-testid="material-card"]'),
    );
    await shot("book-page");
    await page.click('[data-testid="book-open-map"]');
    await page.waitForSelector('[data-testid="chapter-list"]');
    check("map: the map alone, the plan and preparing ahead on the book's page", (await count('[data-testid="plan-card"], [data-testid="material-card"]')) === 0);
    check("nav: Library is lit on a book's map", (await page.getAttribute('.nav a:has-text("Library")', "class")) === "active");
    // Progress is no longer in the bar: the bare /progress knows the book, and Stats links each one.
    await page.evaluate(() => {
      history.pushState({}, "", "/progress");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.waitForSelector('[data-testid="memory-tab"]');
    check("progress: goes to the last-used book", /\/books\/1\/progress$/.test(page.url()), page.url());
    check("nav: Stats is lit on a book's progress page", (await page.getAttribute('.nav a:has-text("Stats")', "class")) === "active");
  });

  // ---------------------------------------------------------------- progress, with data
  // The figures behind each answer are folded away; open every fold to check the charts in them.
  const openDetails = async () => {
    await page.evaluate(() => document.querySelectorAll("main details").forEach((d) => (d.open = true)));
    await page.waitForTimeout(400);
  };

  await step("progress: memory", async () => {
    await page.waitForSelector('[data-testid="model-card"]');
    await page.waitForTimeout(400);
    check("memory: the three questions, answered in sentences", /How much have I learned\?/.test(await text('[data-testid="memory-tab"]')) && /What am I about to forget\?/.test(await text('[data-testid="memory-tab"]')) && /Do unseen tests agree\?/.test(await text('[data-testid="memory-tab"]')));
    check("memory: learned and mastered in a sentence", /You have learned \d+ of the \d+ concepts/.test(await text('[data-testid="learned-card"]')), await text('[data-testid="learned-card"] .answer'));
    check("memory: unseen tests in a sentence, with their scores", /unseen test|never practised|None taken yet/.test(await text('[data-testid="unseen-card"] .answer')), await text('[data-testid="unseen-card"] .answer'));
    const shown = await chartsDrawn();
    check("memory: two charts in the default view", shown.filter((n) => n > 20).length === 2, JSON.stringify(shown));
    await shot("progress-memory");
    await openDetails();
    const drawn = await chartsDrawn();
    check("memory: two charts drawn, nothing folded", (await count(".progress details")) === 0 && drawn.length === 2 && drawn.every((n) => n > 20), JSON.stringify(drawn));
    check("memory: recall chance counts", /fresh/.test(await text(".recall-rows")) && /not reviewed yet/.test(await text(".recall-rows")) && (await count('[data-testid="unseen-card"]')) === 1 && (await count('[data-testid="judgement-card"]')) === 0);
    check("memory: Brier and skill explained", /Brier score/.test(await text(".measures")) && /Skill/.test(await text(".measures")));
    await shot("progress-memory-details");
  });

  await step("progress: calibration", async () => {
    await clickText("Self-judgement");
    await page.waitForSelector('[data-testid="calibration-tab"]');
    check("calibration: ?tab=calibration in the address", /\?tab=calibration$/.test(page.url()), page.url());
    await page.waitForTimeout(400);
    await shot("progress-calibration");
    await openDetails();
    const drawn = await chartsDrawn();
    check("calibration: three charts drawn", drawn.length === 3 && drawn.every((n) => n > 20), JSON.stringify(drawn));
    check("calibration: bias in words", /Overconfident by \d+ points/.test(await text('[data-testid="calib-bias"]')), await text('[data-testid="calib-bias"]'));
    check("calibration: levels named with what they stand for", /Certain ~95%/.test(await text('[data-testid="calibration-tab"] table')));
    await shot("progress-calibration-details");
  });

  await step("progress: the experiments", async () => {
    await clickText("Experiment");
    await page.waitForSelector('[data-testid="experiments-tab"]');
    check("experiments: ?tab=experiments in the address", /\?tab=experiments$/.test(page.url()), page.url());
    await page.waitForFunction(() => /None running/.test(document.querySelector('[data-testid="book-experiment-state"]')?.textContent || ""));
    check("experiments: the book's, in a line, with its way in", (await count('[data-testid="book-experiment"] a[data-testid="open-experiment"]')) === 1 && (await count('[data-testid="book-experiment"] a[href="/books/1/experiment"]')) === 1, await text('[data-testid="book-experiment-state"]'));
    check("nav: Stats stays lit on Progress's tabs", (await page.getAttribute('.nav a:has-text("Stats")', "class")) === "active");
    await shot("progress-experiments");
  });

  // ---------------------------------------------------------------- plan editor
  await step("plan editor", async () => {
    await nav("Today");
    await page.click('.book-row[data-book-id="1"] .book-row-title');
    await page.waitForSelector('[data-testid="plan-card"]');
    await page.click('[data-testid="plan-card"] a:has-text("plan")');
    await page.waitForSelector('[data-testid="plan-result"]');
    check("plan: chapters listed", (await count('[data-testid="chapter-pick"] li')) === 12);
    check("plan: four chapters chosen", (await page.locator('[data-testid="chapter-pick"] input:checked').count()) === 4);
    const before = await text('[data-testid="plan-forecast"]');
    await page.fill('input[type="number"]', "300");
    check("plan: minutes out of range refused", /between 5 and 240/.test(await text(".field-error")) && (await page.locator('button:has-text("Save plan")').isDisabled()));
    await page.fill('input[type="number"]', "10");
    await page.locator(".days-pick button").nth(0).click(); // one day a week
    await page.locator('[data-testid="chapter-pick"] label').nth(8).click(); // add chapter 9
    await shot("plan-editing");
    await clickText("Save plan");
    await page.waitForSelector("text=Plan saved.");
    const after = await text('[data-testid="plan-forecast"]');
    check("plan: forecast changes with the plan", after !== before && /study days? left/.test(after), `${before} -> ${after}`);
    check("plan: slower pace misses the exam date", /That is after/.test(after), after);
    await shot("plan-saved");
    await page.click("text=The whole book");
    await clickText("Save plan");
    await page.waitForFunction(() => /the whole book/.test(document.querySelector('[data-testid="plan-result"]')?.textContent || ""));
    await page.click(`a:has-text("Back to the book")`);
    await page.waitForURL(/\/books\/1$/);
    await page.waitForSelector('[data-testid="plan-details"]');
    check("book page: reflects the saved plan", /10 min a day, 1 day a week/.test(await text('[data-testid="plan-details"]')), await text('[data-testid="plan-details"]'));
  });

  // ---------------------------------------------------------------- settings
  await step("settings", async () => {
    await page.click('[data-testid="nav-settings"]');
    await page.waitForSelector('[data-testid="settings-card"]');
    check("settings: the tabs lead to where the configuration is changed", (await count('[data-testid="settings-tabs"] a[href="/settings/studying"]')) === 1 && (await count('[data-testid="settings-tabs"] a[href="/settings/claude"]')) === 1);
    await page.locator('button:has-text("Use this browser\'s zone")').click();
    const zone = await page.inputValue('input[aria-label="Time zone"]');
    check("settings: interests, said what they are for", /Missions are set in situations from them/.test(await text('[data-testid="settings-card"]')));
    await page.fill('[data-testid="interests"]', "  I work in hospital logistics, and I follow cycling.  ");
    await clickText("Save settings");
    await page.waitForSelector('[data-testid="settings-card"] >> text=Saved.');
    check("settings: saved, the zone and the interests (trimmed)", zone.length > 2 && (await page.evaluate(async () => (await window.__marginMock.settings()).interests)) === "I work in hospital logistics, and I follow cycling.", zone);
    // The mock build registers no service worker (unless asked: see pwa.cjs), so push says why it is off.
    check("settings: push says why it is unavailable here, and what a ping carries", /Not available here\./.test(await text('[data-testid="push-unavailable"]')) && /service worker/.test(await text('[data-testid="push-unavailable"]')) && /only its kind and a count/.test(await text('[data-testid="push-honest"]')) && (await page.locator('[data-testid="push-toggle"]').isDisabled()));
    await shot("settings");
    await page.fill('input[aria-label="Time zone"]', "Mars/Olympus");
    await clickText("Save settings");
    await page.waitForSelector('[data-testid="settings-card"] .field-error');
    check("settings: unknown time zone refused (422)", /unknown time zone/.test(await text('[data-testid="settings-card"] .field-error')));
  });

  // ---------------------------------------------------------------- knowledge map
  await step("map: chapters first, recall colouring, plan goal, a concept", async () => {
    await page.goto(BASE + "/books/1/graph");
    await page.waitForSelector('[data-testid="graph-canvas"] canvas');
    const ready = (view) =>
      page.waitForFunction((v) => {
        const el = document.querySelector('[data-testid="graph-canvas"]');
        return el && el.__cy && Number(el.dataset.laidOut) > 0 && (v ? el.dataset.view === v : true) && el.__cy.nodes().length > 0;
      }, view);
    const cy = (fn) => page.evaluate(fn);
    await ready("book");
    await page.waitForTimeout(300);
    const tiles = await cy(() => document.querySelector('[data-testid="graph-canvas"]').__cy.nodes().length);
    check("map: opens on one tile per chapter, not on every concept", tiles === 12 && (await count('[data-testid="chapter-list"] .chapter-row')) === 12, `${tiles} boxes`);
    const plain = await text('[data-testid="graph-legend"]');
    check("map: legend in plain words", /known \d+/.test(plain) && /shaky \d+/.test(plain) && /not seen yet \d+/.test(plain) && !/fog|cleared|borderline/.test(plain), plain);
    await shot("map-chapters", false);
    const barsBefore = await cy(() => document.querySelector('[data-testid="graph-canvas"]').__cy.nodes().map((n) => n.data("bar")).join());
    await page.click('[data-testid="graph-options"] > summary');
    await page.locator('.graph-options .tabs button:has-text("Recall chance")').click();
    await page.waitForSelector('[data-testid="graph-legend"][data-mode="recall"]');
    await ready("book");
    const barsAfter = await cy(() => document.querySelector('[data-testid="graph-canvas"]').__cy.nodes().map((n) => n.data("bar")).join());
    check("map: the bars change to recall chance", barsAfter !== barsBefore);
    const legend = await text('[data-testid="graph-legend"]');
    check("map: legend for recall chance", /fresh \d+/.test(legend) && /likely forgotten \d+/.test(legend) && /not reviewed yet \d+/.test(legend) && !/storm|cloudy/.test(legend), legend);
    await page.locator("label.check", { hasText: "outside my plan's goal" }).click();
    await ready("book");
    const off = await cy(() => document.querySelector('[data-testid="graph-canvas"]').__cy.nodes(".offpath").length);
    check("map: chapters outside the plan's goal are faint", off > 0 && off < 12, `${off} of 12 faint`);
    await shot("map-recall-options", false);
    await page.click('[data-testid="graph-options"] > summary');
    await page.fill("input[type=search]", "Independence");
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="node-panel"]');
    await ready();
    const view = await cy(() => {
      const c = document.querySelector('[data-testid="graph-canvas"]').__cy;
      return { concepts: c.nodes(".concept").length, fills: new Set(c.nodes(".concept").map((n) => n.data("fill"))).size, selected: c.nodes(":selected").length };
    });
    check("map: a found concept opens inside its own chapter", view.concepts >= 4 && view.concepts <= 6 && view.selected === 1, JSON.stringify(view));
    await shot("map-node", false);
    const panel = await text('[data-testid="learner-panel"]');
    check("map: the folded numbers, in plain words", /Recall chance now/.test(panel) && /Next review/.test(panel) && /Applied in a new setting/.test(panel) && !/Transfer|stability|lapse/i.test(panel), panel.slice(0, 160));
    await page.waitForTimeout(300);
    await shot("map-node-learner", false);
    check("map: a studied concept cannot be marked as not known", (await count('[data-testid="node-panel"] [data-testid="mark-unknown"]')) === 0);
    // A concept only the placement quiz has spoken for: the panel says so and offers the correction.
    const placed = await page.evaluate(() => window.__marginMock.node(26));
    await page.fill("input[type=search]", placed.node.name);
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="placed-note"]');
    check("map: a placed concept says where its standing comes from", /placement quiz alone/.test(await text('[data-testid="placed-note"]')));
    await shot("map-node-placed", false);
    await page.click('[data-testid="node-panel"] [data-testid="mark-unknown"]');
    await page.click('[data-testid="mark-unknown-confirm"]');
    await page.waitForSelector('[data-testid="marked-note"]');
    check("map: marked as not known, the offer gives way to an undo", (await count('[data-testid="placed-note"]')) === 0 && (await page.evaluate(() => window.__marginMock.node(26))).node.learner.p_mastery === 0.1);
    await shot("map-node-marked", false);
    await page.click('[data-testid="node-panel"] [data-testid="unmark-unknown"]');
    await page.waitForSelector('[data-testid="placed-note"]');
    check("map: the undo puts the placement back", (await page.evaluate(() => window.__marginMock.node(26))).node.learner.p_mastery === 0.55);
    await page.click('[data-testid="node-panel"] [data-testid="mark-unknown"]');
    await page.click('[data-testid="mark-unknown-confirm"]');
    await page.waitForSelector('[data-testid="marked-note"]');
  });

  // ---------------------------------------------------------------- a brand-new book
  await step("new book: empty reports", async () => {
    await page.goto(BASE + "/books/2/progress");
    await page.waitForSelector('[data-testid="memory-tab"]');
    check("empty: memory tab explains itself", (await count('[data-testid="retention-empty"]')) === 1 && (await count("main canvas")) === 0);
    await shot("progress-memory-empty");
    await clickText("Self-judgement");
    await page.waitForSelector('[data-testid="calibration-tab"] [data-testid="calibration-empty"]');
    check("empty: calibration tab", /No marked answers yet/.test(await text('[data-testid="calibration-tab"]')));
    await shot("progress-calibration-empty");
    await clickText("Experiment");
    await page.waitForFunction(() => /None running/.test(document.querySelector('[data-testid="book-experiment-state"]')?.textContent || ""));
    check("empty: experiments tab", /Set one up/.test(await text('[data-testid="book-experiment"]')), await text('[data-testid="book-experiment-state"]'));
  });

  await step("new book: material has to be prepared", async () => {
    await nav("Today");
    const book2 = '.book-row[data-book-id="2"]';
    await page.waitForSelector(`${book2} [data-testid="book-prepare"]`);
    check("today: the book's line says its next sections are not prepared, with Prepare now", /not prepared yet/.test(await text(`${book2} [data-testid="book-next"]`)) && (await count(`${book2} [data-testid="book-read"]`)) === 0);
    const labels = await t.menuLabels(book2);
    check("today: nothing waiting; Prepare now and Practise in its menu too", /nothing waiting/.test(await text(`${book2} [data-testid="book-waiting"]`)) && labels.includes("Prepare now") && labels.includes("Practise") && !labels.includes("Continue reading"), labels.join("|"));
    // Its page says why at more length, with the same Prepare now.
    await page.click(`${book2} .book-row-title`);
    await page.waitForURL(/\/books\/2$/);
    await page.waitForSelector('[data-testid="material-card"]');
    check("book page: nothing new to read until the questions are prepared", /nothing new to read/i.test(await text('[data-testid="material-card"]')) && /btn-primary/.test(await page.getAttribute('[data-testid="prepare-now"]', "class")), await text('[data-testid="material-card"]'));
    await shot("book-page-waiting");
    await nav("Today");
    await page.waitForSelector(`${book2} [data-testid="book-prepare"]`);
    await shot("today-waiting");
    await page.click(`${book2} [data-testid="book-prepare"]`);
    await page.waitForSelector(`${book2} [data-testid="book-preparing"]`);
    check("today: the line says it is being prepared", /being prepared/.test(await text(`${book2} [data-testid="book-next"]`)) && (await count(`${book2} [data-testid="book-prepare"]`)) === 0);
    check("today: and its menu no longer offers Prepare now", !(await t.menuLabels(book2)).includes("Prepare now"));
    await shot("today-preparing");
    // The job, labelled and with its progress, is on the book's page.
    await page.click(`${book2} .book-row-title`);
    await page.waitForSelector('[data-testid="material-card"] .job');
    check("book page: prepare job labelled, with progress", /Preparing material/.test(await text('[data-testid="material-card"] .job')) && (await count('[data-testid="prepare-now"]')) === 0);
    await shot("book-page-preparing");
    await nav("Today");
    await page.waitForSelector(`${book2} [data-testid="book-read"]`, { timeout: 20000 });
    await page.click(`${book2} [data-testid="book-read"]`);
    // A new book's first sitting: the book's text alone, not laid out with questions yet.
    await page.waitForSelector('[data-testid="reader-unit"] [data-testid="reader-plain"]');
    const first = await page.getAttribute('[data-testid="reader-unit"]', "data-unit");
    await page.locator('[data-testid="reader-end"] button:has-text("Next")').click();
    await page.waitForSelector(`[data-testid="reader-next"], [data-testid="reader-unit"]:not([data-unit="${first}"])`);
    check("new book: a section read with no questions moves on cleanly", (await count('[data-testid="reader-end"] .field-error')) === 0);
  });

  // ---------------------------------------------------------------- the apprentice, left in the middle
  await step("apprentice: the exchange survives leaving, and a missed error ends it", async () => {
    await page.goto(BASE + "/concepts/21/apprentice");
    await page.waitForSelector('[data-testid="apprentice"]');
    await page.click('[data-step="3"]');
    await page.fill(".composer textarea", "The conclusion does not follow from what came before");
    await page.locator(".conf-btn").nth(1).click();
    await clickText("Send argument");
    await page.waitForSelector('[data-verdict="wrong_step"]');
    // leave in the middle of the exchange, and come back
    await nav("Library");
    await page.waitForSelector(".lib-row[data-book-id='1']");
    await page.goBack();
    await page.waitForSelector('[data-testid="apprentice"]');
    check("apprentice: conversation rebuilt after leaving", (await count('[data-verdict="wrong_step"]')) === 1 && (await count(".bubble-me")) === 1 && /2 turns left/.test(await text(".block-head")), await text(".block-head"));
    await shot("apprentice-resumed");
    await page.locator(".conf-btn").nth(2).click();
    await clickText("This solution is correct");
    await page.waitForSelector('[data-verdict="missed"]');
    await page.waitForSelector('[data-testid="apprentice-reveal"]');
    const reveal = await text('[data-testid="apprentice-reveal"]');
    check("apprentice: accepting a flawed solution ends it and reveals the errors", /2 planted errors/.test(reveal) && /Your score: 0%/.test(reveal), reveal.slice(0, 100));
    await shot("apprentice-missed");
    await clickText("Continue");
    await page.waitForSelector('[data-testid="activity-done"]');
  });

  await step("progress: the record of checks on the grader", async () => {
    await page.goto(BASE + "/books/1/progress?tab=calibration");
    await page.waitForSelector('[data-testid="grading-card"]');
    const g = await text('[data-testid="grading-card"]');
    check("grading: counts, agreement, difference, self-graded, over all books", /41\s*answers graded by the model/.test(g) && /You checked 12 of them/.test(g) && /83%\s*agreement/.test(g) && /10 of the 12 grades you checked looked right/.test(g) && /4 pts\s*average difference/.test(g) && /2\s*self-graded/.test(g) && /over all books/.test(g), g.slice(0, 300));
    await shot("progress-grading");
  });

  await t.finish("stage 2-3 screens");
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
