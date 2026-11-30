// Offline sessions against the MOCK build (see run.cjs), with the service worker on (?sw=1) so
// that the app can be reloaded while offline: download the bundle, go offline, run a whole
// session from it (a wrong and a right numeric answer, a choice, a prediction on a concept,
// written answers scored by the learner, a mission, the oral prompt), reload in the middle,
// close; then go online, sync, and see the real grades next to the provisional ones. Also: a
// sync whose answer was lost (the server says "duplicate"), and the second, provisional
// session with a drawn scene explored without the server.
//
// "Offline" here is the browser's own offline mode (context.setOffline): navigator.onLine is
// false and the mock refuses every call, as the server would be unreachable.
//
// Screenshots into e2e/shots/. Exits non-zero on a failed check, a layout problem (see
// lib.cjs) or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open } = require("./lib.cjs");

// Read a store of the app's IndexedDB database from the page.
const idb = (page, store) =>
  page.evaluate(
    (name) =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open("crucible-offline");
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
  const numeric = async (id, answer, next = "Next question") => {
    await waitItem(id);
    await page.fill(".input-answer", answer);
    await confidence(2);
    await clickText("Check");
    await page.waitForSelector('[data-testid="answer-result"]');
    const result = await text('[data-testid="answer-result"]');
    await page.locator(`.item-answer button:has-text("${next}"), .item-answer button:has-text("Finish")`).first().click();
    return result;
  };
  const selfScore = async (pct) => {
    await page.fill(".spot-check .percent-num", String(pct));
    await clickText("Save my score");
    await page.waitForSelector('[data-testid="spot-check-done"]');
  };

  // ---------------------------------------------------------------- online: download
  await step("download the next two sessions", async () => {
    await page.goto(BASE + "/books/1/today?sw=1");
    await page.waitForSelector('[data-testid="to-offline"]');
    await page.click('[data-testid="to-offline"]');
    await page.waitForSelector('[data-testid="offline-card"]');
    await page.waitForSelector('html[data-sw="ready"]', { timeout: 30000 });
    const card = await text('[data-testid="offline-card"]');
    check("says honestly where the answers go", /stored on the device in encoded form/.test(card) && /Written answers and Spot the mistake need the server/.test(card), card.slice(0, 140));
    await page.click('[data-testid="offline-download"]');
    await page.waitForSelector('[data-testid="offline-stored"]');
    const stored = await text('[data-testid="offline-stored"]');
    check("says what is stored, when, and that the second is provisional", /2 sessions stored on this device, downloaded/.test(stored) && /The second is provisional/.test(stored), stored);
    const bundles = await idb(page, "bundles");
    const b = bundles[0];
    const first = b.bundle.sessions[0];
    check("the bundle is in IndexedDB with its time", bundles.length === 1 && b.book_id === 1 && /^\d{4}-/.test(b.bundle.generated_at) && b.bundle.sessions.length === 2 && b.bundle.sessions[1].provisional === true);
    check("no apprentice block offline", !first.blocks.some((x) => x.type === "apprentice") && first.blocks.some((x) => x.type === "mission") && first.blocks.some((x) => x.type === "oral"), first.blocks.map((x) => x.type).join(" "));
    const sealed = first.items["5201"].sealed;
    check("answers travel sealed (encoded), not in the item itself", typeof sealed === "string" && !/0\.16/.test(JSON.stringify(first.items["5201"].view)) && JSON.parse(Buffer.from(sealed, "base64").toString()).exact === 0.16, sealed.slice(0, 30));
    await shot("offline-1-downloaded");
    await page.click('[data-testid="offline-remove"]');
    await page.waitForSelector('[data-testid="offline-download"]');
    check("Remove deletes it from the device", (await idb(page, "bundles")).length === 0);
    await page.click('[data-testid="offline-download"]');
    await page.waitForSelector('[data-testid="offline-stored"]');
  });

  // ---------------------------------------------------------------- offline: Today
  await step("offline: Today offers the stored session", async () => {
    await ctx.setOffline(true);
    await page.waitForSelector('[data-testid="offline-today"]');
    check("Today says the server cannot be reached and offers the stored session", /cannot be reached/.test(await text('[data-testid="offline-today"]')) && (await text('[data-testid="offline-start"]')) === "Start the offline session");
    check("nothing that needs the server is offered", (await count('button:has-text("Start session")')) === 0 && (await count('[data-testid="entries"]')) === 0);
    await shot("offline-2-today");
    await page.goto(BASE + "/today"); // the bare route cannot list the books: it goes to the last one
    await page.waitForSelector('[data-testid="offline-today"]');
    check("the app shell and /today work offline", /\/books\/1\/today$/.test(page.url()));
    await page.click('[data-testid="offline-start"]');
    await page.waitForSelector('[data-testid="forecast-block"]');
  });

  // ---------------------------------------------------------------- the offline session
  await step("offline session: forecast, numeric wrong and right, choice", async () => {
    check("banner says what kind of session this is", /Offline session\./.test(await text('[data-testid="offline-banner"]')) && /real grade when you sync/.test(await text('[data-testid="offline-banner"]')));
    check("same session page: one segment per block, no apprentice", (await count(".strip li")) === 9, `${await count(".strip li")} segments`);
    await page.fill(".percent-num", "70");
    await clickText("Lock in forecast");
    await waitItem(5201);
    check("confidence taps still say what they stand for (from the bundle)", /Unsure\s*~40%/.test(await text(".confidence")), await text(".confidence"));
    await page.fill(".input-answer", "abc");
    await confidence(2);
    await clickText("Check");
    await page.waitForSelector(".field-error");
    check("an unreadable number is refused on the device, as the server would", /Could not read/.test(await text(".field-error")), await text(".field-error"));
    const wrong = await numeric(5201, "0.2");
    check("numeric: a wrong answer is graded wrong, with the exact value", /Not quite/.test(wrong) && /exact 0\.16/.test(wrong), wrong);
    await waitItem(5202);
    check("no learner-model note offline", (await count('[data-testid="learner-note"]')) === 0);
    await page.locator(".choice").nth(2).click();
    await confidence(3);
    await clickText("Check");
    await page.waitForSelector('[data-testid="answer-result"]');
    check("choice: graded on the device", /Correct/.test(await text('[data-testid="answer-result"]')) && (await count(".choice.is-right")) === 1);
    await shot("offline-3-choice");
    await clickText("Next question");
  });

  await step("offline session: a written answer is self-scored for now", async () => {
    await waitItem(5203);
    await page.fill(".item-answer textarea", "The host knows where the car is and never opens that door. My first pick stays at 1/3, so the other door has 2/3.");
    await confidence(2);
    await clickText("Check");
    await page.waitForSelector('[data-testid="free-grade"]');
    check("not graded: says the grade comes with the sync", /Graded when you sync/.test(await text('[data-testid="answer-result"]')));
    check("model answer and the key points are shown, unmarked", /Model answer/.test(await text('[data-testid="free-grade"]')) && (await count(".rubric .is-open")) === 2);
    check("must give a provisional score before moving on", (await page.locator('.item-answer button:has-text("Finish reviews")').isDisabled()) && /cannot be graded without the server/.test(await text(".spot-check")));
    await selfScore(80);
    check("own score kept as provisional", /provisional/.test(await text('[data-testid="spot-check-done"]')), await text('[data-testid="spot-check-done"]'));
    await shot("offline-4-written");
    await clickText("Finish reviews");
    await page.waitForSelector(".item-title");
  });

  await step("offline session: nothing is lost on a reload", async () => {
    const before = await idb(page, "sessions");
    check("every step is already on the device", before.length === 1 && before[0].status === "active" && before[0].events.map((e) => e.type).join(" ") === "forecast answer block_done answer block_done answer block_done", before[0].events.map((e) => e.type).join(" "));
    await page.reload();
    await page.waitForSelector(".item-title");
    check("after a reload, offline, it resumes at the first block not done", (await text(".item-title")) === "At least one six" && (await count(".strip li.is-done")) === 2 && /New concept/.test(await text(".session-where")));
  });

  await step("offline session: a concept (predict, collide, explain, learn)", async () => {
    await page.fill(".input-answer", "1/6");
    await page.keyboard.press("Enter");
    await page.keyboard.press("3");
    await page.keyboard.press("Enter");
    await page.waitForSelector('.sim[data-sim-status="done"]', { timeout: 40000 });
    const verdict = await text('[data-testid="verdict"]');
    check("prediction: verdict worked out on the device", /Miss/.test(verdict) && /exact value is 0\.090909/.test(verdict), verdict);
    await shot("offline-5-concept");
    await clickText("Explain the gap");
    await page.waitForSelector(".card textarea");
    await page.fill(".card textarea", "Knowing only that one of them is a six leaves more cases than I counted.");
    await page.keyboard.press("Control+Enter");
    await page.waitForSelector("[data-scaffold]");
    check("instruction comes from the bundle, with the misconception that was hit", /eleven equally likely rolls|keeps 11 of them/.test(await text(".card")) && (await count(".callout-misconception")) === 1);
    await page.waitForTimeout(2200);
    check("no bridge offline (it needs a model)", (await count('[data-testid="bridge"]')) === 0);
    await clickText("Continue");
    await page.waitForSelector('[data-testid="reading-concept"]');
    check("a reading concept is served from the bundle", (await text('[data-testid="reading-concept"] h2')) === "Order of conditioning" && (await count('[data-testid="reading-concept"] .cite')) >= 1);
    await clickText("I've read it");
  });

  await step("offline session: self-explanation, practice, mission, oral", async () => {
    await page.waitForSelector('[data-testid="self-explain"]');
    const facts = await text('[data-testid="explain-facts"]');
    check("self-explanation shows the true value and the tempting answer from the bundle", /The true value\s*0\.66667/.test(facts) && /The tempting answer\s*0\.5/.test(facts), facts);
    await page.fill('[data-testid="self-explain"] textarea', "The tempting answer is one half, because two doors are left. That ignores that the host knows where the car is: his choice is evidence, and the other door carries 2/3.");
    await clickText("Hand it in");
    await page.waitForSelector('[data-testid="free-grade"]');
    check("self-explanation: key points shown, to be scored by hand", (await count(".rubric .is-open")) === 2 && /Why 0\.5 is tempting/.test(await text('[data-testid="self-explain"]')));
    await selfScore(60);
    await clickText("Continue");

    check("practice: right answers are graded right", /Correct/.test(await numeric(5101, "1/3")) && /Correct/.test(await numeric(5001, "2/3")) && /Correct/.test(await numeric(5102, "27%", "Finish practice")));

    await page.waitForSelector('[data-testid="mission-case"][data-case="1"]');
    check("mission: pair type withheld", (await count('[data-testid="pair-type"]')) === 0);
    await page.locator('.choice:has-text("Multiply")').click();
    await page.fill(".input-answer", "0.06");
    await confidence(2);
    await clickText("Commit");
    await page.waitForSelector('[data-testid="mission-result"]');
    check("mission 1: right idea, right number", /Right idea/.test(await text('[data-testid="mission-result"]')) && /Right number/.test(await text('[data-testid="mission-result"]')));
    await clickText("Next situation");
    await page.waitForSelector('[data-testid="mission-case"][data-case="2"]');
    await page.locator('.choice:has-text("Multiply")').click();
    await page.fill(".input-answer", "0.5");
    await confidence(3);
    await clickText("Commit");
    await page.waitForSelector('[data-testid="mission-result"]');
    check("mission 2: wrong idea, right number", /Wrong idea/.test(await text('[data-testid="mission-result"]')) && /Right number/.test(await text('[data-testid="mission-result"]')));
    await clickText("On to the last question");
    await page.waitForSelector('[data-testid="mission-boundary"]');
    check("mission: pair type told once both are answered", /looked alike but needed different tools/.test(await text('[data-testid="pair-type"]')));
    await page.fill('[data-testid="mission-boundary"] textarea', "It would not apply when the two checks are not independent, for example when QA re-runs the same scenarios. Then you need the conditional probability.");
    await clickText("Hand it in");
    await page.waitForSelector('[data-testid="free-grade"]');
    await selfScore(90);
    await shot("offline-6-mission-boundary");
    await clickText("Continue");

    await waitItem(5204);
    await page.fill('[data-testid="transcript-text"]', "Independent means one outcome does not change the probability of the other. The wheel has no memory, so each spin has the same chances.");
    await confidence(2);
    await clickText("Check");
    await page.waitForSelector('[data-testid="free-grade"]');
    await selfScore(50);
    await clickText("Continue");
  });

  await step("offline session: close, the device's own summary", async () => {
    await page.waitForSelector('[data-testid="close-block"]');
    check("close asks only for what the log can carry", (await count('[data-testid="close-block"] .percent')) === 0 && (await count('[data-testid="close-block"] details')) === 0);
    await page.locator(".rating button").nth(3).click();
    await page.locator('[data-testid="close-block"] button:has-text("End session")').click();
    await page.waitForSelector('[data-testid="offline-summary"]');
    const sum = await text('[data-testid="offline-summary"]');
    check("summary: what the device could check, and what waits", /5 of 7 answers the device could check were right/.test(sum) && /You forecast 70%/.test(sum) && /4 written answers wait for the grader/.test(sum) && /has not reached the server yet/.test(sum), sum.slice(0, 260));
    await shot("offline-7-summary");
    await page.locator('a:has-text("Back to Today")').first().click();
    await page.waitForSelector('[data-testid="offline-today"]');
    check("still offline: the session waits, the second stored one is on offer", /1 finished offline session waits/.test(await text('[data-testid="offline-waiting"]')) && (await text('[data-testid="offline-start"]')) === "Start the offline session");
    const [s] = await idb(page, "sessions");
    const types = new Set(s.events.map((e) => e.type));
    check("the log is in the contract's form: every kind of event, each with its time", ["forecast", "predict", "explain", "answer", "self_explain", "mission_case", "mission_boundary", "block_done"].every((k) => types.has(k)) && s.events.every((e) => /^\d{4}-\d\d-\d\dT/.test(e.ts)) && s.status === "done" && s.want_to_return === 4, [...types].join(" "));
    const oral = s.events.find((e) => e.type === "answer" && e.item_id === 5204);
    const pred = s.events.find((e) => e.type === "predict");
    check("events carry what the server needs to replay them", s.events[0].score === 0.7 && oral.context === "review" && oral.spoken === false && pred.item_id === 10021 && pred.confidence === 3 && s.blocks.length === 9 && s.sent_blocks.every((b) => b.done === false), JSON.stringify(pred));
  });

  // ---------------------------------------------------------------- back online: sync
  let lost = null;
  await step("online again: sync, real grades beside the provisional ones", async () => {
    lost = (await idb(page, "sessions"))[0];
    await ctx.setOffline(false);
    await page.waitForSelector('[data-testid="offline-to-sync"]', { timeout: 15000 });
    check("Today is back, with the session to sync", /1 offline session to sync/.test(await text('[data-testid="offline-to-sync"]')) && (await count('[data-testid="today-counts"]')) === 1);
    await shot("offline-8-to-sync");
    await page.click('[data-testid="offline-sync"]');
    await page.waitForSelector('[data-testid="sync-report"]', { timeout: 30000 });
    const summary = await text('[data-testid="sync-summary"]');
    check("the server's summary of the replayed session", /7 of 9 graded questions right/.test(summary) && /You forecast 70%/.test(summary), summary);
    const rows = await page.locator('[data-testid="sync-grades"] tbody tr').allTextContents();
    const flat = rows.map((r) => r.replace(/\s+/g, " "));
    check("four written answers, each with the learner's score and the grader's", rows.length === 4 && /80%.*100%.*2 of 2 met/.test(flat[0]) && /Explain it yourself.*60%.*100%/.test(flat[1]) && /Apply it.*90%.*100%/.test(flat[2]) && /50%.*67%.*2 of 3 met/.test(flat[3]), flat.join(" | "));
    check("nothing failed to replay", (await count('[data-testid="sync-failed"]')) === 0);
    check("the stored log is gone from the device", (await idb(page, "sessions")).length === 0 && (await count('[data-testid="offline-to-sync"]')) === 0);
    check("suggests refreshing the stored sessions (the second was provisional)", /composed before this sync/.test(await text('[data-testid="sync-done"]')));
    await page.waitForSelector('[data-testid="done-today"]');
    check("Today now knows about the session", /Today's session is done/.test(await text('[data-testid="done-today"]')));
    await shot("offline-9-synced");
    await page.click('[data-testid="sync-refresh"]');
    await page.waitForFunction(() => !/used/.test(document.querySelector('[data-testid="offline-stored"]')?.textContent || "used"));
    check("refreshed: a new bundle, nothing used", (await idb(page, "bundles"))[0].used === 0);
  });

  await step("a sync whose answer was lost: the server says duplicate, the log is dropped", async () => {
    // Put the session back as if the first sync's response had never arrived.
    await page.evaluate(
      (record) =>
        new Promise((resolve, reject) => {
          const req = indexedDB.open("crucible-offline");
          req.onsuccess = () => {
            const tx = req.result.transaction("sessions", "readwrite");
            tx.objectStore("sessions").put(record);
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
          };
        }),
      lost,
    );
    await page.locator('.nav a:has-text("Library")').click();
    await page.waitForSelector("[data-book-id='1']");
    await page.locator("[data-book-id='1'] a:has-text('Today')").click();
    await page.waitForSelector('[data-testid="offline-to-sync"]');
    await page.click('[data-testid="offline-sync"]');
    await page.waitForSelector('[data-testid="sync-report"]');
    check("treated as already synced", /had already been synced, so nothing was sent twice/.test(await text('[data-testid="sync-report"]')) && (await idb(page, "sessions")).length === 0);
  });

  // ---------------------------------------------------------------- the second, provisional session: a scene offline
  await step("the provisional session: a scene explored without the server", async () => {
    await ctx.setOffline(true);
    await page.waitForSelector('[data-testid="offline-start"]');
    await page.click('[data-testid="offline-start"]');
    await page.waitForSelector('[data-testid="forecast-block"]');
    await page.fill(".percent-num", "60");
    await clickText("Lock in forecast");
    // The first stored session was used before the refresh, so this is the new bundle's first.
    await waitItem(5201);
    await page.locator('.session-tools button:has-text("End")').click();
    await page.waitForSelector('[data-testid="close-block"]');
    await page.locator('[data-testid="close-block"] button:has-text("End session")').click();
    await page.waitForSelector('[data-testid="offline-summary"]');
    check("an offline session can be ended early", /Nothing the device could check/.test(await text('[data-testid="offline-summary"]')));
    await page.locator('a:has-text("Back to Today")').first().click();
    await page.waitForSelector('[data-testid="offline-start"]');
    await page.click('[data-testid="offline-start"]');
    await page.waitForSelector('[data-testid="forecast-block"]');
    check("the second stored session says it is provisional", /composed ahead of time/.test(await text('[data-testid="offline-banner"]')));
    await page.fill(".percent-num", "60");
    await clickText("Lock in forecast");
    await numeric(5501, "0.15");
    await numeric(5504, "8/52", "Finish reviews");
    await page.waitForSelector('.sim-scene[data-sim-status="done"]');
    check("scene offline: drawn in the sandbox, answer withheld", (await page.getAttribute(".sim-scene", "data-scene-withheld")) === "1");
    await page.fill(".input-answer", "48");
    await page.keyboard.press("Enter");
    await page.keyboard.press("2");
    await page.keyboard.press("Enter");
    await page.waitForSelector('.sim-scene[data-scene-settled="1"]', { timeout: 10000 });
    check("scene offline: a hit, judged on the device", /Hit/.test(await text('[data-testid="verdict"]')));
    await clickText("See why it works");
    await page.waitForSelector('.sim-scene[data-scene-mode="explore"][data-sim-status="done"]');
    await page.locator("#param-t").fill("24");
    await page.waitForSelector('[data-testid="scene-exact-note"]');
    check("explore offline: the drawing's own value, and it says the exact check needs the server", (await text('.sim-scene [data-testid="sim-estimate"]')) === "56" && /exact check for this setting needs the server/.test(await text('[data-testid="scene-exact-note"]')), await text('[data-testid="scene-exact-note"]'));
    await shot("offline-10-scene-explore");
    await ctx.setOffline(false);
  });

  await t.finish("offline sessions");
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
