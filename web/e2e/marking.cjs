// Marking read and unread, and the order of reading, against the MOCK build (see run.cjs).
//
// A Study book (Odds & Ends), whose map runs 1 → 3 → 4 → 5 → 6 → 7 → 8 …: no buttons for the
// whole book; a chapter that comes after one not read yet says "After Chapter 7" in place of Open
// (on its row, its chapter page and its contents, whose sections still open); a chapter marked
// read from its row behind a confirmation of two lines at most (concepts into Practice and the
// model time), which opens the chapter after it, and marked unread again (what leaves Practice,
// its unseen test locked again); a chapter with no sections yet, marked by a job that prepares
// its text first; sections marked read and unread on the contents page at once, with no dialog,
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
  /** Open, Prepare or Try again on a chapter's row (its Mark read is apart). */
  const opens = (id) => count(`${row(id)} a.btn, ${row(id)} button:not([data-testid^="chapter-mark"])`);

  await step("a Study book: what is open to read, and no buttons for the whole book", async () => {
    await page.goto(BASE + "/");
    await page.evaluate(() => localStorage.setItem("margin.intro.*all", "1"));
    await page.goto(BASE + "/books/1");
    await page.waitForSelector(row(6));
    check("open chapters have Open or Prepare", (await opens(1)) === 1 && (await opens(6)) === 1 && (await opens(3)) === 1);
    check("a chapter after one not read says so instead", /^After Chapter 6$/.test(await text(`${row(7)} [data-testid="chapter-after"]`)) && (await opens(7)) === 0, await text(row(7)));
    check("each chapter waits only for its own arrows", (await count(`${row(3)} [data-testid="chapter-after"]`)) === 0 && /^After Chapter 7$/.test(await text(`${row(8)} [data-testid="chapter-after"]`)));
    check("a read chapter waits for nothing", (await count(`${row(4)} [data-testid="chapter-after"]`)) === 0 && (await count(`${row(4)} [data-testid="chapter-mark-unread"]`)) === 1);
    check("each chapter has Mark read, a studied one Mark unread", (await count(`${row(6)} [data-testid="chapter-mark-read"]`)) === 1 && (await count(`${row(7)} [data-testid="chapter-mark-read"]`)) === 1 && (await count(`${row(2)} [data-testid="chapter-mark-unread"]`)) === 1);
    check("no buttons for the whole book", (await count('[data-testid="book-marks"], [data-testid="book-mark-read"], [data-testid="book-mark-unread"]')) === 0);
    await shot("marking-01-book");
  });

  await step("a chapter not open yet: its page and its contents", async () => {
    await go("/chapters/8");
    await page.waitForSelector('[data-testid="chapter-after"]');
    check("its page says what it comes after", /^Comes after Chapter 7, not read yet\.$/.test(await text('[data-testid="chapter-after"]')), await text('[data-testid="chapter-after"]'));
    check("no Mark reading complete outside an experiment", (await page.locator("button", { hasText: "Mark reading complete" }).count()) === 0);
    await go("/chapters/8/read");
    await page.waitForSelector('[data-testid="reader-contents"]');
    check("its sections are listed and open", (await count('[data-testid="reader-contents"] li a.reader-entry')) > 0);
    check("a line in place of Start reading", /^Comes after Chapter 7, not read yet\.$/.test(await text('[data-testid="chapter-after"]')) && (await page.locator("a", { hasText: "Start reading" }).count()) === 0);
    await shot("marking-02-not-open");
    await go("/books/1");
    await page.waitForSelector(row(6));
  });

  await step("a Study book: a chapter with sections marked read", async () => {
    await page.click(`${row(6)} [data-testid="chapter-mark-read"]`);
    const s = await summary();
    check("titled with the chapter", /Mark Chapter 6 read/.test(await text(".modal-head h3")), await text(".modal-head h3"));
    check("concepts into Practice, and the model time", /^\d+ concepts go into Practice\. Writing their questions takes about 13 min of model time\.$/.test(s), s);
    check("short: no more than two lines", (await lines()) <= 2);
    await shot("marking-03-chapter-confirm", false);
    await confirm();
    await page.waitForSelector('[data-testid="mark-done"]');
    check("done, in a line: its sections, and the chapter complete", /^3 sections marked read\. Chapter 6 is complete\.$/.test(await done()), await done());
    await page.waitForSelector(`${row(6)}[data-chapter-state="studied"]`);
    check("the chapter is studied, and offers Mark unread", (await count(`${row(6)} [data-testid="chapter-mark-unread"]`)) === 1);
    await page.waitForFunction(() => !document.querySelector('tr[data-chapter-id="7"] [data-testid="chapter-after"]'));
    check("the chapter after it opens; the one after that waits for it", (await opens(7)) === 1 && /^After Chapter 7$/.test(await text(`${row(8)} [data-testid="chapter-after"]`)));
    await shot("marking-04-chapter-read");
  });

  await step("the chapter's sections show it, and Continue reading goes on", async () => {
    await go("/chapters/6/read");
    await page.waitForSelector('[data-testid="reader-contents"]');
    check("every section read", (await count('[data-testid="reader-contents"] li.is-read')) === 3);
    check("each offers Mark unread", (await count('[data-testid="unit-mark-unread"]')) === 3 && (await count('[data-testid="unit-mark-read"]')) === 0);
    check("nothing left to read here", (await count('a:has-text("Next section")')) === 0);
    await go("/books/1");
    await page.waitForSelector(row(7));
    const cont = await page.getAttribute('[data-testid="book-continue"]', "href");
    check("Continue reading goes on to the next chapter", cont === "/read/701", cont);
  });

  await step("a Study book: the chapter marked unread", async () => {
    await page.click(`${row(6)} [data-testid="chapter-mark-unread"]`);
    const s = await summary();
    // Those with answers would stay (none has any here: tests/test_marking.py covers it).
    check("concepts leave Practice", /^\d+ concepts? leaves? Practice\./.test(s), s);
    check("the unseen test locks again", /Its unseen tests lock again\.$/.test(s), s);
    check("short: no more than two lines", (await lines()) <= 2);
    await shot("marking-05-chapter-unread-confirm", false);
    await confirm();
    await page.waitForSelector(`${row(6)}[data-chapter-state="ready"]`);
    check("the chapter is back to Ready, with Mark read", (await count(`${row(6)} [data-testid="chapter-mark-read"]`)) === 1);
    check("done, in a line", /^3 sections marked unread\. Chapter 6 is no longer complete\.$/.test(await done()), await done());
    await page.waitForSelector(`${row(7)} [data-testid="chapter-after"]`);
    check("the chapter after it waits again", (await opens(7)) === 0);
  });

  await step("a chapter with no sections yet: a job prepares its text, then marks it", async () => {
    await page.click(`${row(3)} [data-testid="chapter-mark-read"]`);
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
    check("then it is read, with Mark unread", (await count(`${row(3)} [data-testid="chapter-mark-unread"]`)) === 1);
  });

  await step("sections marked read and unread at once, with no dialog", async () => {
    await go("/chapters/6/read");
    await page.waitForSelector('[data-unit="601"] [data-testid="unit-mark-read"]');
    check("every unread section has Mark read", (await count('[data-testid="unit-mark-read"]')) === 3 && (await count('[data-testid="unit-mark-unread"]')) === 0);
    await shot("marking-08-contents");
    await page.click('[data-unit="601"] [data-testid="unit-mark-read"]');
    await page.waitForSelector('[data-unit="601"].is-read');
    check("no dialog", (await count(dialog)) === 0);
    check("done, in a line", /^1 section marked read\.$/.test(await done()), await done());
    await page.click('[data-unit="603"] [data-testid="unit-mark-read"]');
    await page.waitForSelector('[data-unit="603"].is-read');
    await page.click('[data-unit="602"] [data-testid="unit-mark-read"]');
    await page.waitForSelector('[data-unit="602"].is-read');
    check("the last section completes the chapter", /^1 section marked read\. Chapter 6 is complete\.$/.test(await done()), await done());
    check("every section offers Mark unread", (await count('[data-testid="unit-mark-unread"]')) === 3);
    await shot("marking-09-sections-read");
    await page.click('[data-unit="601"] [data-testid="unit-mark-unread"]');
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
    check("every chapter open, with Mark read", (await count('[data-testid="chapter-after"]')) === 0 && (await count(`${row(302)} a:has-text("Open")`)) === 1 && (await count(`${row(300)} [data-testid="chapter-mark-read"]`)) === 1);
    // The first chapter's sections, so that it is marked at once.
    await go("/chapters/300/read");
    await page.waitForSelector('[data-testid="reader-contents"]');
    await go("/books/3");
    await page.waitForSelector(row(300));
    await page.click(`${row(300)} [data-testid="chapter-mark-read"]`);
    const s = await summary();
    check("no concepts or tests in a Read-only book", !/Practice|unseen test|concept/.test(await text(dialog)), s);
    await shot("marking-10-read-only-confirm", false);
    await confirm();
    await page.waitForSelector(`${row(300)} [data-testid="chapter-mark-unread"]`);
    check("done, in a line", /^2 sections marked read\.$/.test(await done()), await done());
    const cont = await page.getAttribute('[data-testid="book-continue"]', "href");
    check("Continue reading goes past it", cont === "/read/30101", cont);
    await go("/");
    await page.waitForSelector(".lib-row");
    check("the book is first in the Library", (await page.getAttribute(".lib-row", "data-book-id")) === "3");
    await go("/books/3");
    await page.waitForSelector(`${row(300)} [data-testid="chapter-mark-unread"]`);
    await page.click(`${row(300)} [data-testid="chapter-mark-unread"]`);
    await summary();
    await shot("marking-11-read-only-unread-confirm", false);
    await confirm();
    await page.waitForSelector(`${row(300)} [data-testid="chapter-mark-read"]`);
    check("marked unread: its sections", /^2 sections marked unread\.$/.test(await done()), await done());
  });

  await t.finish("marking");
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
