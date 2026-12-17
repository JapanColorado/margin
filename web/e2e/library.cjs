// The Library as a short list and the book's page, against the MOCK build (see run.cjs).
//
// The Library: one row per book, the book read last first and books never opened last (newest
// added first); each row with its title, mode, one line on where the owner is, a running job in a
// word, and one main button; a tap anywhere else on the row opens the book's page; Add book opens
// the drop zone. With twelve books (`?mocklibrary=full`, as the owner's library is) it fits about
// one desktop screen. The book's page: a Study book's every section (setting up, jobs, chapters in
// one table, the concept map, the placement quiz, the plan, preparing ahead,
// Delete), a Read-only book's (Continue reading, its chapters opened from their titles, Find the
// chapters when it has none), no "Manage this book" fold anywhere; the map's back link to the book.
// Right-click menus (a long press on a phone): a Library row's (Open, reading, the map,
// Delete behind its confirmation) and a chapter's (Open, Read, Mark read or unread).
//
//   VIEW=phone|desktop  SCHEME=light|dark
//
// The mock is in memory: a full page load starts it afresh (but keeps the localStorage flags).
const { open } = require("./lib.cjs");

(async () => {
  const t = await open();
  const { page, BASE, VIEW, check, text, count, shot, step } = t;
  const phone = VIEW === "phone";
  const row = (id) => `.lib-row[data-book-id="${id}"]`;
  const order = () => page.evaluate(() => [...document.querySelectorAll(".lib-row")].map((r) => Number(r.dataset.bookId)));
  // A client-side move keeps the mock's state (a full load would reset it).
  const go = (url) =>
    page.evaluate((u) => {
      history.pushState({}, "", u);
      dispatchEvent(new PopStateEvent("popstate"));
    }, url);

  await step("library: twelve books on about one screen", async () => {
    // The flag is read when the mock loads: wait for it before loading again.
    await page.goto(BASE + "/?mocklibrary=full");
    await page.waitForSelector(row(29));
    await page.goto(BASE + "/");
    await page.waitForSelector(row(29));
    check("twelve rows", (await count(".lib-row")) === 12, String(await count(".lib-row")));
    const ids = await order();
    // Read last first: Odds & Ends (2 h ago), Map and Territory (2 days and an hour), Rivers (2 days
    // and 3 hours), Making Beliefs Pay Rent (3 days), How to Actually Change Your Mind (9 days), ...;
    // then the books never opened, the one added last first.
    check("order: the book read last first", ids.slice(0, 8).join(",") === "1,21,3,23,22,24,26,28", ids.join(","));
    const never = ids.slice(-4);
    check("order: books never opened last, newest added first", never[0] === 29 && never[1] === 2 && never.slice(2).sort().join(",") === "25,27", ids.join(","));
    check("Study: where reading is, how much is prepared", /^Chapter 6 of 12 · 4 prepared · read (today|yesterday)$/.test(await text(`${row(1)} [data-testid="book-where"] .muted`)), await text(`${row(1)} [data-testid="book-where"]`));
    check("Read only: where reading is, when it was read", /^Chapter 2 of 26 · read [23] days ago$/.test(await text(`${row(21)} [data-testid="book-where"] .muted`)), await text(`${row(21)} [data-testid="book-where"]`));
    check("a web page read before: when", /^Read [34] days ago$/.test(await text(`${row(23)} [data-testid="book-where"] .muted`)), await text(`${row(23)} [data-testid="book-where"]`));
    check("a web page never opened: its site, Not started", /^From lesswrong\.com · not started/.test(await text(`${row(25)} [data-testid="book-where"] .muted`)), await text(`${row(25)} [data-testid="book-where"]`));
    check("a mapped book not started: nothing prepared, and Start reading (sections are prepared as reading reaches them)", /^Not started · 0 of 20 chapters prepared/.test(await text(`${row(2)} [data-testid="book-where"] .muted`)) && /Start reading/.test(await text(`${row(2)} [data-testid="book-next"]`)), await text(row(2)));
    check("a running job in a word", /Finding chapters/.test(await text(`${row(29)} [data-testid="book-job"]`)) && (await count(`${row(29)} [data-testid="book-next"] .btn`)) === 0, await text(row(29)));
    check("each row's mode", (await page.getAttribute(`${row(1)} [data-testid="book-mode"]`, "data-mode")) === "study" && (await page.getAttribute(`${row(21)} [data-testid="book-mode"]`, "data-mode")) === "read");
    const buttons = await page.evaluate(() => [...document.querySelectorAll(".lib-row")].map((r) => r.querySelectorAll('[data-testid="book-next"] .btn').length));
    check("at most one button a row", buttons.every((n) => n <= 1), buttons.join(","));
    check("one filled button, on the book read last", (await count(".lib-row .btn-primary")) === 1 && (await count(`${row(1)} .btn-primary`)) === 1);
    check("the main buttons", /Continue reading/.test(await text(`${row(1)} [data-testid="book-next"]`)) && /Continue reading/.test(await text(`${row(21)} [data-testid="book-next"]`)) && /^Open$/.test(await text(`${row(25)} [data-testid="book-next"]`)));
    check("no chapter tables, trails or folds in the list", (await count("[data-testid='book-list'] :is(table, details, [data-testid='book-trail'])")) === 0);
    // Measured without the jobs and failures above the list, which come and go.
    const fit = await page.evaluate(() => {
      const list = document.querySelector('[data-testid="book-list"]').getBoundingClientRect();
      const jobs = document.querySelector('[data-testid="library-jobs"]');
      return { bottom: Math.round(list.bottom + scrollY - (jobs ? jobs.getBoundingClientRect().height + 20 : 0)), screen: innerHeight };
    });
    if (!phone) check("desktop: twelve books need little or no scrolling", fit.bottom <= fit.screen, `the list ends at ${fit.bottom}px, the window is ${fit.screen}px`);
    else check("phone: a row is compact", (await page.evaluate(() => Math.max(...[...document.querySelectorAll(".lib-row")].map((r) => r.getBoundingClientRect().height)))) < 110);
    await shot("library-01-twelve-books", true);
  });

  await step("library: a row opens the book's page, its button does its own thing", async () => {
    // A tap on the row away from its title and button: its bottom left corner.
    await page.evaluate((sel) => document.querySelector(sel).scrollIntoView({ block: "center" }), row(21));
    const box = await page.locator(row(21)).boundingBox();
    await page.mouse.click(box.x + 6, box.y + box.height - 6);
    await page.waitForSelector('[data-testid="book-page"][data-book-id="21"]');
    check("the book's page", (await text("h1")) === "Map and Territory");
    await page.goBack();
    await page.waitForSelector(row(21));
    await page.click(`${row(21)} [data-testid="book-next"] a`);
    await page.waitForURL(/\/chapters\/2101$/);
    check("Continue reading goes where reading stopped", true);
  });

  await step("library: a row's menu (right-click, or a long press on a phone)", async () => {
    await page.goBack();
    await page.waitForSelector(row(21));
    const m = await t.openMenu(row(1));
    const labels = (await m.getByRole("menuitem").allTextContents()).map((x) => x.trim());
    check("a Study book's menu", labels.join("|") === "Open|Continue reading|Concept map|Delete…", labels.join("|"));
    check("headed by the book's title", /\S/.test(await text('[data-testid="context-menu"] .ctx-menu-title')));
    await shot("library-01b-row-menu", false);
    await page.keyboard.press("Escape");
    await m.waitFor({ state: "detached" });
    const read = await t.menuLabels(row(21));
    check("a Read-only book's menu: no map", read.join("|") === "Open|Continue reading|Delete…", read.join("|"));
    await t.menu(row(21), "Open");
    await page.waitForSelector('[data-testid="book-page"][data-book-id="21"]');
    check("Open goes to the book's page, not where the press was", new URL(page.url()).pathname === "/books/21");
    await page.goBack();
    await page.waitForSelector(row(21));
  });

  await step("read-only book without chapters: they are being found", async () => {
    await page.goto(BASE + "/books/29");
    await page.waitForSelector('[data-testid="book-page"]');
    check("the job, in plain words", (await count('[data-testid="book-jobs"] .job')) === 1 && /Finding the chapters/.test(await text('[data-testid="book-jobs"]')));
    check("no Find the chapters while it runs", (await count('[data-testid="find-chapters"]')) === 0 && /does not mark its chapters/.test(await text('[data-testid="book-chapters"]')));
    await shot("library-02-finding-chapters");
  });

  await step("library: the usual three books, Add book, a new book's next step and its job", async () => {
    await page.goto(BASE + "/?mocklibrary=0");
    await page.waitForSelector(row(3));
    check("three books, read last first, never opened last", (await order()).join(",") === "1,3,2", (await order()).join(","));
    check("adding takes a button, not the page", (await count('input[type="file"]')) === 0 && (await count('[data-testid="add-book"]')) === 1);
    await page.click('[data-testid="add-book"]');
    await page.waitForSelector('[data-testid="library-add"] .dropzone');
    check("the drop zone and the starters", (await count('[data-testid="library-add"] [data-testid="choose-starter"]')) === 1);
    await shot("library-03-add-book", false);
    await page.setInputFiles("input[type=file]", { name: "Waves and Optics.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 mock") });
    await page.waitForSelector('.lib-row:has-text("Waves and Optics")');
    const id = await page.getAttribute('.lib-row:has-text("Waves and Optics")', "data-book-id");
    check("the new book: never opened, newest added, before the older one never opened", (await order()).join(",") === `1,3,${id},2`, (await order()).join(","));
    check("its next step: map its concepts", /Map its concepts/.test(await text(`${row(id)} [data-testid="book-next"]`)) && /not mapped yet/.test(await text(`${row(id)} [data-testid="book-where"]`)));
    await page.click(`${row(id)} [data-testid="book-next"] button`);
    await page.waitForSelector(`${row(id)} [data-testid="book-job"]`, { timeout: 8000 });
    check("mapping: the job's word, no button", /Mapping|Waiting/.test(await text(`${row(id)} [data-testid="book-job"]`)) && (await count(`${row(id)} [data-testid="book-next"] .btn`)) === 0);
    await shot("library-04-three-books-and-a-new-one");
    await page.click(`${row(id)} [data-testid="book-open"]`);
    await page.waitForSelector(`[data-testid="book-page"][data-book-id="${id}"]`);
    check("new book: setting up, with the trail", (await count('[data-testid="book-setup"] [data-testid="book-trail"]')) === 1 && (await count('[data-testid="book-jobs"] .job')) === 1);
    await shot("library-05-new-book-page");
  });

  await step("book page: a Study book, every control in view", async () => {
    await go("/books/1");
    await page.waitForSelector('[data-testid="book-page"][data-book-id="1"] [data-testid="book-plan"]');
    check("set up already: no trail", (await count('[data-testid="book-setup"]')) === 0);
    for (const s of ["book-chapters", "book-map", "book-placement", "book-plan", "book-preparing", "book-delete"]) check(`section ${s}`, (await count(`[data-testid="${s}"]`)) === 1);
    check("no fold", (await count("main details")) === 0 && (await count('main summary:has-text("Manage this book")')) === 0);
    check("header: the mode and its switch", (await page.getAttribute('[data-testid="book-mode-line"] [data-testid="book-mode"]', "data-mode")) === "study" && /Switch to Read only/.test(await text('[data-testid="mode-switch"]')));
    check("header: Continue reading and Map, no Progress", /Continue reading/.test(await text('[data-testid="book-next"] .btn-primary')) && (await count('[data-testid="book-next"] a:has-text("Map")')) >= 1 && (await count('[data-testid="book-next"] a:has-text("Progress")')) === 0);
    check("one chapter table", (await count('[data-testid="book-chapters"] table')) === 1);
    const head = await page.evaluate(() => [...document.querySelectorAll('[data-testid="book-chapters"] th')].map((th) => th.textContent.trim()));
    check("its columns", head.join("|") === "Chapter|Pages|Sections read|Time|", head.join("|"));
    check("the chapter being read is marked", (await count('[data-testid="book-chapters"] tr[data-chapter-id="6"] .badge:has-text("reading")')) === 1);
    check("no whole-chapter Prepare or Try again", (await count('[data-testid="book-chapters"] button:has-text("Prepare")')) === 0 && (await count('[data-testid="book-chapters"] button:has-text("Try again")')) === 0);
    check("a ready one opens from its title, with no Open button", (await count('[data-testid="book-chapters"] tr[data-chapter-id="1"] a[href="/chapters/1"]')) === 1 && (await count('[data-testid="book-chapters"] tr[data-chapter-id="1"] .btn')) === 0);
    const ready = await t.menuLabels('[data-testid="book-chapters"] tr[data-chapter-id="1"]');
    check("a chapter's menu: Open, Mark read or unread", ready[0] === "Open" && /^Mark (un)?read$/.test(ready[ready.length - 1]) && ready.length === 2, ready.join("|"));
    const unprepared = await t.menuLabels('[data-testid="book-chapters"] tr[data-chapter-id="3"]');
    check("an unprepared chapter's menu: no Prepare, no Read", !unprepared.includes("Prepare") && !unprepared.includes("Read"), unprepared.join("|"));
    check("sections read, as so many of so many", /^\d+ of \d+/.test((await text('[data-testid="book-chapters"] tr[data-chapter-id="6"] [data-testid="chapter-sections"]')).trim()), await text('[data-testid="book-chapters"] tr[data-chapter-id="6"]'));
    check("map: counts and Map again", /concepts · \d+ links/.test(await text('[data-testid="map-state"]')) && /Map the book again/.test(await text('[data-testid="map-build"]')));
    check("placement: its state and Take it", /of \d+ concepts have placement questions/.test(await text('[data-testid="placement-state"]')) && (await count('[data-testid="book-placement"] a:has-text("Take it")')) === 1);
    check("plan and preparing ahead", /reach your goal|finish/.test(await text('[data-testid="plan-card"]')) && (await count('[data-testid="material-card"]')) === 1);
    await shot("library-06-study-book");
  });

  await step("book page: Map again", async () => {
    // Chapters nothing has started are mapped afresh; started ones keep their concepts (dry run first).
    const ids = await page.$$eval('[data-testid="book-chapters"] tr[data-chapter-id]', (rows) => rows.map((r) => r.getAttribute("data-chapter-id")));
    let offered = null;
    for (const id of ids) {
      if ((await t.menuLabels(`[data-testid="book-chapters"] tr[data-chapter-id="${id}"]`)).includes("Map again")) {
        offered = id;
        break;
      }
    }
    check("an untouched chapter's menu offers Map again", offered !== null && offered !== "1");
    await page.click('[data-testid="map-build"]');
    await page.waitForSelector('[data-testid="remap-summary"]');
    const said = await text('[data-testid="remap-summary"]');
    check("Map the book again: what it would do, first", /mapped again: their \d+ concepts? and the questions written for them are replaced/.test(said) && /you have started keep/.test(said), said);
    await shot("library-07-map-again");
    // Map all: a second confirmation on top, saying what the started chapters lose.
    await page.click('[data-testid="remap-all"]');
    await page.waitForSelector('[data-testid="remap-all-summary"]');
    const all = await text('[data-testid="remap-all-summary"]');
    check("Map all: what started chapters lose, and their reading marked again", /you have started lose their progress/.test(all) && /marked read again/.test(all), all);
    await shot("library-08-map-all");
    await page.keyboard.press("Escape");
    await page.waitForSelector('[data-testid="remap-all-dialog"]', { state: "detached" });
    check("Escape closes only the one on top", (await count('[data-testid="remap-dialog"]')) === 1);
    await page.click('[data-testid="remap-confirm"]');
    await page.waitForSelector('[data-testid="remap-dialog"]', { state: "detached" });
    await page.waitForSelector('[data-testid="book-jobs"] .job', { timeout: 8000 });
    check("then a mapping job", (await count('[data-testid="book-jobs"] .job')) >= 1);
  });

  await step("book page: a Read-only book", async () => {
    await go("/books/3");
    await page.waitForSelector('[data-testid="book-page"][data-book-id="3"]');
    check("Continue reading", (await count('[data-testid="book-continue"]')) === 1 && /Continue reading/.test(await text('[data-testid="book-continue"]')));
    check("its chapters, each opened from its title", (await count('[data-testid="book-chapters"] tr[data-chapter-id]')) === 3 && (await count('[data-testid="book-chapters"] tr[data-chapter-id] a[href^="/chapters/"]')) === 3);
    const labels = await t.menuLabels('[data-testid="book-chapters"] tr[data-chapter-id]');
    check("a chapter's menu: Open and Mark read or unread", labels[0] === "Open" && /^Mark (un)?read$/.test(labels[1]) && labels.length === 2, labels.join("|"));
    check("only what applies", (await count('[data-testid="book-map"], [data-testid="book-placement"], [data-testid="book-plan"], [data-testid="book-preparing"], [data-testid="book-setup"]')) === 0);
    check("no self-experiment", (await count('[data-testid="book-experiment"]')) === 0);
    check("the switch to Study and Delete", /Switch to Study/.test(await text('[data-testid="mode-switch"]')) && (await count('[data-testid="book-delete"] button')) === 1);
    await shot("library-07-read-only-book");
  });

  await step("book page: Rename", async () => {
    const before = (await text('[data-testid="book-page"] h1')).trim();
    check("no Rename button", (await count('[data-testid="book-page"] button[data-testid="book-rename"]')) === 0);
    await page.dblclick('[data-testid="book-title"]');
    await page.waitForSelector('[data-testid="book-rename-form"]');
    check("a double-click on the title opens the form, which starts with the title", (await page.inputValue('[data-testid="book-rename-input"]')) === before);
    await page.fill('[data-testid="book-rename-input"]', "   ");
    check("an empty title cannot be saved", await page.isDisabled('[data-testid="book-rename-form"] button[type="submit"]'));
    await page.fill('[data-testid="book-rename-input"]', "Something else");
    await page.keyboard.press("Escape");
    await page.waitForSelector('[data-testid="book-title"]');
    check("Escape leaves it as it was", (await text('[data-testid="book-page"] h1')).trim() === before);
    check("the title's menu: Rename", (await t.menuLabels('[data-testid="book-title"]')).join("|") === "Rename");
    await t.menu('[data-testid="book-title"]', "Rename");
    await page.waitForSelector('[data-testid="book-rename-form"]');
    await page.fill('[data-testid="book-rename-input"]', "  My   logic notes ");
    await shot("library-08-rename");
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="book-title"]');
    await page.waitForFunction(() => document.querySelector('[data-testid="book-page"] h1')?.textContent?.trim() === "My logic notes");
    check("renamed, spaces tidied, and the crumb too", /My logic notes/.test(await text(".crumbs")));
    await go("/");
    await page.waitForSelector(row(3));
    check("the Library row has the new title", /My logic notes/.test(await text(row(3))), await text(row(3)));
  });

  await step("the map: its back link goes to the book, no mode switch in Options", async () => {
    await go("/books/1/graph");
    await page.waitForSelector('[data-testid="graph-options"]');
    await page.click('[data-testid="graph-options"] summary');
    check("no mode switch on the map", (await count('[data-testid="graph-options"] [data-testid="mode-switch"]')) === 0);
    await page.click('[data-testid="graph-options"] summary');
    await page.click('[data-testid="map-back"]');
    await page.waitForSelector('[data-testid="book-page"][data-book-id="1"]');
    check("back on the book's page", true);
    await go("/books/3/graph");
    await page.waitForSelector('[data-testid="book-page"][data-book-id="3"]');
    check("a Read-only book's map address opens its page", new URL(page.url()).pathname === "/books/3");
  });

  await step("delete: from the book's page, back to the Library", async () => {
    await go("/books/2");
    await page.waitForSelector('[data-testid="book-page"][data-book-id="2"]');
    await page.click('[data-testid="book-delete"] button');
    await page.waitForSelector(".modal");
    await page.click('[data-testid="delete-confirm"]');
    await page.waitForSelector('[data-testid="book-list"]');
    check("gone from the Library", (await count(row(2))) === 0 && new URL(page.url()).pathname === "/");
  });

  await step("delete: from a row's menu, behind the same confirmation", async () => {
    const n = await count(".lib-row");
    const id = await page.getAttribute(".lib-row >> nth=-1", "data-book-id");
    await t.menu(row(id), "Delete…");
    await page.waitForSelector(".modal");
    check("the confirmation names the book", /Delete “/.test(await text(".modal h3")));
    await page.click(".modal button:has-text('Keep it')");
    await page.waitForSelector(".modal", { state: "detached" });
    check("Keep it keeps it", (await count(".lib-row")) === n);
    await t.menu(row(id), "Delete…");
    await page.click('[data-testid="delete-confirm"]');
    await page.waitForFunction((k) => document.querySelectorAll(".lib-row").length === k, n - 1);
    check("gone, and the Library stays", (await count(row(id))) === 0 && new URL(page.url()).pathname === "/");
  });

  await t.finish("library");
})();
