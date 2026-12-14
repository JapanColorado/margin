// Marking read and unread, and the order of reading, against the MOCK build (see run.cjs).
//
// A Study book (Odds & Ends), whose map runs 1 → 3 → 4 → 5 → 6 → 7 → 8 …: no buttons for the
// whole book; a chapter that comes after one not read yet says "After Chapter 7" in place of Prepare
// (on its row and its chapter page, whose sections still open); a chapter marked
// read from its row's menu (right-click, or a long press on a phone) behind a confirmation of two lines at most (concepts into Practice and the
// model time), which opens the chapter after it and brings the placement check (the book's page,
// the chapter's, Today's book line), and marked unread again (what leaves Practice,
// its unseen test locked again); a chapter with no sections yet, marked by a job that prepares
// its text first; sections marked read and unread from their menus on the chapter page at once, with no dialog,
// the last one completing the chapter and an unmarked one taking that back. A Read-only book
// (Rivers and the Land): nothing waits; a chapter marked read (no concepts, no Practice),
// Continue reading then going past it, the book first in the Library; marked unread again.
//
//   VIEW=phone|desktop  SCHEME=light|dark
//
// The mock is in memory: a full page load starts it afresh.
const { open } = require("./lib.cjs");

(async () => {
  const t = await open();
  const { page, BASE, check, text, count, shot, step } = t;
  // A client-side move keeps the mock's state (a full load would reset it).
  const go = (url) =>
    page.evaluate((u) => {
      history.pushState({}, "", u);
      dispatchEvent(new PopStateEvent("popstate"));
    }, url);
  const row = (id) => `[data-testid="book-chapters"] tr[data-chapter-id="${id}"]`;
  const dialog = '[data-testid="mark-dialog"]';
  /** The confirmation, once its dry run is in: its lines (none for a Read-only book's chapter). */
  const summary = async () => {
    await page.waitForSelector('[data-testid="mark-confirm"]:not([disabled])');
    return (await count('[data-testid="mark-summary"]')) ? text('[data-testid="mark-summary"]') : "";
  };
  const lines = () => count('[data-testid="mark-summary"] p');
  const confirm = async () => {
    await page.click('[data-testid="mark-confirm"]');
    await page.waitForSelector(dialog, { state: "detached" });
  };
  const done = () => text('[data-testid="mark-done"]');
  /** 1 when a chapter's row has a way in (its title's link, or Prepare) and waits for nothing, else 0. */
  const opens = async (id) => ((await count(`${row(id)} [data-testid="chapter-after"]`)) === 0 && (await count(`${row(id)} .chapter-title a, ${row(id)} button`)) > 0 ? 1 : 0);
  /** The Mark item of a chapter's menu (right-click, or a long press on a phone): "Mark read", "Mark unread", or null. */
  const markOf = async (id) => (await t.menuLabels(row(id))).find((l) => /^Mark (un)?read$/.test(l)) ?? null;
  /** Waits until a chapter's menu offers `label` (a job marks it in the background). */
  /** The Mark item of every section's menu on a chapter's contents page. */
  const unitMarks = async () => {
    const ids = await page.evaluate(() => [...document.querySelectorAll('[data-testid="reader-contents"] li[data-unit]')].map((li) => li.dataset.unit));
    const out = [];
    for (const id of ids) out.push((await t.menuLabels(`[data-unit="${id}"]`)).find((l) => /^Mark/.test(l)) ?? "none");
    return out;
  };
  const waitMark = async (id, label, ms = 60_000) => {
    const end = Date.now() + ms;
    for (;;) {
      if ((await count(`${row(id)} [data-testid="chapter-marking"]`)) === 0 && (await markOf(id)) === label) return;
      if (Date.now() > end) throw new Error(`chapter ${id}: no ${label} in its menu`);
      await page.waitForTimeout(500);
    }
  };

  await step("a Study book: what is open to read, and no buttons for the whole book", async () => {
    await page.goto(BASE + "/");
    await page.evaluate(() => localStorage.setItem("margin.intro.*all", "1"));
    await page.goto(BASE + "/books/1");
    await page.waitForSelector(row(6));
    check("open chapters open from their titles", (await opens(1)) === 1 && (await opens(6)) === 1 && (await opens(3)) === 1);
    check("a chapter after one not read says so instead", /^After Chapter 6$/.test(await text(`${row(7)} [data-testid="chapter-after"]`)) && (await opens(7)) === 0, await text(row(7)));
    check("each chapter waits only for its own arrows", (await count(`${row(3)} [data-testid="chapter-after"]`)) === 0 && /^After Chapter 7$/.test(await text(`${row(8)} [data-testid="chapter-after"]`)));
    check("a read chapter waits for nothing", (await count(`${row(4)} [data-testid="chapter-after"]`)) === 0 && (await markOf(4)) === "Mark unread");
    check("each chapter has Mark read, a studied one Mark unread", (await markOf(6)) === "Mark read" && (await markOf(7)) === "Mark read" && (await markOf(2)) === "Mark unread");
    check("no buttons for the whole book", (await count('[data-testid="book-marks"], [data-testid="book-mark-read"], [data-testid="book-mark-unread"]')) === 0);
    await shot("marking-01-book");
  });

  await step("a chapter not open yet: its page, with its sections", async () => {
    await go("/chapters/8");
    await page.waitForSelector('[data-testid="chapter-after"]');
    check("its page says what it comes after", /^Comes after Chapter 7, not read yet\.$/.test(await text('[data-testid="chapter-after"]')), await text('[data-testid="chapter-after"]'));
    check("no Mark reading complete", (await page.locator("button", { hasText: "Mark reading complete" }).count()) === 0);
    await page.waitForSelector('[data-testid="reader-contents"]');
    check("its sections are listed and open", (await count('[data-testid="reader-contents"] li a.reader-entry')) > 0);
    check("a line in place of Start reading", /^Comes after Chapter 7, not read yet\.$/.test(await text('[data-testid="chapter-after"]')) && (await page.locator("a", { hasText: "Start reading" }).count()) === 0);
    await shot("marking-02-not-open");
    await go("/books/1");
    await page.waitForSelector(row(6));
  });

  await step("a Study book: a chapter with sections marked read", async () => {
    await t.menu(row(6), "Mark read");
    const s = await summary();
    check("titled with the chapter", /Mark Chapter 6 read/.test(await text(".modal-head h3")), await text(".modal-head h3"));
    check(
      "concepts into Practice, the placement check, and the model time",
      /^\d+ concepts wait for a placement quiz; what it finds you don't know goes into Practice, a few a day\. Writing their questions takes about 13 min of model time\.$/.test(s),
      s,
    );
    check("short: no more than two lines", (await lines()) <= 2);
    await shot("marking-03-chapter-confirm", false);
    await confirm();
    await page.waitForSelector('[data-testid="mark-done"]');
    check("done, in a line: its sections, and the chapter complete", /^3 sections marked read\. Chapter 6 is complete\.$/.test(await done()), await done());
    await page.waitForSelector(`${row(6)}[data-chapter-state="studied"]`);
    check("the chapter is studied, and offers Mark unread", (await markOf(6)) === "Mark unread");
    await page.waitForFunction(() => !document.querySelector('tr[data-chapter-id="7"] [data-testid="chapter-after"]'));
    check("the chapter after it opens; the one after that waits for it", (await opens(7)) === 1 && /^After Chapter 7$/.test(await text(`${row(8)} [data-testid="chapter-after"]`)));
    await page.waitForSelector('[data-testid="placement-check"]');
    check("a placement check is offered", /^Chapter 6 is marked read\. Check what you already know in it\.$/.test(await text('[data-testid="placement-check"]')), await text('[data-testid="placement-check"]'));
    check("over that chapter", (await page.getAttribute('[data-testid="placement-check"] a', "href")) === "/books/1/diagnostic?chapters=6");
    await shot("marking-04-chapter-read");
  });

  await step("the placement quiz on the chapter's page and Today", async () => {
    await go("/chapters/6");
    await page.waitForSelector('[data-testid="chapter-placement"]');
    check("the chapter's page offers it, in a line", /^Placement quiz waiting for this chapter\.$/.test(await text('[data-testid="chapter-placement"]')) && (await page.getAttribute('[data-testid="chapter-placement"] a', "href")) === "/books/1/diagnostic?chapters=6", await text('[data-testid="chapter-placement"]'));
    await go("/today");
    await page.waitForSelector('[data-book-id="1"] [data-testid="book-check"]');
    check("Today's book line links to it", (await page.getAttribute('[data-book-id="1"] [data-testid="book-check"]', "href")) === "/books/1/diagnostic?chapters=6");
    await shot("marking-04b-today-check");
    await page.click('[data-book-id="1"] [data-testid="book-check"]');
    await page.waitForSelector('[data-testid="placement-scope"]');
    check("it opens the placement quiz on that chapter", /Placement quiz: Chapter 6/.test(await text("h1")), await text("h1"));
    await go("/books/1");
    await page.waitForSelector(row(6));
  });

  await step("the chapter's sections show it, and Continue reading goes on", async () => {
    await go("/chapters/6");
    await page.waitForSelector('[data-testid="reader-contents"]');
    check("every section read", (await count('[data-testid="reader-contents"] li.is-read')) === 3);
    check("each offers Mark unread", (await unitMarks()).every((l) => l === "Mark unread"));
    check("nothing left to read here", (await count('a:has-text("Continue reading"), a:has-text("Start reading")')) === 0);
    await go("/books/1");
    await page.waitForSelector(row(7));
    const cont = await page.getAttribute('[data-testid="book-continue"]', "href");
    check("Continue reading goes on to the next chapter", cont === "/read/701", cont);
  });

  await step("a Study book: the chapter marked unread", async () => {
    await t.menu(row(6), "Mark unread");
    const s = await summary();
    // Those with answers would stay (none has any here: tests/test_marking.py covers it).
    check("concepts leave Practice", /^\d+ concepts? leaves? Practice\./.test(s), s);
    check("the unseen test locks again", /Its unseen tests lock again\.$/.test(s), s);
    check("short: no more than two lines", (await lines()) <= 2);
    await shot("marking-05-chapter-unread-confirm", false);
    await confirm();
    await page.waitForSelector(`${row(6)}[data-chapter-state="ready"]`);
    check("the chapter is back to Ready, with Mark read", (await markOf(6)) === "Mark read");
    check("done, in a line", /^3 sections marked unread\. Chapter 6 is no longer complete\.$/.test(await done()), await done());
    await page.waitForSelector(`${row(7)} [data-testid="chapter-after"]`);
    check("the chapter after it waits again", (await opens(7)) === 0);
    check("no placement check any more", (await count('[data-testid="placement-check"]')) === 0);
  });

  await step("a chapter with no sections yet: a job prepares its text, then marks it", async () => {
    await t.menu(row(3), "Mark read");
    const s = await summary();
    // Its concepts are studied already (the fixtures' first five chapters are learned): only the model time.
    check("the model time for its practice", /^Writing its practice questions takes about 13 min of model time\./.test(s), s);
    check("its text prepared first", /Its text is prepared first\.$/.test(s), s);
    check("two lines", (await lines()) === 2);
    await shot("marking-06-no-sections-confirm", false);
    await confirm();
    await page.waitForFunction(() => /once its text is prepared/.test(document.querySelector('[data-testid="mark-done"]')?.textContent || ""));
    check("done: marked once its text is prepared", /^Marked read\. Chapter 3 is marked once its text is prepared\.$/.test(await done()), await done());
    await page.waitForSelector(`${row(3)} [data-testid="chapter-marking"]`);
    check("the job, in plain words", /Marking chapter 3 read/.test(await text('[data-testid="book-jobs"]')), await text('[data-testid="book-jobs"]'));
    await shot("marking-07-marking-job");
    await page.waitForSelector(`${row(3)}[data-chapter-state="studied"]`, { timeout: 20_000 });
    check("then it is read, with Mark unread", (await markOf(3)) === "Mark unread");
  });

  await step("sections marked read and unread at once, with no dialog", async () => {
    await go("/chapters/6");
    await page.waitForSelector('[data-unit="601"]');
    check("no buttons beside the sections", (await count('[data-testid="reader-contents"] li button')) === 0);
    const before = await unitMarks();
    check("every unread section has Mark read in its menu", before.length === 3 && before.every((l) => l === "Mark read"), before.join("|"));
    await shot("marking-08-contents");
    await t.menu('[data-unit="601"]', "Mark read");
    await page.waitForSelector('[data-unit="601"].is-read');
    check("no dialog", (await count(dialog)) === 0);
    check("done, in a line", /^1 section marked read\.$/.test(await done()), await done());
    await t.menu('[data-unit="603"]', "Mark read");
    await page.waitForSelector('[data-unit="603"].is-read');
    await t.menu('[data-unit="602"]', "Mark read");
    await page.waitForSelector('[data-unit="602"].is-read');
    check("the last section completes the chapter", /^1 section marked read\. Chapter 6 is complete\.$/.test(await done()), await done());
    check("every section offers Mark unread", (await unitMarks()).every((l) => l === "Mark unread"));
    await shot("marking-09-sections-read");
    await t.menu('[data-unit="601"]', "Mark unread");
    await page.waitForSelector('[data-unit="601"]:not(.is-read)');
    check("no dialog for Mark unread either", (await count(dialog)) === 0);
    check("a section unmarked takes the chapter out of complete", /^1 section marked unread\. Chapter 6 is no longer complete\.$/.test(await done()), await done());
    check("6.2 and 6.3 still read", (await count('[data-unit="602"].is-read')) === 1 && (await count('[data-unit="603"].is-read')) === 1);
  });

  await step("a Read-only book: nothing waits; a chapter marked read, then unread", async () => {
    // The Study book's marking job done first: it moves its book up the Library when it ends.
    await go("/books/1");
    await page.waitForSelector(row(1));
    await page.waitForFunction(() => !document.querySelector('[data-testid="chapter-marking"]'), null, { timeout: 60_000 });
    await go("/books/3");
    await page.waitForSelector(row(301));
    check("every chapter open, with Mark read", (await count('[data-testid="chapter-after"]')) === 0 && (await count(`${row(302)} .chapter-title a`)) === 1 && (await markOf(300)) === "Mark read");
    // The first chapter's sections, so that it is marked at once.
    await go("/chapters/300");
    await page.waitForSelector('[data-testid="reader-contents"]');
    await go("/books/3");
    await page.waitForSelector(row(300));
    await t.menu(row(300), "Mark read");
    const s = await summary();
    check("no concepts or tests in a Read-only book", !/Practice|unseen test|concept/.test(await text(dialog)), s);
    await shot("marking-10-read-only-confirm", false);
    await confirm();
    await waitMark(300, "Mark unread");
    check("done, in a line", /^2 sections marked read\.$/.test(await done()), await done());
    const cont = await page.getAttribute('[data-testid="book-continue"]', "href");
    check("Continue reading goes past it", cont === "/read/30101", cont);
    await go("/");
    await page.waitForSelector(".lib-row");
    check("the book is first in the Library", (await page.getAttribute(".lib-row", "data-book-id")) === "3");
    await go("/books/3");
    await waitMark(300, "Mark unread");
    await t.menu(row(300), "Mark unread");
    await summary();
    await shot("marking-11-read-only-unread-confirm", false);
    await confirm();
    await waitMark(300, "Mark read");
    check("marked unread: its sections", /^2 sections marked unread\.$/.test(await done()), await done());
  });

  await t.finish("marking");
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
