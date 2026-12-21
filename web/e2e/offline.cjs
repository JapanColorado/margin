// Offline practice against the MOCK build (see run.cjs), with the service worker on (?sw=1) so
// that the app can be reloaded while offline: on Practice, keep the questions of the scope picked
// there (cards and concept problems); answer one of them online, which offline practice then
// skips; go offline; practise from what is kept (cards of every type, a short answer rated by the
// learner, concept problems with numbers, choices, written answers and a graph), reloading in the
// middle; come back online, where the answers sync by themselves; check the counts went up by
// exactly what was answered; then send the same answers again (a lost response) and check that
// nothing doubled.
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

// What the (mock) server holds: XP, reviews of the batch's cards, answers today.
const tally = (page, cardIds) =>
  page.evaluate(async (ids) => {
    const m = window.__marginMock;
    const r = await m.rewards();
    let reviews = 0;
    const sources = [];
    for (const id of ids) {
      const c = await m.card(id);
      reviews += c.reviews.length;
      sources.push(...c.reviews.map((x) => `${id}:${x.source}:${x.reviewed_at.slice(0, 16)}`));
    }
    const c = (await m.practiceNext({})).counts;
    return { xp: r.xp, reviews, today: c.answered_today, sources };
  }, cardIds);

(async () => {
  const t = await open();
  const { page, ctx, BASE, check, text, count, shot, step } = t;
  const card = '[data-testid="card"]';
  const clickText = (label) => page.locator(`button:has-text("${label}")`).first().click();
  const current = () =>
    page.evaluate(() => {
      const c = document.querySelector('[data-testid="card"]');
      const i = document.querySelector(".item-answer[data-item-id]");
      return c ? `card:${c.getAttribute("data-card-id")}` : i ? `item:${i.getAttribute("data-item-id")}` : "";
    });
  const moved = (was) =>
    page.waitForFunction(
      (w) => {
        const c = document.querySelector('[data-testid="card"]');
        const i = document.querySelector(".item-answer[data-item-id]");
        const now = c ? `card:${c.getAttribute("data-card-id")}` : i ? `item:${i.getAttribute("data-item-id")}` : "";
        return now !== w || !!document.querySelector('[data-testid="practice-done"]');
      },
      was,
    );

  // One question, whatever it is. Returns what was answered ("card:3", "item:5201") and its type.
  const seen = new Set();
  const answerOne = async ({ offline }) => {
    await page.waitForSelector(`${card}, .item-answer, [data-testid="practice-done"]`);
    if (await count('[data-testid="practice-done"]')) return null;
    const was = await current();
    let type;
    if (await count(card)) {
      type = await page.getAttribute(card, "data-card-type");
      if (offline) check(`${type}: no edit, flag or suspend offline (they need the server)`, (await count('[data-testid="card-flag"]')) === 0 && (await count('[data-testid="card-edit"]')) === 0);
      check(`${type}: nothing of the answer before the attempt`, (await count('[data-testid="card-result"]')) === 0 && (await count('[data-testid="card-back"]')) === 0);
      if (["self_check", "both_ways", "fill_in", "image_labels", "custom"].includes(type)) {
        if (type === "custom") check("note type: its front only, before the answer is shown", (await count('[data-testid="note-face"][data-side="front"]')) === 1 && (await count('[data-testid="note-face"][data-side="back"]')) === 0);
        await page.locator('[data-testid="card-reveal"]').click();
        await page.waitForSelector('[data-testid="card-result"]');
        if (type === "custom") check("note type: the back shown in the front's place", (await count('[data-testid="note-face"][data-side="back"]')) === 1 && (await count('[data-testid="note-face"][data-side="front"]')) === 0);
        if (!seen.has(type)) await shot(`offline-card-${type}`);
        await page.locator('[data-testid="rate-3"]').click();
      } else {
        if (type === "choice") await page.locator(`${card} .choice`).first().click();
        else if (type === "truefalse") await page.locator(`${card} .choice:has-text("True")`).click();
        else if (type === "calculation") {
          if (offline) {
            await fillAnswer(page, `${card} .input-answer`, "abc");
            await page.locator(`${card} .conf-btn`).nth(2).click();
            await page.locator('[data-testid="card-check"]').click();
            await page.waitForSelector(`${card} [role="alert"]`);
            const said = await text(`${card} [role="alert"]`);
            check("calculation: an unreadable number is refused on the device, and nothing is recorded", /read/i.test(said) && (await count('[data-testid="card-result"]')) === 0 && (await idb(page, "events")).every((q) => q.event.card_id !== 3), said);
          }
          await fillAnswer(page, `${card} .input-answer`, "1/3");
        } else if (type === "short_answer") await page.fill(`${card} textarea`, "The process that produced the evidence changes how likely it is under each hypothesis.");
        await page.locator(`${card} .conf-btn`).nth(2).click();
        await page.locator('[data-testid="card-check"]').click();
        await page.waitForSelector('[data-testid="card-result"]');
        const rated = (await count('[data-testid="card-rated"]')) ? await text('[data-testid="card-rated"]') : "";
        if (type === "calculation") check("calculation: right at 95% is Easy, graded where it was answered", /Rated Easy/.test(rated), rated);
        if (type === "choice") check("choice: right and wrong marked", (await count(".choice.is-right")) === 1);
        if (type === "short_answer" && offline) {
          check("short answer offline: not graded here, the learner rates it and the rating stands", /without a connection/.test(await text('[data-testid="card-pending"]')) && /your rating stands/.test(await text('[data-testid="card-pending"]')), await text('[data-testid="card-pending"]'));
          check("short answer offline: the model answer and what a full answer covers, after the attempt", /Model answer/.test(await text('[data-testid="card-result"]')) && /A full answer covers/.test(await text('[data-testid="card-result"]')) && !rated);
          if (!seen.has(type)) await shot("offline-card-short_answer");
          await page.locator('[data-testid="rate-3"]').click();
        } else {
          if (!seen.has(type)) await shot(`offline-card-${type}`);
          await page.locator(".rate.is-suggested").click();
        }
      }
    } else {
      const item = page.locator(".item-answer").first();
      const id = Number(await item.getAttribute("data-item-id"));
      type = (await item.locator("textarea").count()) ? "free" : (await item.locator(".choice").count()) ? "choice" : (await count('[data-testid="place-x"]')) ? "graph" : "numeric";
      if (id === 5201) check("the book's figure the question names is shown", (await item.locator('[data-testid="book-figure"] figcaption').innerText()) === "Figure 5.1");
      if (type === "numeric") await fillAnswer(page, ".item-answer .input-answer", id === 5201 ? "0.2" : "0.5");
      else if (type === "choice") await item.locator(".choice").nth(2).click();
      else if (type === "free") await item.locator("textarea").fill("The host knows where the car is and never opens that door. My first pick stays at 1/3, so the other door has 2/3.");
      else {
        check("graph: Check waits for a point", await page.locator('.item-answer button:has-text("Check")').isDisabled());
        await page.fill('[data-testid="place-x"]', "29");
        await page.fill('[data-testid="place-y"]', "42");
      }
      await item.locator(".conf-btn").nth(1).click();
      await item.locator('button:has-text("Check")').click();
      await page.waitForSelector('[data-testid="answer-result"], [data-testid="free-grade"]');
      const result = await text('[data-testid="answer-result"]');
      if (type === "numeric" && id === 5201) check("numeric: a wrong answer is graded wrong, with the exact value", /Not quite/.test(result) && /0\.16/.test(result), result);
      if (type === "choice") check("choice: graded where it was answered", /Correct/.test(result) && (await count(".choice.is-right")) === 1, result);
      if (type === "graph") check("graph: graded by the 6% rule", /Correct/.test(result), result);
      if (type === "free" && offline) {
        check("written answer: not graded offline, the grade comes with the sync", /Graded when you sync/.test(result) && /cannot be graded without the server/.test(await text(".spot-check")), result);
        check("written answer: the key points shown, unmarked", (await count(".rubric .is-open")) >= 1);
        if (!seen.has("free")) await shot("offline-written");
        await page.fill(".spot-check .percent-num", seen.has("free") ? "50" : "80");
        await clickText("Save my score");
        await page.waitForSelector('[data-testid="spot-check-done"]');
      } else if (await item.locator('button:has-text("Save my score")').count()) {
        await item.locator(".percent-num").fill("80");
        await item.locator('button:has-text("Save my score")').click();
        await page.waitForSelector('.item-answer button:has-text("Next question"):not([disabled])');
      }
      await page.locator('button:has-text("Next question")').click();
    }
    seen.add(type);
    await moved(was);
    return { key: was, type };
  };

  // ---------------------------------------------------------------- online: keep questions
  let stored = null;
  let cardIds = [];
  await step("keep the questions picked in Practice", async () => {
    await page.goto(BASE + "/practice?sw=1");
    await page.evaluate(() => localStorage.removeItem("margin.practice.scope"));
    await page.goto(BASE + "/practice");
    await page.waitForSelector('[data-testid="offline-keep"] [data-testid="offline-download"]');
    await page.waitForSelector('html[data-sw="ready"]', { timeout: 30000 });
    check("Practice offers to keep its questions for offline", /^Keep \d+ questions for offline$/.test(await text('[data-testid="offline-download"]')), await text('[data-testid="offline-download"]'));
    check("nothing kept yet, nothing to sync", (await count('[data-testid="offline-stored"]')) === 0 && (await count('[data-testid="offline-to-sync"]')) === 0);
    await page.click('[data-testid="offline-download"]');
    await page.waitForSelector('[data-testid="offline-stored"]');
    const [b] = await idb(page, "batch");
    const entries = b.batch.batch;
    const kinds = entries.map((e) => (e.kind === "item" ? `item:${e.item.item_id}` : `card:${e.card.id}:${e.card.type}`));
    check("the batch is on the device, cards and concept problems in Practice's order", entries.length >= 10 && entries[0].kind === "item" && entries.some((e) => e.kind === "card") && /^\d{4}-/.test(b.batch.generated_at), kinds.join(" "));
    const types = new Set(entries.filter((e) => e.kind === "card").map((e) => e.card.type));
    check("cards of every kind of answer", ["calculation", "self_check", "choice", "both_ways", "truefalse", "short_answer"].every((ty) => types.has(ty)), [...types].join());
    const first = entries[0];
    check("answers travel sealed (encoded), not in the question", typeof first.sealed === "string" && !/0\.16/.test(JSON.stringify(first.item)) && JSON.parse(Buffer.from(first.sealed, "base64").toString()).exact === 0.16, first.sealed.slice(0, 30));
    const calc = entries.find((e) => e.kind === "card" && e.card.type === "calculation");
    check("a card's answer is sealed too", !JSON.stringify(calc.card).includes('"answer"') && "answer" in JSON.parse(Buffer.from(calc.sealed, "base64").toString()));
    const kept = await text('[data-testid="offline-stored"]');
    check("says what is kept, and when", new RegExp(`^${entries.length} questions kept on this device`).test(kept), kept);
    await shot("offline-1-kept");
    await page.click('[data-testid="offline-remove"]');
    await page.waitForFunction(() => !document.querySelector('[data-testid="offline-stored"]'));
    check("Remove deletes it from the device", (await idb(page, "batch")).length === 0);
    await page.click('[data-testid="offline-download"]');
    await page.waitForSelector('[data-testid="offline-stored"]');
    [stored] = await idb(page, "batch");
    cardIds = stored.batch.batch.filter((e) => e.kind === "card").map((e) => e.card.id);
    await page.goto(BASE + "/today");
    await page.waitForSelector('[data-testid="offline-keep"] [data-testid="offline-stored"]');
    check("Today has the same control, once (no per-book tile)", (await count('[data-testid="offline-keep"]')) === 1 && /kept on this device/.test(await text('[data-testid="offline-stored"]')) && (await count('[data-testid="to-offline"]')) === 0);
  });

  // ---------------------------------------------------------------- online: one answered there
  let onlineKey = null;
  await step("a question answered online is skipped offline", async () => {
    await page.goto(BASE + "/practice");
    await page.locator('[data-testid="practice-start"]').click();
    const got = await answerOne({ offline: false });
    onlineKey = got.key;
    await page.waitForFunction(async (k) => {
      const all = await new Promise((resolve) => {
        const req = indexedDB.open("margin-offline");
        req.onsuccess = () => {
          const g = req.result.transaction("batch").objectStore("batch").getAll();
          g.onsuccess = () => resolve(g.result);
        };
      });
      return all[0] && all[0].online.includes(k);
    }, onlineKey);
    check("the device knows it was answered online", true, onlineKey);
  });

  // ---------------------------------------------------------------- offline
  await step("offline: Practice and Today offer what is kept", async () => {
    await page.goto(BASE + "/practice");
    await page.waitForSelector('[data-testid="offline-keep"]');
    await ctx.setOffline(true);
    await page.waitForSelector('[data-testid="offline-home"]');
    check("Practice says the server cannot be reached and offers the questions kept", /cannot be reached/.test(await text('[data-testid="offline-home"]')) && (await text('[data-testid="offline-start"]')) === "Start practice", await text('[data-testid="offline-home"]'));
    await shot("offline-2-practice");
    await page.goto(BASE + "/today");
    // Today was seen online, so it shows that copy (offline-browse.cjs), under the questions kept.
    await page.waitForSelector('[data-testid="offline-as-of"]');
    check("Today, opened offline from the cache, offers them too, over the page as last seen", (await count('[data-testid="offline-start"]')) === 1 && (await count('[data-testid="today-books"]')) === 1);
    await page.click('[data-testid="offline-start"]');
    await page.waitForURL(/\/practice\/offline$/);
    await page.waitForSelector('[data-testid="offline-banner"]');
    check("the banner says what is checked where", /Offline practice\./.test(await text('[data-testid="offline-banner"]')) && /when you sync/.test(await text('[data-testid="offline-banner"]')));
  });

  const offlineAnswers = [];
  await step("offline: cards of every type and concept problems, a reload in the middle", async () => {
    await page.waitForSelector(`${card}, .item-answer`);
    check("the question answered online is not asked again", (await current()) !== onlineKey, `${await current()} vs ${onlineKey}`);
    for (let i = 0; i < 40; i++) {
      if (i === 3) {
        const at = await current();
        await page.reload();
        await page.waitForSelector('[data-testid="offline-banner"]');
        await page.waitForSelector(`${card}, .item-answer`);
        check("a reload, offline, resumes at the next question not answered", (await current()) === at, `${await current()} vs ${at}`);
      }
      const got = await answerOne({ offline: true });
      if (!got) break;
      check(`no question twice: ${got.key}`, got.key !== onlineKey && !offlineAnswers.some((a) => a.key === got.key));
      offlineAnswers.push(got);
    }
    await page.waitForSelector('[data-testid="practice-done"]');
    check("every question kept has been answered, the page says the answers wait", /kept on this device has been answered/.test(await text('[data-testid="practice-done"]')), await text('[data-testid="practice-done"]'));
    check("every kept question but the one answered online", offlineAnswers.length === stored.batch.batch.length - 1, `${offlineAnswers.length} of ${stored.batch.batch.length}`);
    const types = new Set(offlineAnswers.map((a) => a.type));
    check("cards of several types and concept problems answered", ["calculation", "self_check", "choice", "truefalse", "short_answer", "free", "graph"].every((ty) => types.has(ty)), [...types].join());
    await shot("offline-3-done");
    const events = (await idb(page, "events")).sort((a, b) => a.seq - b.seq);
    const answers = events.filter((q) => q.event.kind === "item" || q.event.kind === "card");
    const rates = events.filter((q) => q.event.kind === "rate");
    const selfRated = offlineAnswers.filter((a) => ["self_check", "both_ways", "fill_in", "image_labels", "custom", "short_answer"].includes(a.type)).length;
    check("one event per answer, each with its id and time, in order", answers.length === offlineAnswers.length && events.every((q, i) => q.event.id && /^\d{4}-\d\d-\d\dT/.test(q.event.ts) && (i === 0 || q.event.ts >= events[i - 1].event.ts)), `${answers.length} answers, ${events.length} events`);
    check("a rating for each card rated by the learner (self-rated, and the short answer)", rates.length === selfRated, `${rates.length} vs ${selfRated}`);
    check("own scores for the written answers", events.filter((q) => q.event.kind === "score").length === offlineAnswers.filter((a) => a.type === "free").length);
    const g = answers.find((q) => q.event.kind === "item" && q.event.graph);
    check("the graph answer carries the point", !!g && g.event.graph.x === 29 && g.event.graph.y === 42, JSON.stringify(g && g.event));
    const calc = answers.find((q) => q.event.kind === "card" && q.event.verdict && q.event.response && q.event.response.text === "1/3");
    check("a card's verdict and rating go with it, worked out on the device", !!calc && calc.event.verdict === "correct" && calc.event.rating === 4, JSON.stringify(calc && calc.event));
  });

  // ---------------------------------------------------------------- back online: sync
  let lost = null;
  let after = null;
  await step("online again: the answers sync by themselves, counted once", async () => {
    lost = await idb(page, "events");
    const synced = await tally(page, cardIds).catch(() => null);
    check("the server has not seen them yet (it cannot be reached)", synced === null);
    await ctx.setOffline(false);
    // Online, still on offline practice: nothing is synced while it is on screen. (The mock's
    // memory began again with the reload offline, so "before" is read now.)
    const before = await tally(page, cardIds);
    check("nothing is synced while offline practice is on screen", !before.sources.some((x) => /:offline:/.test(x)) && (await idb(page, "events")).length === lost.length);
    await page.locator('[data-testid="practice-done"] a:has-text("Back to Practice")').click();
    await page.waitForSelector('[data-testid="sync-report"]', { timeout: 30000 });
    const summary = await text('[data-testid="sync-summary"]');
    const n = offlineAnswers.length;
    check("what was sent", new RegExp(`Synced .*: ${n} answers\\.`).test(summary), summary);
    const rows = (await page.locator('[data-testid="sync-grades"] tbody tr').allTextContents()).map((r) => r.replace(/\s+/g, " "));
    const written = offlineAnswers.filter((a) => a.type === "free").length;
    check("the written answers: the learner's score and the grader's", rows.length === written && rows.some((r) => /80%/.test(r)) && rows.every((r) => /%/.test(r)), rows.join(" | "));
    check("nothing failed", (await count('[data-testid="sync-failed"]')) === 0);
    check("the answers are gone from the device", (await idb(page, "events")).length === 0 && (await count('[data-testid="offline-to-sync"]')) === 0);
    await shot("offline-4-synced");
    after = await tally(page, cardIds);
    const cards = offlineAnswers.filter((a) => a.key.startsWith("card:")).length;
    check("each card answered offline has exactly one review more", after.reviews - before.reviews === cards, `${before.reviews} -> ${after.reviews}, ${cards} cards`);
    check("answers today went up by exactly the offline answers", after.today - before.today === n, `${before.today} -> ${after.today}, ${n} answers`);
    check("XP was earned for them", after.xp > before.xp, `${before.xp} -> ${after.xp}`);
  });

  await step("a sync whose response was lost: sent again, nothing doubles", async () => {
    // Put the answers back as if the first sync's response had never arrived.
    await page.evaluate(
      (records) =>
        new Promise((resolve, reject) => {
          const req = indexedDB.open("margin-offline");
          req.onsuccess = () => {
            const tx = req.result.transaction("events", "readwrite");
            for (const r of records) tx.objectStore("events").put(r);
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
          };
        }),
      lost,
    );
    // Moving within the app keeps the mock's memory of what it has applied (a reload would not).
    await page.locator('.nav a:has-text("Today")').click();
    await page.waitForSelector('[data-testid="today-books"]');
    await page.locator('.nav a:has-text("Practice")').click();
    await page.waitForSelector('[data-testid="offline-to-sync"]');
    check("the device says they are waiting", new RegExp(`${offlineAnswers.length} offline answers to sync`).test(await text('[data-testid="offline-to-sync"]')), await text('[data-testid="offline-to-sync"]'));
    await page.click('[data-testid="offline-sync"]');
    await page.waitForFunction(() => /not counted twice/.test(document.querySelector('[data-testid="sync-summary"]')?.textContent || ""));
    const summary = await text('[data-testid="sync-summary"]');
    check("treated as synced before", new RegExp(`${offlineAnswers.length} had been synced before`).test(summary) && (await idb(page, "events")).length === 0, summary);
    const again = await tally(page, cardIds);
    check("nothing doubled: reviews, answers today and XP as after the first sync", again.reviews === after.reviews && again.today === after.today && again.xp === after.xp, JSON.stringify([after.xp, after.reviews, after.today, again.xp, again.reviews, again.today]));
    await shot("offline-5-again");
  });

  await t.finish("offline practice");
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
