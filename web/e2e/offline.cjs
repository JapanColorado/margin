// Offline practice against the MOCK build (see run.cjs), with the service worker on (?sw=1) so
// that the app can be reloaded while offline: download a batch of practice questions, go
// offline, practise from it (a wrong numeric answer, a right choice, written answers scored by
// the learner, a graph question placed with the number boxes), reload in the middle; then go
// online, sync, and see the real grades next to the provisional ones. Also: a sync whose answer
// was lost (the server says "duplicate"), and a refresh when nothing is waiting.
//
// "Offline" here is the browser's own offline mode (context.setOffline): navigator.onLine is
// false and the mock refuses every call, as the server would be unreachable.
//
// Screenshots into e2e/shots/. Exits non-zero on a failed check, a layout problem (see
// lib.cjs) or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open, fillAnswer } = require("./lib.cjs");

// Read a store of the app's IndexedDB database from the page.
const idb = (page, store) =>
  page.evaluate(
    (name) =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open("margin-offline");
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const all = req.result.transaction(name).objectStore(name).getAll();
          all.onsuccess = () => resolve(all.result);
          all.onerror = () => reject(all.error);
        };
      }),
    store,
  );

(async () => {
  const t = await open();
  const { page, ctx, BASE, check, text, count, shot, step } = t;
  const clickText = (label) => page.locator(`button:has-text("${label}")`).first().click();
  const confidence = (n) => page.locator(".conf-btn").nth(n - 1).click();
  const waitItem = (id) => page.waitForSelector(`.item-answer[data-item-id="${id}"]`);
  const book1 = 'section[data-book-id="1"]';
  const numeric = async (id, answer) => {
    await waitItem(id);
    await fillAnswer(page, ".input-answer", answer);
    await confidence(2);
    await clickText("Check");
    await page.waitForSelector('[data-testid="answer-result"]');
    const result = await text('[data-testid="answer-result"]');
    await clickText("Next question");
    return result;
  };
  const selfScore = async (pct) => {
    await page.fill(".spot-check .percent-num", String(pct));
    await clickText("Save my score");
    await page.waitForSelector('[data-testid="spot-check-done"]');
  };

  // ---------------------------------------------------------------- online: download
  await step("download a batch of practice", async () => {
    await page.goto(BASE + "/today?sw=1");
    await page.waitForSelector(`${book1} [data-testid="to-offline"]`);
    check("the tile offers to keep practice on the device", /Practise offline/.test(await text(`${book1} [data-testid="to-offline"]`)));
    await page.click(`${book1} [data-testid="to-offline"]`);
    await page.waitForSelector('[data-testid="offline-card"]');
    await page.waitForSelector('html[data-sw="ready"]', { timeout: 30000 });
    const card = await text('[data-testid="offline-card"]');
    check("says honestly where the answers go", /stored on the device in encoded form/.test(card) && /Reading, the apprentice and missions need the server/.test(card), card.slice(0, 160));
    await page.click('[data-testid="offline-download"]');
    await page.waitForSelector('[data-testid="offline-stored"]');
    const stored = await text('[data-testid="offline-stored"]');
    check("says what is stored, and when", /5 practice questions stored on this device, downloaded/.test(stored), stored);
    const bundles = await idb(page, "bundles");
    const b = bundles[0];
    check("the batch is in IndexedDB, in Practice's order", bundles.length === 1 && b.book_id === 1 && /^\d{4}-/.test(b.bundle.generated_at) && b.bundle.batch.map((e) => e.item.item_id).join() === "5201,5202,5203,5503,5607", JSON.stringify(b.bundle.batch.map((e) => e.item.item_id)));
    const first = b.bundle.batch[0];
    check("answers travel sealed (encoded), not in the item itself", typeof first.sealed === "string" && !/0\.16/.test(JSON.stringify(first.item)) && JSON.parse(Buffer.from(first.sealed, "base64").toString()).exact === 0.16, first.sealed.slice(0, 30));
    await shot("offline-1-downloaded");
    await page.click('[data-testid="offline-remove"]');
    await page.waitForSelector('[data-testid="offline-download"]');
    check("Remove deletes it from the device", (await idb(page, "bundles")).length === 0);
    await page.click('[data-testid="offline-download"]');
    await page.waitForSelector('[data-testid="offline-stored"]');
  });

  // ---------------------------------------------------------------- offline: Today
  await step("offline: Today offers the stored practice", async () => {
    await ctx.setOffline(true);
    await page.waitForSelector('[data-testid="offline-today"]');
    check("Today says the server cannot be reached and offers the stored practice", /cannot be reached/.test(await text('[data-testid="offline-today"]')) && (await text('[data-testid="offline-start"]')) === "Start practice");
    check("nothing that needs the server is offered", (await count('[data-testid="continue-reading"]')) === 0 && (await count('[data-testid="to-offline"]')) === 0);
    await shot("offline-2-today");
    await page.goto(BASE + "/today");
    await page.waitForSelector('[data-testid="offline-today"]');
    check("the app shell and /today work offline", /\/today$/.test(page.url()));
    await page.click('[data-testid="offline-start"]');
    await page.waitForURL(/\/books\/1\/offline$/);
  });

  // ---------------------------------------------------------------- offline practice
  await step("offline practice: a numeric wrong, a choice right", async () => {
    await page.waitForSelector('[data-testid="offline-banner"]');
    check("the banner says what is checked where", /Offline practice\./.test(await text('[data-testid="offline-banner"]')) && /real grade when you sync/.test(await text('[data-testid="offline-banner"]')));
    await waitItem(5201);
    check("the same Practice page", (await count('[data-testid="practice-counts"]')) === 1 && (await text('[data-testid="reason-tag"]')) === "due");
    check("confidence taps still say what they stand for (from the batch)", /Unsure\s*~40%/.test(await text(".confidence")), await text(".confidence"));
    check("nothing that needs the server: no report button", (await count('.item-answer button:has-text("Report")')) === 0);
    await fillAnswer(page, ".input-answer", "abc");
    await confidence(2);
    await clickText("Check");
    await page.waitForSelector(".field-error");
    check("an unreadable number is refused on the device, as the server would", /Could not read/.test(await text(".field-error")), await text(".field-error"));
    const wrong = await numeric(5201, "0.2");
    check("numeric: a wrong answer is graded wrong, with the exact value", /Not quite/.test(wrong) && /exact 0\.16/.test(wrong), wrong);
    await waitItem(5202);
    await page.locator(".choice").nth(2).click();
    await confidence(3);
    await clickText("Check");
    await page.waitForSelector('[data-testid="answer-result"]');
    check("choice: graded on the device", /Correct/.test(await text('[data-testid="answer-result"]')) && (await count(".choice.is-right")) === 1);
    check("no learner-model note offline", (await count('[data-testid="learner-note"]')) === 0);
    await shot("offline-3-choice");
    await clickText("Next question");
  });

  await step("offline practice: a written answer is self-scored for now", async () => {
    await waitItem(5203);
    await page.fill(".item-answer textarea", "The host knows where the car is and never opens that door. My first pick stays at 1/3, so the other door has 2/3.");
    await confidence(2);
    await clickText("Check");
    await page.waitForSelector('[data-testid="free-grade"]');
    check("not graded: says the grade comes with the sync", /Graded when you sync/.test(await text('[data-testid="answer-result"]')));
    check("model answer and the key points are shown, unmarked", /Model answer/.test(await text('[data-testid="free-grade"]')) && (await count(".rubric .is-open")) === 2);
    check("must give a provisional score before moving on", (await page.locator('.item-answer button:has-text("Next question")').isDisabled()) && /cannot be graded without the server/.test(await text(".spot-check")));
    await selfScore(80);
    check("own score kept as provisional", /provisional/.test(await text('[data-testid="spot-check-done"]')), await text('[data-testid="spot-check-done"]'));
    await shot("offline-4-written");
    await clickText("Next question");
    await waitItem(5503);
  });

  await step("offline practice: a reload resumes where it was", async () => {
    await page.reload();
    await waitItem(5503);
    check("after a reload, offline, the next question not answered", (await count('[data-testid="offline-banner"]')) === 1);
    await page.fill(".item-answer textarea", "Each spin is independent: the wheel has no memory of the last ones.");
    await confidence(2);
    await clickText("Check");
    await page.waitForSelector('[data-testid="free-grade"]');
    await selfScore(50);
    await clickText("Next question");
  });

  await step("offline practice: a graph question placed with the number boxes", async () => {
    await waitItem(5607);
    check("graph offline: Check waits for a point", await page.locator('.item-answer button:has-text("Check")').isDisabled());
    await page.fill('[data-testid="place-x"]', "29");
    await page.fill('[data-testid="place-y"]', "42");
    await confidence(2);
    await clickText("Check");
    await page.waitForSelector('[data-testid="answer-result"]');
    check("graph offline: graded on the device by the 6% rule", /Correct/.test(await text('[data-testid="answer-result"]')) && /Where it belongs: Quantity \(units\) 30, Price \(dollars\) 40/.test(await text('[data-testid="figure-readout"]')), await text('[data-testid="answer-result"]'));
    await shot("offline-5-graph");
    await clickText("Next question");
    await page.waitForSelector('[data-testid="practice-done"]');
    const [run] = await idb(page, "sessions");
    const g = run.events.find((e) => e.item_id === 5607);
    check("the answers are logged in the contract's form, each with its time", run.events.length === 5 && run.events.every((e) => e.type === "answer" && /^\d{4}-\d\d-\d\dT/.test(e.ts) && e.context === "review"), JSON.stringify(run.events.map((e) => [e.item_id, e.context])));
    check("the graph answer carries the point, not text", !!g && g.graph && g.graph.x === 29 && g.graph.y === 42 && g.text === undefined, JSON.stringify(g));
    await page.locator('[data-testid="practice-done"] a:has-text("Back to Today")').click();
    await page.waitForSelector('[data-testid="offline-today"]');
    check("still offline: every stored question answered, the answers wait", /Every question stored on this device has been answered/.test(await text('[data-testid="offline-nothing"]')) && /5 offline answers wait/.test(await text('[data-testid="offline-waiting"]')), await text('[data-testid="offline-today"]'));
  });

  // ---------------------------------------------------------------- back online: sync
  let lost = null;
  await step("online again: sync, real grades beside the provisional ones", async () => {
    lost = (await idb(page, "sessions"))[0];
    await ctx.setOffline(false);
    await page.waitForSelector(`${book1} [data-testid="to-offline"]`, { timeout: 15000 });
    check("Today is back, the tile says there is something to sync", /Offline answers to sync/.test(await text(`${book1} [data-testid="to-offline"]`)) && (await count(`${book1} [data-testid="door-practice"]`)) === 1);
    await page.click(`${book1} [data-testid="to-offline"]`);
    await page.waitForSelector('[data-testid="offline-to-sync"]');
    check("five answers to sync", /5 offline answers to sync/.test(await text('[data-testid="offline-to-sync"]')), await text('[data-testid="offline-to-sync"]'));
    await shot("offline-6-to-sync");
    await page.click('[data-testid="offline-sync"]');
    await page.waitForSelector('[data-testid="sync-report"]', { timeout: 30000 });
    const summary = await text('[data-testid="sync-summary"]');
    check("what was sent and how it was graded", /5 answers sent/.test(summary) && /3 of 4 graded right/.test(summary), summary);
    const rows = (await page.locator('[data-testid="sync-grades"] tbody tr').allTextContents()).map((r) => r.replace(/\s+/g, " "));
    check("two written answers, each with the learner's score and the grader's", rows.length === 2 && /80%.*100%.*2 of 2 met/.test(rows[0]) && /50%.*unreachable: yours stands/.test(rows[1]), rows.join(" | "));
    check("nothing failed to replay", (await count('[data-testid="sync-failed"]')) === 0);
    check("the stored answers are gone from the device", (await idb(page, "sessions")).length === 0 && (await count('[data-testid="offline-to-sync"]')) === 0);
    await shot("offline-7-synced");
    await page.click('[data-testid="sync-refresh"]');
    await page.waitForSelector('[data-testid="offline-error"]');
    check("refreshing with nothing waiting stores nothing, and says so", /No practice question is waiting/.test(await text('[data-testid="offline-error"]')) && (await idb(page, "bundles")).length === 0, await text('[data-testid="offline-error"]'));
  });

  await step("a sync whose answer was lost: the server says duplicate, the log is dropped", async () => {
    // Put the run back as if the first sync's response had never arrived.
    await page.evaluate(
      (record) =>
        new Promise((resolve, reject) => {
          const req = indexedDB.open("margin-offline");
          req.onsuccess = () => {
            const tx = req.result.transaction("sessions", "readwrite");
            tx.objectStore("sessions").put(record);
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
          };
        }),
      lost,
    );
    // Moving within the app keeps the mock's memory of what it has synced (a reload would not).
    await page.keyboard.press("Escape");
    await page.locator('.nav a:has-text("Library")').click();
    await page.waitForSelector("[data-book-id='1']");
    await page.locator('.nav a:has-text("Today")').click();
    await page.click(`${book1} [data-testid="to-offline"]`);
    await page.waitForSelector('[data-testid="offline-to-sync"]');
    await page.click('[data-testid="offline-sync"]');
    await page.waitForSelector('[data-testid="sync-report"]');
    check("treated as already synced", /had already been synced, so nothing was sent twice/.test(await text('[data-testid="sync-report"]')) && (await idb(page, "sessions")).length === 0);
  });

  await t.finish("offline practice");
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
