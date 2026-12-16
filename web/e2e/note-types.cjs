// Note types (/cards/note-types) against the MOCK build (see run.cjs; mock_notetypes.ts, the
// note type "Timeline" seeded in mock_cards.ts): the list and a row's menu (Delete refused while
// cards use it); the editor with its preview of a real note drawn as Practice draws a card; a
// field renamed (its placeholders following) and the style sheet changed, seen in the preview; a
// template removed, confirmed with what goes (cards, and those with past attempts), and saved;
// Claude restyling it (before and after, Keep, Save); a new note type described to Claude and
// saved; a card of a note type made in the card editor; Change note type on a self-check card,
// filled by Claude, reviewed and applied, the card then named by its note type; an unused note
// type deleted.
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
  const noteType = (id) => mock((id) => window.__marginMock.noteType(id), id);
  const front = '[data-testid="nt-preview-front"]';
  const back = '[data-testid="nt-preview-back"]';
  const rows = phone ? '[data-testid="card-list"] > li' : '[data-testid="card-table"] tbody tr';
  const settle = async () => {
    await page.waitForTimeout(150);
    await page.waitForFunction(() => !/Searching/.test(document.querySelector('[data-testid="card-count"]')?.textContent || ""));
    await page.waitForTimeout(250);
  };
  const search = async (q) => {
    await page.fill('[data-testid="card-search"]', q);
    await page.press('[data-testid="card-search"]', "Enter");
    await page.waitForFunction((want) => new URLSearchParams(location.search).get("q") === want, q);
    await settle();
  };
  let timeline = 0;
  let vocab = 0;

  await step("the list", async () => {
    await page.goto(BASE + "/cards");
    await page.waitForSelector('[data-testid="note-types-open"]');
    await page.click('[data-testid="note-types-open"]');
    await page.waitForURL(/\/cards\/note-types$/);
    await page.waitForSelector('[data-testid="nt-list"]');
    check("Cards lit in the nav", (await text(".nav a.active")) === "Cards", await text(".nav a.active"));
    timeline = await mock(async () => (await window.__marginMock.noteTypes()).note_types.find((n) => n.name === "Timeline").id);
    const row = await text(`[data-testid="nt-row-${timeline}"]`);
    check("Timeline listed with its fields and counts", /Timeline/.test(row) && /Era · Event · Date · Significance/.test(row) && /2 notes · 4 cards/.test(row), row);
    await shot("note-types-list");
    const labels = await t.menuLabels(`[data-note-type="${timeline}"]`);
    check("a row's menu", labels.join("|") === "Edit|Show its cards|Delete…", labels.join("|"));
    await t.menu(`[data-note-type="${timeline}"]`, "Delete…");
    await page.click('[data-testid="nt-delete-ok"]');
    await page.waitForSelector('.modal [role="alert"]');
    check("Delete refused while cards use it, in the server's words", /Cards still use this note type/.test(await text('.modal [role="alert"]')));
    await page.keyboard.press("Escape");
    check("still listed", (await count(`[data-testid="nt-row-${timeline}"]`)) === 1);
  });

  await step("the editor and its preview", async () => {
    await page.click(`[data-testid="nt-row-${timeline}"]`);
    await page.waitForURL(new RegExp(`/cards/note-types/${timeline}$`));
    await page.waitForSelector(front);
    await page.waitForFunction(() => /A note of this type/.test(document.querySelector('[data-testid="nt-sample"]')?.textContent || ""));
    check("the title", (await text('[data-testid="nt-title"]')) === "Timeline");
    const f = await text(front);
    check("the preview shows a real note's front", /Cosmos and Life/.test(f) && /(The Sun forms|The first cells appear)/.test(f) && /When\?/.test(f), f);
    check("and its back", /billion years ago/.test(await text(back)));
    check("drawn as Practice draws a card", (await count(`${front}.card-face .note-face`)) === 1);
    check("the fields listed", (await page.inputValue('[data-testid="nt-field-2"]')) === "Date");
    check("nothing to save yet", await page.isDisabled('[data-testid="nt-save"]'));
    await shot("note-types-editor");
  });

  await step("a field renamed and the style changed", async () => {
    await page.fill('[data-testid="nt-field-2"]', "When");
    await page.locator('[data-testid="nt-field-2"]').blur();
    check("says what it was", /was Date/.test(await text('[data-testid="nt-fields"]')));
    check("the back still shows the date (the templates follow the rename)", /billion years ago/.test(await text(back)), await text(back));
    await page.click('[data-testid="nt-tab-cards"]');
    check("the template names the new field", /\{\{When\}\}/.test(await page.inputValue('[data-testid="nt-template-back"]')));
    await page.click('[data-testid="nt-tab-style"]');
    const css = await page.inputValue('[data-testid="nt-css"]');
    await page.fill('[data-testid="nt-css"]', css + "\n.card { border-top: 7px solid rgb(10, 20, 30); }\n");
    await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-testid="nt-preview-front"] .note-face')).borderTopWidth === "7px");
    check("the preview takes the new style", true);
    check("only inside the face", (await page.evaluate(() => getComputedStyle(document.querySelector(".nt-ask")).borderTopWidth)) !== "7px");
    await shot("note-types-style");
  });

  await step("a template removed, confirmed and saved", async () => {
    await page.click('[data-testid="nt-tab-cards"]');
    await page.click('[data-testid="nt-template-1"]');
    check("the second template chosen", (await page.inputValue('[data-testid="nt-template-name"]')) === "Date → Event");
    check("the preview follows the template chosen", /What happened\?/.test(await text(front)));
    await page.click('[data-testid="nt-template-remove"]');
    await page.click('[data-testid="nt-save"]');
    await page.waitForSelector('[data-testid="nt-confirm"]');
    const loss = await text('[data-testid="nt-loss"]');
    check("the confirmation says what goes", /2 cards of removed templates, 2 of them with past attempts, whose history goes too/.test(loss), loss);
    await shot("note-types-confirm", false);
    await page.click('[data-testid="nt-confirm-ok"]');
    await page.waitForSelector('[data-testid="nt-saved"]');
    const nt = await noteType(timeline);
    check("saved: one template, the field renamed, the style kept, two cards left", nt.templates.length === 1 && nt.fields.join(",") === "Era,Event,When,Significance" && /7px solid/.test(nt.css) && nt.cards === 2, JSON.stringify([nt.fields, nt.templates.length, nt.cards]));
    const card = await mock(async (id) => (await window.__marginMock.cards({ q: "note:Timeline" })).cards.find((c) => c.note_type_id === id), timeline);
    const detail = await mock((id) => window.__marginMock.card(id), card.id);
    check("its notes keep their text under the new name", /billion years ago/.test(detail.fields.When || ""), JSON.stringify(detail.fields));
  });

  await step("Claude restyles it", async () => {
    await page.fill('[data-testid="nt-ask-text"]', "make the dates blue");
    await page.click('[data-testid="nt-ask-go"]');
    check("waits on Claude", /Claude is working on it/.test(await text('[data-testid="nt-ask"]')));
    await page.waitForSelector('[data-testid="nt-proposal"]', { timeout: 8000 });
    check("says what it did", /blue/.test(await text('[data-testid="nt-proposal-summary"]')));
    check("the preview's note keeps its date under the renamed field", /billion years ago/.test(await text(back)), await text(back));
    check("nothing saved meanwhile", !/2f5f9e/.test((await noteType(timeline)).css));
    check("Save waits for Keep or Discard", await page.isDisabled('[data-testid="nt-save"]'));
    await shot("note-types-proposal");
    await page.click('[data-testid="nt-view-before"]');
    check("before and after", (await page.getAttribute('[data-testid="nt-view-before"]', "aria-pressed")) === "true");
    await page.click('[data-testid="nt-view-after"]');
    await page.click('[data-testid="nt-keep"]');
    await page.waitForSelector('[data-testid="nt-proposal"]', { state: "detached" });
    await page.click('[data-testid="nt-tab-style"]');
    check("kept into the editor", /2f5f9e/.test(await page.inputValue('[data-testid="nt-css"]')));
    await page.click('[data-testid="nt-save"]');
    await page.waitForSelector('[data-testid="nt-saved"]');
    check("saved without a confirmation (nothing lost)", (await count('[data-testid="nt-confirm"]')) === 0 && /2f5f9e/.test((await noteType(timeline)).css));
  });

  await step("a new note type described to Claude", async () => {
    await page.click('[data-testid="nt-editor-back"]');
    await page.waitForSelector('[data-testid="nt-new"]');
    await page.click('[data-testid="nt-new"]');
    await page.waitForURL(/\/cards\/note-types\/new$/);
    await page.waitForSelector('[data-testid="nt-ask"]');
    check("asks to describe it first", /Describe it/.test(await text('[data-testid="nt-ask"]')));
    check("the preview fills fields with their names", /\(Front\)/.test(await text(front)));
    await shot("note-types-new");
    await page.fill('[data-testid="nt-ask-text"]', 'Word, reading and meaning, called "Vocab"');
    await page.click('[data-testid="nt-ask-go"]');
    await page.waitForSelector('[data-testid="nt-proposal"]', { timeout: 8000 });
    check("the design previewed", /\(Word\)/.test(await text(front)) && /\(Reading\)/.test(await text(back)), await text(back));
    await page.click('[data-testid="nt-keep"]');
    check("its name and fields kept", (await page.inputValue('[data-testid="nt-name"]')) === "Vocab" && (await page.inputValue('[data-testid="nt-field-2"]')) === "Meaning");
    await page.click('[data-testid="nt-save"]');
    await page.waitForURL(/\/cards\/note-types\/\d+$/);
    await page.waitForSelector('[data-testid="nt-saved"]');
    vocab = Number(page.url().split("/").pop());
    const nt = await noteType(vocab);
    check("saved", nt.name === "Vocab" && nt.fields.join(",") === "Word,Reading,Meaning", JSON.stringify(nt.fields));
    await shot("note-types-saved");
  });

  // From here on by links only: a full page load would start the mock afresh.
  await step("a card of a note type in the card editor", async () => {
    await page.click('[data-testid="nt-editor-back"]');
    await page.waitForSelector('[data-testid="nt-back"]');
    await page.click('[data-testid="nt-back"]');
    await page.waitForSelector('[data-testid="add-card"]');
    await page.click('[data-testid="add-card"]');
    await page.waitForSelector('[data-testid="new-card"]');
    await page.waitForSelector(`[data-testid="new-card-type"] option[value="nt:${vocab}"]`, { state: "attached" });
    const options = await page.$$eval('[data-testid="new-card-type"] option', (os) => os.map((o) => o.textContent));
    check("the note types listed after the built-in types", options.indexOf("Timeline") > options.indexOf("Short answer") && options.includes("Vocab"), options.join("|"));
    await page.selectOption('[data-testid="new-card-type"]', `nt:${timeline}`);
    await page.waitForSelector("#qf-nt-3");
    const labels = await page.$$eval('[data-testid="new-card"] .qfield .field-label', (ls) => ls.map((l) => l.textContent));
    check("one box per field", labels.join("|") === "Era|Event|When|Significance", labels.join("|"));
    await page.fill("#qf-nt-0", "Human history");
    await page.fill("#qf-nt-1", "Writing appears");
    await page.fill("#qf-nt-2", "About 5,200 years ago");
    await page.fill('[data-testid="new-card"] [data-field="deck"]', "Big History");
    check("the preview drawn by the note type", /Writing appears/.test(await text('[data-testid="new-card"] [data-testid="card-preview"]')) && (await count('[data-testid="new-card"] [data-testid="card-preview"] .note-face')) === 2);
    await shot("note-types-new-card", false);
    await page.click('[data-testid="new-card-add"]');
    await page.waitForFunction(() => /1 card added/.test(document.querySelector('[data-testid="new-card"]')?.textContent || ""));
    const made = await mock(async () => (await window.__marginMock.cards({ q: '"Writing appears"' })).cards);
    check("made as a card of Timeline", made.length === 1 && made[0].type === "custom" && made[0].note_type_id === timeline, JSON.stringify(made.map((c) => [c.type, c.note_type_id])));
    await page.keyboard.press("Escape");
    await page.waitForSelector('[data-testid="new-card"]', { state: "detached" });
  });

  await step("Change note type with Claude", async () => {
    await search('"First stars ignite"');
    check("the self-check card found", (await count(rows)) === 1);
    await page.locator(`${rows} input[type=checkbox]`).first().check();
    await page.waitForSelector('[data-testid="bulk-bar"]');
    await page.click('[data-testid="bulk-note-type"]');
    await page.waitForSelector('[data-testid="nt-change"]');
    await page.click(`[data-testid="nt-target-${timeline}"]`);
    await shot("note-types-change", false);
    await page.click('[data-testid="nt-fill-claude"]');
    await page.waitForSelector('[data-testid="nt-review"]', { timeout: 8000 });
    const row = '[data-testid="nt-fill-row"]';
    check("one note to review", (await count(row)) === 1);
    check("its text now", /Cosmos and Life.*First stars ignite/.test(await text(`${row} [data-testid="nt-fill-before"]`)));
    const values = await page.$$eval(`${row} textarea`, (ts) => ts.map((x) => x.value));
    check("Claude's fields, the card's own words", values[0] === "Cosmos and Life" && values[1] === "First stars ignite" && values[2] === "About 13.6 billion years ago" && /heavier than helium/.test(values[3]), JSON.stringify(values));
    check("ticked", await page.isChecked(`${row} [data-testid="nt-fill-tick"]`));
    check("says schedules stay", /keeps its schedule and history/.test(await text('[data-testid="nt-review"]')));
    await shot("note-types-review", false);
    await page.click('[data-testid="nt-apply"]');
    await page.waitForSelector('[data-testid="nt-review"]', { state: "detached" });
    await page.waitForSelector('[data-testid="bulk-message"]');
    check("done, in plain words", /1 note moved to Timeline; schedules and history kept/.test(await text('[data-testid="bulk-message"]')), await text('[data-testid="bulk-message"]'));
    await settle();
    const r = await mock(async () => (await window.__marginMock.cards({ q: '"First stars ignite"' })).cards);
    check("the card now of Timeline, its schedule kept", r.length === 1 && r[0].type === "custom" && r[0].note_type_id === timeline && r[0].reps > 0, JSON.stringify(r.map((c) => [c.type, c.note_type_id, c.reps])));
    await page.click(phone ? `${rows} .qlist-body` : `${rows} td:nth-child(2)`);
    await page.waitForSelector('[data-testid="card-editor"] .qpanel-title');
    check("the editor names its note type", (await text('[data-testid="card-editor"] .qpanel-title')) === "Timeline", await text('[data-testid="card-editor"] .qpanel-title'));
    check("and has its fields", (await page.inputValue("#qf-nt-1")) === "First stars ignite");
    await shot("note-types-converted-card", false);
  });

  await step("an unused note type deleted", async () => {
    if (phone) {
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="card-editor"]', { state: "detached" });
    }
    await page.click('[data-testid="note-types-open"]');
    await page.waitForSelector(`[data-testid="nt-row-${vocab}"]`);
    await t.menu(`[data-note-type="${vocab}"]`, "Delete…");
    await page.click('[data-testid="nt-delete-ok"]');
    await page.waitForSelector(`[data-testid="nt-row-${vocab}"]`, { state: "detached" });
    check("gone", !(await mock(async () => (await window.__marginMock.noteTypes()).note_types.map((n) => n.name))).includes("Vocab"));
  });

  await t.finish("note-types");
})();
