// A book's way from upload to study, against the MOCK build (see run.cjs): upload → map its
// concepts → prepare chapter 1 (its placement questions come with it) → the placement quiz →
// Study today; then chapter 2, queued behind another job ("Waiting to prepare", no second job),
// prepared later → its top-up offer on the card and on the chapter page → the top-up quiz,
// scoped to that chapter. On the way: the progress trail advancing, exactly one primary
// button per card, the job card naming the chapter and its stage, a quiz in progress offering
// Resume and "Discard and start again" (no second Begin), and Back on the summary.
//
//   VIEW=phone|desktop  SCHEME=light|dark
//
// The mock is in memory: a full page load starts it afresh, so the walk follows links.
const { open, fillAnswer, answerOf } = require("./lib.cjs");

(async () => {
  const t = await open();
  const { page, BASE, check, text, count, shot, step } = t;
  let bookId = null;
  const card = () => `[data-book-id="${bookId}"]`;
  const trail = async () =>
    page.evaluate((sel) => Object.fromEntries([...document.querySelectorAll(`${sel} [data-testid="book-trail"] li`)].map((li) => [li.dataset.step, li.dataset.state])), card());
  const primaries = () => count(`${card()} .book-next .btn-primary`);
  const next = () => page.getAttribute(`${card()} [data-testid="book-next"]`, "data-next");
  const toLibrary = async () => {
    await page.click('.nav a:has-text("Library")');
    await page.waitForSelector(card());
  };
  const waitNext = (kind, timeout = 25000) => page.waitForSelector(`${card()} [data-testid="book-next"][data-next="${kind}"]`, { timeout });
  const answerAll = async () => {
    for (let i = 0; i < 10; i++) {
      const got = await Promise.race([
        page.waitForSelector("[data-diagnostic-item]", { timeout: 8000 }).then(() => "item"),
        page.waitForSelector('[data-testid="diagnostic-summary"]', { timeout: 8000 }).then(() => "done"),
      ]);
      if (got === "done") return i;
      const id = await page.getAttribute("[data-diagnostic-item]", "data-diagnostic-item");
      if (await page.locator(".choice").count()) {
        await page.click(".choice >> nth=1");
        await page.keyboard.press("3");
        await page.keyboard.press("Enter");
      } else if (await page.locator('[data-testid="figure-chips"]').count()) {
        // a question answered on a figure: its buttons are the keyboard's way in
        await page.click('.fig-chip[data-mark="p2"]');
        await page.keyboard.press("3");
        await page.keyboard.press("Enter");
      } else {
        await fillAnswer(page, ".input-answer", i === 0 ? "16/52" : "2");
        await page.keyboard.press("Enter");
        await page.keyboard.press("3");
        await page.keyboard.press("Enter");
      }
      await page.waitForFunction((prev) => !document.querySelector(`[data-diagnostic-item='${prev}']`), id);
    }
    return 10;
  };

  await step("upload: the trail starts, one next step", async () => {
    await page.goto(BASE + "/");
    await page.waitForSelector("[data-book-id='1']");
    await page.setInputFiles("input[type=file]", { name: "Waves and Optics.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 mock") });
    await page.waitForSelector('[data-book-id]:has(h2:text-is("Waves and Optics"))');
    bookId = await page.getAttribute('[data-book-id]:has(h2:text-is("Waves and Optics"))', "data-book-id");
    const tr = await trail();
    check("trail: added, nothing else", tr.added === "done" && tr.mapped === "todo" && tr.chapter === "todo" && tr.placement === "todo" && tr.studying === "todo", JSON.stringify(tr));
    check("the placement step is marked optional", /optional/.test(await text(`${card()} [data-step="placement"]`)));
    check("next: map its concepts, the only primary button", (await next()) === "map" && (await primaries()) === 1 && /Map its concepts/.test(await text(`${card()} .book-next .btn-primary`)));
    check("says it uses model time and can be left running", /model time/.test(await text(`${card()} .book-next-note`)) && /leave it running/.test(await text(`${card()} .book-next-note`)));
    check("no Study today yet", (await count(`${card()} a:has-text("Study today")`)) === 0);
    await page.locator(card()).scrollIntoViewIfNeeded();
    await shot("placement-1-added");
  });

  await step("map: the job card takes the button's place, then the trail advances", async () => {
    await page.click(`${card()} .book-next .btn-primary`);
    await page.waitForSelector(`${card()} .book-next-note .job[data-job-status="running"]`, { timeout: 8000 });
    check("no button while it runs", (await primaries()) === 0);
    await page.waitForSelector(`${card()} [data-testid="job-stage"]`, { timeout: 8000 });
    check("the stage in plain words, without opening Details", /Now: /.test(await text(`${card()} [data-testid="job-stage"]`)), await text(`${card()} [data-testid="job-stage"]`));
    await shot("placement-2-mapping");
    await waitNext("prepare");
    const tr = await trail();
    check("trail: mapped", tr.mapped === "done" && tr.chapter === "todo", JSON.stringify(tr));
    check("next: prepare chapter 1", /Prepare Chapter 1/.test(await text(`${card()} .book-next .btn-primary`)) && (await primaries()) === 1);
    check("the map link appears", (await count(`${card()} a.btn:has-text("Map")`)) === 1);
  });

  await step("prepare chapter 1: named on the job card, then the quiz is offered", async () => {
    await page.click(`${card()} .book-next .btn-primary`);
    await page.waitForSelector(`${card()} .book-next-note .job[data-job-status="running"]`, { timeout: 8000 });
    check("the job names the chapter", /chapter 1, Chapter one/.test(await text(`${card()} .book-next-note .job`)), await text(`${card()} .book-next-note .job`));
    await shot("placement-3-preparing");
    await waitNext("quiz");
    const tr = await trail();
    check("trail: first chapter ready", tr.chapter === "done" && tr.placement === "todo", JSON.stringify(tr));
    check("one primary: take the placement quiz", (await primaries()) === 1 && /Take the placement quiz/.test(await text(`${card()} .book-next .btn-primary`)));
    check("with a way to skip it", (await count(`${card()} .book-next a:has-text("Skip and start studying")`)) === 1);
    await page.click(`${card()} summary:has-text("Manage this book")`);
    const manage = await text(`${card()} [data-testid="manage-placement"]`);
    check("manage: coverage as M of N concepts", /4 of 8 concepts have placement questions/.test(manage), manage);
    await page.click(`${card()} summary:has-text("Manage this book")`);
    await shot("placement-4-quiz-offered");
  });

  await step("the placement quiz: a run in progress offers Resume, not a second Begin", async () => {
    await page.click(`${card()} .book-next a:has-text("Take the placement quiz")`);
    await page.waitForSelector("button:has-text('Begin')");
    check("whole-book title", (await text("h1")) === "Placement quiz");
    await page.click("button:has-text('Begin')");
    await page.waitForSelector("[data-diagnostic-item]");
    // Leave mid-quiz and come back.
    await toLibrary();
    await page.click(`${card()} .book-next a:has-text("Take the placement quiz")`);
    await page.waitForSelector('[data-testid="placement-in-progress"]');
    check("Resume and Discard, no Begin", (await count("button:has-text('Resume')")) === 1 && (await count("button:has-text('Discard and start again')")) === 1 && (await count("button:has-text('Begin')")) === 0);
    await shot("placement-5-in-progress", false);
    await page.click("button:has-text('Resume')");
    const n = await answerAll();
    check("answered the quiz", n >= 1, String(n));
    await page.waitForSelector('[data-testid="diagnostic-summary"]');
    const sum = await text('[data-testid="diagnostic-summary"]');
    check("summary: what will not be taught", /Today will not ask you to read for|Every concept will be taught/.test(sum), sum.slice(0, 200));
    check("summary: the check only measures", /changes nothing about what you are taught/.test(sum) || /no spare unseen question/.test(sum), sum);
    check("summary: no false promise", !/safely be skipped/.test(sum));
    check("summary: Open Today is the primary step", /Open Today/.test(await text('[data-testid="diagnostic-summary"] .btn-primary')));
    await shot("placement-6-summary", false);
    await page.click('[data-testid="diagnostic-summary"] button:has-text("Back")');
    await page.waitForSelector("button:has-text('Begin')");
    await page.waitForTimeout(800);
    check("Back stays back: the summary does not return", (await count('[data-testid="diagnostic-summary"]')) === 0 && (await count("[data-diagnostic-item]")) === 0);
  });

  await step("after the quiz: Study today, and the trail shows it", async () => {
    await toLibrary();
    await waitNext("study");
    const tr = await trail();
    check("trail: placement done", tr.placement === "done", JSON.stringify(tr));
    check("one primary: Study today", (await primaries()) === 1 && /Study today/.test(await text(`${card()} .book-next .btn-primary`)));
    check("no top-up yet", (await count(`${card()} [data-testid="placement-topup"]`)) === 0);
  });

  await step("chapter 2 waits behind another job, and is not queued twice", async () => {
    await page.click(`${card()} summary:has-text("Manage this book")`);
    await page.click(`${card()} [data-testid="manage-map"] button`);
    await page.waitForSelector(`${card()} .job[data-job-status="running"]`, { timeout: 8000 });
    const row = `${card()} tr[data-chapter-id]:has-text("Chapter two")`;
    await page.click(`${row} button:has-text("Prepare")`);
    await page.waitForSelector(`${row}[data-chapter-state="queued"]`, { timeout: 8000 });
    check("row: waiting to start, no button", /Waiting to prepare/.test(await text(row)) && (await count(`${row} button`)) === 0);
    const chId = await page.getAttribute(row, "data-chapter-id");
    const before = await page.evaluate(() => window.__marginMock.jobs().then((js) => js.length));
    const again = await page.evaluate((id) => window.__marginMock.build(Number(id) > 0 ? Number(document.querySelector(`[data-chapter-id="${id}"]`).closest("[data-book-id]").dataset.bookId) : 0, { kind: "chapter", chapter_ids: [Number(id)] }), chId);
    const after = await page.evaluate(() => window.__marginMock.jobs().then((js) => js.length));
    check("asking again returns the same job", before === after && typeof again.job_id === "number", `${before} -> ${after}`);
    await shot("placement-7-queued");
    await page.click(`${row} td >> nth=0`).catch(() => {});
    await page.waitForSelector(`${row}[data-chapter-state="ready"]`, { timeout: 30000 });
  });

  await step("chapter 2 ready: a top-up on the card and on its page", async () => {
    await page.waitForSelector(`${card()} [data-testid="placement-topup"]`, { timeout: 10000 });
    const offer = await text(`${card()} [data-testid="placement-topup"]`);
    check("the card offers a top-up for chapter 2", /Chapter 2 is ready/.test(offer) && /Check what you already know in it/.test(offer), offer);
    check("still one primary button", (await primaries()) === 1);
    await shot("placement-8-topup");
    await page.click(`${card()} tr[data-chapter-id]:has-text("Chapter two") a:has-text("Open")`);
    await page.waitForSelector('[data-testid="chapter-topup"]');
    check("and the chapter page", /Check what you already know in it/.test(await text('[data-testid="chapter-topup"]')));
    await page.click('[data-testid="chapter-topup"] a');
  });

  await step("the top-up quiz covers chapter 2 only", async () => {
    await page.waitForSelector('[data-testid="placement-scope"]');
    check("scoped title", /Placement quiz: Chapter 2/.test(await text("h1")), await text("h1"));
    check("says it keeps the earlier result", /keeps what the earlier quiz found/.test(await text('[data-testid="placement-scope"]')));
    await shot("placement-9-topup-quiz", false);
    await page.click("button:has-text('Begin')");
    const n = await answerAll();
    check("a short quiz", n >= 1 && n <= 3, String(n));
    await page.waitForSelector('[data-testid="diagnostic-summary"]');
    await toLibrary();
    await page.waitForTimeout(500);
    check("the offer is gone", (await count(`${card()} [data-testid="placement-topup"]`)) === 0);
    check("still one primary: Study today", (await primaries()) === 1 && /Study today/.test(await text(`${card()} .book-next .btn-primary`)));
    await shot("placement-10-done");
  });

  await t.finish("placement");
})();
