// Cards (/cards) against the MOCK build (see run.cjs; mock_cards.ts, mock_questions.ts):
// the browser with its sidebar and intro; Anki-style search (a deck, OR, a bad search, the help's
// examples); the columns chosen and remembered, sorting; paging through 2,400 more cards
// (?mockmany=1) quickly; the editor for every type with its live preview, a blank made from the
// selection and an image uploaded; a reported card marked fixed; a card's menu (right-click, or a
// long press on a phone: its items, Suspend and Unsuspend, Edit, Delete…; a selected row's acting
// on the selection, another row's on its card alone); bulk actions (tags, set due date, forget,
// move, suspend, delete) on a selection and on everything a search finds; decks made, renamed into
// another from a deck's menu, refused deletion while they hold cards and deleted when empty; on a
// phone, the list and the Browse drawer.
// Screenshots into e2e/shots/. Exits non-zero on a failed check, a layout problem (see lib.cjs)
// or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open } = require("./lib.cjs");

(async () => {
  const t = await open();
  const { page, BASE, VIEW, check, text, count, shot, step } = t;
  const phone = VIEW === "phone";
  const mock = (fn, arg) => page.evaluate(fn, arg);
  const rows = phone ? '[data-testid="card-list"] > li' : '[data-testid="card-table"] tbody tr';
  const rowCount = () => count(rows);
  const total = async () => Number(((await text('[data-testid="card-count"]')).match(/^([\d,]+)/) || ["", "-1"])[1].replace(/,/g, ""));
  const settle = async () => {
    await page.waitForTimeout(150);
    await page.waitForFunction(() => !/Searching/.test(document.querySelector('[data-testid="card-count"]')?.textContent || ""));
    await page.waitForTimeout(250);
  };
  const search = async (q) => {
    await page.fill('[data-testid="card-search"]', q);
    await page.press('[data-testid="card-search"]', "Enter");
    await page.waitForFunction((want) => new URLSearchParams(location.search).get("q") === want || (!want && !new URLSearchParams(location.search).get("q")), q);
    await settle();
  };
  const select = async (n) => {
    for (let i = 0; i < n; i++) await page.locator(`${rows} input[type=checkbox]`).nth(i).check();
    await page.waitForSelector('[data-testid="bulk-bar"]');
  };
  const bulkText = async (button, value) => {
    await page.click(`[data-testid="${button}"]`);
    await page.fill('[data-testid="bulk-text"]', value);
    await page.click('[data-testid="bulk-ok"]');
    await page.waitForSelector('[data-testid="bulk-dialog"]', { state: "detached" });
    await settle();
  };
  // In the browser's own order (newest first), so the rows ticked are the cards read here.
  const cardsOf = (q) => mock(async (q) => (await window.__marginMock.cards({ q, sort: "added", desc: true, limit: 500 })).cards, q);

  await step("the browser", async () => {
    await page.goto(BASE + "/cards");
    await page.waitForSelector(rows);
    await settle();
    check("Questions lit in the nav", (await text(".nav a.active")) === "Cards", await text(".nav a.active"));
    check("every card counted", (await total()) === (await mock(async () => (await window.__marginMock.cards({ limit: 1 })).total)));
    check("the search box shows Anki's syntax", /deck:Physics, tag:exam, is:due/.test(await page.getAttribute('[data-testid="card-search"]', "placeholder")));
    if (phone) {
      check("a phone shows a list, not the table", (await count('[data-testid="card-list"]')) === 1 && (await count('[data-testid="card-table"]')) === 0);
      check("sorting from a menu", (await count('[data-testid="sort-select"]')) === 1);
    } else {
      check("the usual columns", (await page.locator('[data-testid="card-table"] thead th').allTextContents()).map((s) => s.replace(/[▾▴]/g, "").trim()).join("|") === "|Question|Answer|Deck|Due|Interval|Recall chance|Created", (await page.locator('[data-testid="card-table"] thead th').allTextContents()).join("|"));
      check("newest first", (await page.getAttribute('th[aria-sort]', "aria-sort")) === "descending" && /Created/.test(await text("th[aria-sort]")));
      const shownDecks = await count('[data-testid^="side-deck-"]');
      check("the sidebar's decks, those inside folded", shownDecks >= 6 && (await count('.qside-fold[aria-expanded="true"]')) === 0 && (await count('.qside-fold[aria-expanded="false"]')) >= 4, String(shownDecks));
      await page.locator('.qside-fold[aria-label="Show the decks in Physics"]').click();
      check("a deck unfolded shows the decks in it", (await count('[data-testid^="side-deck-"]')) > shownDecks);
      await page.locator('.qside-fold[aria-label="Hide the decks in Physics"]').click();
    }
    // Coulomb's law: a formula in the question of its reverse side and in the answer of its front.
    const formulas = await page.locator(`${rows} .math-inline .katex`).count();
    const raw = await page.locator(rows).evaluateAll((els) => els.filter((el) => /\\dfrac|\$\\begin|\$F =/.test(el.innerText)).length);
    check("formulas in a row are drawn, not shown as TeX", formulas >= 2 && raw === 0, `${formulas} drawn, ${raw} rows with TeX`);
    await shot("questions-browser");
  });

  await step("search", async () => {
    await search("deck:Physics");
    const n = await rowCount();
    check("a deck and the decks inside it", n === 4 && (await total()) === 4, `${n} rows`);
    check("the URL keeps the search", new URL(page.url()).searchParams.get("q") === "deck:Physics");
    await search("deck:Physics or deck:Biology");
    check("or joins two searches", (await total()) === 6, String(await total()));
    await search("-is:new deck:Physics");
    check("a minus leaves out", (await total()) < 4 && (await total()) > 0, String(await total()));
    await search("prop:wobble>3");
    await page.waitForSelector(".note-bad");
    check("a search the server can't read says why", /prop:wobble>3/.test(await text(".note-bad")), await text(".note-bad"));
    await page.click('[data-testid="search-help-toggle"]');
    await page.waitForSelector('[data-testid="search-help"]');
    await shot("questions-search-help");
    await page.locator('[data-testid="search-help"] .qsearch-try', { hasText: "is:due" }).click();
    await page.waitForFunction(() => new URLSearchParams(location.search).get("q") === "is:due");
    await settle();
    check("an example tried with a tap", (await total()) > 0 && (await count('[data-testid="search-help"]')) === 0);
  });

  await step("the sidebar and a reported card", async () => {
    await search("");
    if (phone) {
      await page.click('[data-testid="browse-open"]');
      await page.waitForSelector(".modal .qside");
      await shot("questions-browse-drawer", false);
      await page.click('.modal [data-testid="side-reported"]');
    } else await page.click('[data-testid="side-reported"]');
    await page.waitForFunction(() => new URLSearchParams(location.search).get("q") === "is:reported");
    await settle();
    check("Reported lists the reported card", (await rowCount()) === 1);
    await page.locator(rows).first().locator(phone ? ".qlist-body" : "td.wide").first().click();
    await page.waitForSelector('[data-testid="card-reports"]');
    check("the editor shows the report", /typo or formatting.*hiragana/i.test(await text('[data-testid="card-reports"]')), await text('[data-testid="card-reports"]'));
    await shot("questions-reported");
    await page.click('[data-testid="resolve-report"]');
    await page.waitForSelector('[data-testid="card-reports"]', { state: "detached" });
    const id = Number(new URL(page.url()).searchParams.get("card"));
    const c = await mock((id) => window.__marginMock.card(id), id);
    check("marked fixed: no report, and still suspended (it was before the report)", c.reports.length === 0 && c.suspended === true);
    if (phone) await page.click('.modal-head button:has-text("Close")');
    else await page.click('[data-testid="editor-close"]');
    await page.waitForFunction(() => !new URLSearchParams(location.search).get("card"));
  });

  if (!phone)
    await step("columns chosen and remembered; sorting", async () => {
      await search("");
      await page.click('[data-testid="columns-menu"]');
      await page.check('[data-column="tags"]');
      await page.check('[data-column="reps"]');
      await page.uncheck('[data-column="answer"]');
      await shot("questions-columns");
      await page.click('[data-testid="columns-menu"]');
      const heads = async () => (await page.locator('[data-testid="card-table"] thead th').allTextContents()).map((s) => s.replace(/[▾▴]/g, "").trim()).join("|");
      check("columns follow the choice, in the table's order", (await heads()) === "|Question|Deck|Due|Interval|Recall chance|Attempts|Tags|Created", await heads());
      await page.click('th button[data-sort="question"]');
      await settle();
      // A formula's row sorts by the formula as written: leave those out of the comparison.
      const qs = await page.locator('[data-testid="card-table"] tbody tr td:nth-child(2)').evaluateAll((tds) => tds.filter((td) => !td.querySelector(".math-inline")).map((td) => td.textContent));
      const sorted = [...qs].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
      check("sorted by the question, A to Z", (await page.getAttribute("th[aria-sort]", "aria-sort")) === "ascending" && qs.slice(0, 5).join("|").toLowerCase() === sorted.slice(0, 5).join("|").toLowerCase(), qs.slice(0, 4).join(" | "));
      await page.reload();
      await page.waitForSelector(rows);
      check("remembered after a reload", (await heads()) === "|Question|Deck|Due|Interval|Recall chance|Attempts|Tags|Created" && /Question/.test(await text("th[aria-sort]")), await heads());
      await page.evaluate(() => localStorage.removeItem("margin.questions"));
    });

  await step("paging through thousands of cards", async () => {
    await page.goto(BASE + "/cards?mockmany=1");
    await page.waitForSelector('[data-testid="pager"]');
    await settle();
    check("2,400 more cards counted", (await total()) > 2400, String(await total()));
    check("a page of 100", (await rowCount()) === 100 && /^1–100 of 2,4\d\d$/.test(await text('[data-testid="page-range"]')), await text('[data-testid="page-range"]'));
    const started = Date.now();
    await page.click('[data-testid="page-next"]');
    await page.waitForFunction(() => /^101–200/.test(document.querySelector('[data-testid="page-range"]')?.textContent || ""));
    await page.waitForSelector('[data-testid="pager"] .spinner', { state: "detached" }).catch(() => {});
    check("the next page comes quickly", Date.now() - started < 2500, `${Date.now() - started} ms`);
    await search("tag:hard deck:Bulk");
    check("a search across them", (await total()) === 800, String(await total()));
    await page.locator(rows).first().locator("input[type=checkbox]").check();
    await page.click('[data-testid="select-all"]');
    await page.waitForFunction(() => /800 cards selected/.test(document.querySelector('[data-testid="bulk-bar"]')?.textContent || ""));
    check("select all takes every card the search finds", true);
    await shot("questions-many", false);
    await page.click('[data-testid="select-clear"]');
  });

  await step("the editor: every type, a blank, an image", async () => {
    await page.goto(BASE + "/cards");
    await page.waitForSelector(rows);
    await page.click('[data-testid="add-card"]');
    await page.waitForSelector('[data-testid="new-card"]');
    const field = (k) => `[data-testid="new-card"] [data-field="${k}"]`;
    const preview = () => text('[data-testid="new-card"] [data-testid="card-preview"]');
    const type = (v) => page.selectOption('[data-testid="new-card-type"]', v);
    // self-check
    await page.fill(field("front"), "What is $2+2$?");
    await page.fill(field("back"), "Four");
    check("self-check: the preview follows the fields", /What is .*Four/.test(await preview()), await preview());
    // both ways: two cards
    await type("both_ways");
    check("both ways: two cards to look at", (await count('.qeditor-preview-tabs button')) === 2);
    // fill-in: a blank from the selection
    await type("fill_in");
    await page.fill(field("text"), "Paris is the capital of France.");
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="new-card"] [data-field="text"]');
      el.focus();
      el.setSelectionRange(0, 5);
    });
    await page.click('[data-testid="make-blank"]');
    check("fill-in: the selection made a blank", (await page.inputValue(field("text"))) === "{{c1::Paris}} is the capital of France.", await page.inputValue(field("text")));
    check("fill-in: the preview hides it", /\[…\] is the capital/.test(await preview()) && /Paris is the capital/.test(await preview()), await preview());
    // choice
    await type("choice");
    await page.fill(field("question"), "Which is a prime?");
    await page.fill(field("choices"), "4\n6\n7");
    await page.selectOption(field("answer"), "2");
    check("choice: letters and the right one", /A4B6C7/.test((await preview()).replace(/\s+/g, "")) && /C\. 7/.test(await preview()), await preview());
    // true/false
    await type("truefalse");
    await page.fill(field("question"), "7 is prime.");
    check("true/false: the answer shown", /True/.test(await preview()));
    // calculation
    await type("calculation");
    await page.fill(field("question"), "What is $1/8$ as a decimal?");
    await page.fill(field("answer"), "0.125");
    await page.fill(field("unit"), "m");
    check("calculation: answer and unit", /0\.125 m/.test(await preview()), await preview());
    // short answer
    await type("short_answer");
    await page.fill(field("question"), "Why do we condition?");
    await page.fill(field("answer"), "To use what we know.");
    await page.fill(field("rubric"), "- uses evidence");
    check("short answer: the rubric shown", /A full answer covers.*uses evidence/.test(await preview()), await preview());
    // back to a self-check, with an image
    await type("self_check");
    await page.fill(field("front"), "The shape:");
    await page.setInputFiles('[data-testid="new-card"] [data-testid="image-input-front"]', { name: "dot.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64") });
    // The server answers /api/media/<name>; the mock a data: URL of the file.
    await page.waitForFunction(() => /!\[\]\((\/api\/media\/|data:image\/png)/.test(document.querySelector('[data-testid="new-card"] [data-field="front"]').value));
    check("an image uploaded into the field and the preview", (await count('[data-testid="new-card"] [data-testid="card-preview"] img')) === 1);
    await page.fill(field("back"), "A dot");
    await page.fill('[data-testid="new-card"] [data-field="deck"]', "Made here");
    await shot("questions-new-card", !phone);
    await page.click('[data-testid="new-card-add"]');
    await page.waitForFunction(() => /1 card added/.test(document.querySelector('[data-testid="new-card"]')?.textContent || ""));
    await page.click('.modal-head button:has-text("Close")');
    const made = await cardsOf('"deck:Made here"');
    check("the card was added to its deck", made.length === 1 && made[0].type === "self_check", JSON.stringify(made.map((c) => [c.type, c.deck.name])));
    // an existing card of the type made elsewhere: image labels
    await search("type:image_labels");
    await page.locator(rows).first().locator(phone ? ".qlist-body" : "td.wide").first().click();
    await page.waitForSelector('[data-testid="card-editor"] [data-testid="card-preview"] .occlusion, [data-testid="card-editor"] [data-testid="card-preview"] img, [data-testid="card-editor"] [data-testid="card-preview"] svg');
    check("image labels: the picture previewed, its labels kept", /Aorta/.test(await text('[data-testid="card-editor"]')), await text('[data-testid="card-editor"] [data-testid="card-preview"]'));
    await page.fill('[data-testid="card-editor"] [data-field="header"]', "Name the vessel marked in red.");
    await page.click('[data-testid="editor-save"]');
    await page.waitForFunction(() => /Saved\./.test(document.querySelector('[data-testid="card-editor"]')?.textContent || ""));
    await shot("questions-editor", !phone);
    const id = Number(new URL(page.url()).searchParams.get("card"));
    const c = await mock((id) => window.__marginMock.card(id), id);
    check("saved, the shapes untouched", c.fields.header === "Name the vessel marked in red." && c.fields.shapes.length === 2);
    if (phone) await page.click('.modal-head button:has-text("Close")');
    else await page.click('[data-testid="editor-close"]');
  });

  await step("a card's menu (right-click, or a long press on a phone)", async () => {
    await page.goto(BASE + "/cards");
    await page.waitForSelector(rows);
    const ODDS = '"deck:Odds and Ends"';
    await search(ODDS);
    // The card's own text, not its box: a right-click on a box gives the browser's menu.
    const at = (id) => (phone ? `[data-testid="card-row-${id}"]` : `[data-testid="card-row-${id}"] td.wide`);
    const title = () => text('[data-testid="context-menu"] .ctx-menu-title');
    const card = (id) => mock((id) => window.__marginMock.card(id), id);
    const cards = await cardsOf(ODDS);
    const learnt = cards.find((c) => c.state !== "new" && !c.suspended);
    const fresh = cards.find((c) => c.state === "new" && !c.suspended);
    const m = await t.openMenu(at(learnt.id));
    const labels = (await m.getByRole("menuitem").allTextContents()).map((x) => x.trim());
    const want = ["Edit", "Suspend", "Move to deck…", "Add tags…", ...(learnt.tags.length ? ["Remove tags…"] : []), "Set due date…", "Forget…", "Improve with Claude…", "Change note type…", "Delete…"];
    check("a card's menu: every action on it", labels.join("|") === want.join("|"), labels.join("|"));
    check("headed by its question", (await title()).length > 0 && !/selected/.test(await title()), await title());
    await shot("questions-card-menu", false);
    await page.keyboard.press("Escape");
    await m.waitFor({ state: "detached" });
    const freshLabels = await t.menuLabels(at(fresh.id));
    check("a new card: no due date to set, nothing to forget", !freshLabels.includes("Set due date…") && !freshLabels.includes("Forget…") && freshLabels.includes("Delete…"), freshLabels.join("|"));
    await t.menu(at(learnt.id), "Suspend");
    await settle();
    check("Suspend", (await card(learnt.id)).suspended === true && /suspended/.test(await text('[data-testid="bulk-message"]')));
    check("the menu then offers Unsuspend", (await t.menuLabels(at(learnt.id))).includes("Unsuspend"));
    await t.menu(at(learnt.id), "Unsuspend");
    await settle();
    check("Unsuspend", (await card(learnt.id)).suspended === false);
    await t.menu(at(learnt.id), "Edit");
    await page.waitForSelector('[data-testid="card-editor"]');
    check("Edit opens it in the editor", Number(new URL(page.url()).searchParams.get("card")) === learnt.id);
    if (phone) await page.click('.modal-head button:has-text("Close")');
    else await page.click('[data-testid="editor-close"]');
    await page.waitForFunction(() => !new URLSearchParams(location.search).get("card"));

    // With two cards selected, a selected row's menu acts on both; another row's on itself alone.
    const [a, b, c] = cards.filter((x) => x.id !== learnt.id).map((x) => x.id);
    await page.check(`[data-card-id="${a}"] input[type=checkbox]`);
    await page.check(`[data-card-id="${b}"] input[type=checkbox]`);
    await page.waitForSelector('[data-testid="bulk-bar"]');
    const sm = await t.openMenu(at(b));
    check("a selected row's menu is the selection's", (await title()) === "2 cards selected", await title());
    const selLabels = (await sm.getByRole("menuitem").allTextContents()).map((x) => x.trim());
    check("the selection's actions", selLabels.join("|") === "Suspend|Unsuspend|Move to deck…|Add tags…|Remove tags…|Set due date…|Forget…|Improve with Claude…|Change note type…|Delete…", selLabels.join("|"));
    await shot("questions-selection-menu", false);
    await sm.getByRole("menuitem", { name: "Add tags…", exact: true }).click();
    await page.fill('[data-testid="bulk-text"]', "from-menu");
    await page.click('[data-testid="bulk-ok"]');
    await page.waitForSelector('[data-testid="bulk-dialog"]', { state: "detached" });
    await settle();
    const tagged = (await cardsOf("tag:from-menu")).map((x) => x.id).sort();
    check("both tagged, the selection cleared", tagged.join(",") === [a, b].sort().join(",") && (await count('[data-testid="bulk-bar"]')) === 0, tagged.join(","));
    await page.check(`[data-card-id="${a}"] input[type=checkbox]`);
    await page.check(`[data-card-id="${b}"] input[type=checkbox]`);
    await t.menu(at(c), "Move to deck…");
    await page.fill('[data-testid="bulk-text"]', "Moved by menu");
    await page.click('[data-testid="bulk-ok"]');
    await page.waitForSelector('[data-testid="bulk-dialog"]', { state: "detached" });
    await settle();
    check("another row's menu: that card alone, the selection kept", (await card(c)).deck.name === "Moved by menu" && (await card(a)).deck.name !== "Moved by menu" && /2 cards selected/.test(await text('[data-testid="bulk-bar"]')));
    await page.click('[data-testid="select-clear"]');
    await search('"deck:Moved by menu"');
    await t.menu(at(c), "Delete…");
    await page.click('[data-testid="bulk-delete-ok"]');
    await settle();
    check("Delete… behind its confirmation", (await total()) === 0 && !(await mock(async (id) => (await window.__marginMock.cards({ q: `qid:${id}` })).total, c)));
  });

  await step("bulk actions", async () => {
    await page.goto(BASE + "/cards");
    await page.waitForSelector(rows);
    const ODDS = '"deck:Odds and Ends"';
    await search(ODDS);
    const before = await total();
    await select(3);
    check("three selected", /3 cards selected/.test(await text('[data-testid="bulk-bar"]')));
    await shot("questions-bulk");
    const ids = (await cardsOf(ODDS)).slice(0, 3).map((c) => c.id);
    await bulkText("bulk-tag", "checked-twice");
    check("tags added", (await cardsOf("tag:checked-twice")).length === 3, await text('[data-testid="bulk-message"]'));
    await search("tag:checked-twice");
    await select(3);
    await page.click('[data-testid="bulk-due"]');
    await page.fill('[data-testid="set-due-days"]', "3-7");
    await shot("questions-set-due", false);
    await page.click('[data-testid="set-due-ok"]');
    await page.waitForSelector('[data-testid="set-due-dialog"]', { state: "detached" });
    await settle();
    const due = await cardsOf("tag:checked-twice");
    const days = due.filter((c) => c.state !== "new").map((c) => (Date.parse(c.due) - Date.now()) / 86400000);
    check("due dates spread over 3 to 7 days (new cards stay new)", days.every((d) => d > 2 && d < 8), days.map((d) => d.toFixed(1)).join(", "));
    await select(3);
    await page.click('[data-testid="bulk-forget"]');
    await page.click('[data-testid="forget-ok"]');
    await settle();
    check("forgotten: new again", (await cardsOf("tag:checked-twice")).every((c) => c.state === "new"));
    await select(3);
    await bulkText("bulk-move", "Review later::Odds");
    check("moved into a new nested deck", (await cardsOf('"deck:Review later::Odds"')).length === 3);
    await select(3);
    await page.click('[data-testid="bulk-suspend"]');
    await settle();
    check("suspended", (await cardsOf("tag:checked-twice")).every((c) => c.suspended));
    await select(3);
    await page.click('[data-testid="bulk-delete"]');
    await page.click('[data-testid="bulk-delete-ok"]');
    await settle();
    check("deleted", (await cardsOf("tag:checked-twice")).length === 0 && (await mock(async (ids) => (await window.__marginMock.cards({ q: `qid:${ids.join(",")}` })).total, ids)) === 0);
    await search(ODDS);
    check("the rest of the deck untouched", (await total()) === before - 3, `${await total()} vs ${before - 3}`);
  });

  await step("decks", async () => {
    await page.goto(BASE + "/cards");
    await page.waitForSelector(rows);
    await search("");
    const openSide = async () => {
      if (phone) {
        await page.click('[data-testid="browse-open"]');
        await page.waitForSelector(".modal .qside");
      }
    };
    const scope = phone ? ".modal " : "";
    await openSide();
    await page.click(`${scope}[data-testid="deck-new"]`);
    await page.fill('[data-testid="deck-name"]', "Spare");
    await page.click('[data-testid="deck-save"]');
    await page.waitForFunction(() => [...document.querySelectorAll(".qside-label")].some((e) => e.textContent === "Spare"));
    const decks = await mock(() => window.__marginMock.decks());
    const spare = decks.find((d) => d.name === "Spare");
    check("a deck made", !!spare);
    const deck = (id) => `${scope}.qside-deck[data-deck-id="${id}"]`;
    check("no ⋯ beside a deck", (await count(`${scope}.qside-deck button:has-text("⋯")`)) === 0);
    const dm = await t.openMenu(deck(spare.id));
    const dl = (await dm.getByRole("menuitem").allTextContents()).map((x) => x.trim());
    check("a deck's menu", dl.join("|") === "Rename or move…|New deck inside…|Delete…", dl.join("|"));
    check("headed by the deck's name", (await text('[data-testid="context-menu"] .ctx-menu-title')) === "Spare");
    await shot("questions-deck-menu", false);
    await dm.getByRole("menuitem", { name: "Rename or move…", exact: true }).click();
    await page.fill('[data-testid="deck-name"]', "Physics::Spare");
    await page.click('[data-testid="deck-save"]');
    await page.waitForFunction(() => [...document.querySelectorAll(".qside-label")].some((e) => e.textContent === "Spare"));
    const moved = (await mock(() => window.__marginMock.decks())).find((d) => d.id === spare.id);
    check("renamed into another deck", moved && moved.name === "Physics::Spare" && moved.depth === 1, moved && moved.name);
    const physics = (await mock(() => window.__marginMock.decks())).find((d) => d.name === "Physics");
    await t.menu(deck(physics.id), "Delete…");
    await page.waitForSelector('[data-testid="deck-not-empty"]');
    check("a deck with cards is not deleted", /holds \d+ cards/.test(await text('[data-testid="deck-not-empty"]')) && (await count('[data-testid="deck-delete-ok"]')) === 0);
    await shot("questions-deck-not-empty", false);
    await page.keyboard.press("Escape");
    if (phone && !(await count(".modal .qside"))) await openSide();
    await t.menu(deck(spare.id), "Delete…");
    await page.click('[data-testid="deck-delete-ok"]');
    await page.waitForFunction(() => ![...document.querySelectorAll(".qside-label")].some((e) => e.textContent === "Spare"));
    check("an empty deck deleted", !(await mock(() => window.__marginMock.decks())).some((d) => d.id === spare.id));
    if (phone) await page.keyboard.press("Escape");
  });

  await t.finish("questions");
})();
