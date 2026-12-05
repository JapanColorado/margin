// Marking read and unread, against the MOCK build (see run.cjs).
//
// A Study book (Odds & Ends): a chapter with sections marked read from its row on the book's page
// (the confirmation's counts: sections, concepts into Practice, practice written in the
// background, the unseen test's clock) and marked unread again (what leaves Practice, the test
// locked again); a chapter with no sections yet, marked by a job that prepares its text first;
// "Read up to here" on a section of a chapter's list, which marks every earlier chapter too, and a
// read section's Mark unread; Mark whole book read, looked at and cancelled. A Read-only book
// (Rivers and the Land): a chapter marked read (no concepts, no Practice), Continue reading then
// going past it, the book first in the Library; Mark whole book unread.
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
  const summary = async () => {
    await page.waitForSelector('[data-testid="mark-summary"]');
    return text('[data-testid="mark-summary"]');
  };
  const confirm = async () => {
    await page.click('[data-testid="mark-confirm"]');
    await page.waitForSelector(dialog, { state: "detached" });
  };

  await step("a Study book: a chapter with sections marked read", async () => {
    await page.goto(BASE + "/");
    await page.evaluate(() => localStorage.setItem("margin.intro.*all", "1"));
    await page.goto(BASE + "/books/1");
    await page.waitForSelector(row(6));
    check("each chapter has Mark read", (await count(`${row(6)} [data-testid="chapter-mark-read"]`)) === 1 && (await count(`${row(5)} [data-testid="chapter-mark-read"]`)) === 1);
    check("a studied chapter offers Mark unread", (await count(`${row(2)} [data-testid="chapter-mark-unread"]`)) === 1);
    check("the whole book's buttons", (await count('[data-testid="book-mark-read"]')) === 1 && (await count('[data-testid="book-mark-unread"]')) === 1);
    await shot("marking-01-book");
    await page.click(`${row(6)} [data-testid="chapter-mark-read"]`);
    const s = await summary();
    check("titled with the chapter", /Mark Chapter 6 read/.test(await text(".modal-head h3")), await text(".modal-head h3"));
    check("how many sections", /^3 sections are marked read\./.test(s), s);
    check("concepts into Practice", /\d+ concepts go into Practice, as when you finish a section here/.test(s), s);
    check("practice written in the background, with the time", /practice questions are then written in the background, using model time: about 13 min a chapter/.test(s), s);
    check("the unseen test's clock", /Your reading of Chapter 6 is marked complete: its unseen test opens in 7 days/.test(s), s);
    await shot("marking-02-chapter-confirm", false);
    await confirm();
    await page.waitForSelector('[data-testid="mark-done"]');
    check("done, in a line", /^3 sections marked read\.$/.test(await text('[data-testid="mark-done"]')), await text('[data-testid="mark-done"]'));
    await page.waitForSelector(`${row(6)}[data-chapter-state="studied"]`);
    check("the chapter is studied, and offers Mark unread", (await count(`${row(6)} [data-testid="chapter-mark-unread"]`)) === 1);
    await shot("marking-03-chapter-read");
  });

  await step("the chapter's sections show it, and Today goes past them", async () => {
    await go("/chapters/6/read");
    await page.waitForSelector('[data-testid="reader-contents"]');
    check("every section read", (await count('[data-testid="reader-contents"] li.is-read')) === 3);
    check("each offers Mark unread", (await count('[data-testid="unit-mark-unread"]')) === 3 && (await count('[data-testid="unit-read-up-to"]')) === 0);
    check("nothing left to read here", (await count('a:has-text("Read the next section")')) === 0);
    await go("/books/1");
    await page.waitForSelector(row(7));
    const cont = await page.getAttribute('[data-testid="book-continue"]', "href");
    check("Continue reading goes on to the next chapter", cont === "/chapters/7/read", cont);
  });

  await step("a Study book: the chapter marked unread", async () => {
    await page.click(`${row(6)} [data-testid="chapter-mark-unread"]`);
    const s = await summary();
    check("how many sections", /^3 sections are marked unread\./.test(s), s);
    // Those with answers would stay (none has any here: tests/test_marking.py covers it).
    check("concepts leave Practice", /\d+ concepts? leaves? Practice\./.test(s), s);
    check("the unseen test locks again", /Chapter 6 is no longer marked complete: its unseen test locks again/.test(s), s);
    check("practice written is kept", /Practice questions already written are kept/.test(s), s);
    await shot("marking-04-chapter-unread-confirm", false);
    await confirm();
    await page.waitForSelector(`${row(6)}[data-chapter-state="ready"]`);
    check("the chapter is back to Ready, with Mark read", (await count(`${row(6)} [data-testid="chapter-mark-read"]`)) === 1);
    check("done, in a line", /^3 sections marked unread\.$/.test(await text('[data-testid="mark-done"]')), await text('[data-testid="mark-done"]'));
  });

  await step("a chapter with no sections yet: a job prepares its text, then marks it", async () => {
    await page.click(`${row(5)} [data-testid="chapter-mark-read"]`);
    const s = await summary();
    check("says it has no sections yet, and what happens", /Chapter 5 has no sections yet\. Margin prepares its text in the background, then marks it read\./.test(s), s);
    check("its practice and its test", /practice questions are then written in the background/.test(s) && /Your reading of Chapter 5 is marked complete/.test(s), s);
    check("no count of sections to give", !/sections? (is|are) marked read/.test(s), s);
    await shot("marking-05-no-sections-confirm", false);
    await confirm();
    check("done: marked once its text is prepared", /Chapter 5 is marked once its text is prepared/.test(await text('[data-testid="mark-done"]')), await text('[data-testid="mark-done"]'));
    await page.waitForSelector(`${row(5)} [data-testid="chapter-marking"]`);
    check("the job, in plain words", /Preparing the text of chapter 5, Calculating Probabilities, then marking it read/.test(await text('[data-testid="book-jobs"]')), await text('[data-testid="book-jobs"]'));
    await shot("marking-06-marking-job");
    await page.waitForSelector(`${row(5)}[data-chapter-state="studied"]`, { timeout: 20_000 });
    check("then it is read, with Mark unread", (await count(`${row(5)} [data-testid="chapter-mark-unread"]`)) === 1);
  });

  await step("Read up to here, and a section marked unread", async () => {
    await go("/chapters/6/read");
    await page.waitForSelector('[data-unit="602"] [data-testid="unit-read-up-to"]');
    await shot("marking-07-contents");
    await page.click('[data-unit="602"] [data-testid="unit-read-up-to"]');
    const s = await summary();
    check("this section and the one before it", /^2 sections are marked read\./.test(s), s);
    check("the earlier chapters with no sections", /Chapters 1, 2, 3 and 4 have no sections yet/.test(s), s);
    check("the earlier chapters completed, not this one", /Your reading of Chapters 1, 3 and 4 is marked complete/.test(s) && !/Chapter 6/.test(s), s);
    check("chapter 5's sections, read already", /4 were read already/.test(s), s);
    await shot("marking-08-up-to-here-confirm", false);
    await confirm();
    await page.waitForSelector('[data-unit="602"].is-read');
    check("6.1 and 6.2 read, 6.3 not", (await count('[data-unit="601"].is-read')) === 1 && (await count('[data-unit="603"].is-read')) === 0);
    check("a read section offers Mark unread, the unread one Read up to here", (await count('[data-unit="601"] [data-testid="unit-mark-unread"]')) === 1 && (await count('[data-unit="603"] [data-testid="unit-read-up-to"]')) === 1);
    await shot("marking-09-up-to-here-done");
    await page.click('[data-unit="601"] [data-testid="unit-mark-unread"]');
    const u = await summary();
    check("one section", /^1 section is marked unread\./.test(u), u);
    check("this chapter's completion left alone", !/no longer marked complete/.test(u), u);
    await confirm();
    await page.waitForSelector('[data-unit="601"]:not(.is-read)');
    check("6.1 unread again, 6.2 still read", (await count('[data-unit="602"].is-read')) === 1);
  });

  await step("Mark whole book read: looked at, then cancelled", async () => {
    await go("/books/1");
    await page.waitForSelector('[data-testid="book-mark-read"]');
    await page.click('[data-testid="book-mark-read"]');
    const s = await summary();
    check("the chapters with no sections", /have no sections yet\. Margin prepares their text in the background/.test(s), s);
    check("the practice, with the time for all of it", /about \d+ h \d\d min for \d+ chapters/.test(s), s);
    check("the unseen tests' clocks", /unseen tests open in \d+ days/.test(s), s);
    await shot("marking-10-whole-book-confirm", false);
    await page.click(`${dialog} button:has-text("Cancel")`);
    await page.waitForSelector(dialog, { state: "detached" });
    check("nothing done", (await count(`${row(8)} [data-testid="chapter-mark-read"]`)) === 1);
  });

  await step("a Read-only book: a chapter marked read, then the whole book unread", async () => {
    // The Study book's marking jobs done first: each moves its book up the Library when it ends.
    await go("/books/1");
    await page.waitForSelector(row(1));
    await page.waitForFunction(() => !document.querySelector('[data-testid="chapter-marking"]'), null, { timeout: 60_000 });
    await go("/books/3");
    await page.waitForSelector(row(301));
    check("its chapters have Mark read", (await count(`${row(300)} [data-testid="chapter-mark-read"]`)) === 1);
    // The first chapter's sections, so that it is marked at once.
    await go("/chapters/300/read");
    await page.waitForSelector('[data-testid="reader-contents"]');
    await go("/books/3");
    await page.waitForSelector(row(300));
    await page.click(`${row(300)} [data-testid="chapter-mark-read"]`);
    const s = await summary();
    check("only the reading", /^2 sections are marked read\.$/.test(s), s);
    check("no concepts or tests in a Read-only book", !/Practice|unseen test|concept/.test(s), s);
    await shot("marking-11-read-only-confirm", false);
    await confirm();
    await page.waitForSelector(`${row(300)} [data-testid="chapter-mark-unread"]`);
    const cont = await page.getAttribute('[data-testid="book-continue"]', "href");
    check("Continue reading goes past it", cont === "/chapters/301/read", cont);
    await go("/");
    await page.waitForSelector(".lib-row");
    check("the book is first in the Library", (await page.getAttribute(".lib-row", "data-book-id")) === "3");
    await go("/books/3");
    await page.waitForSelector('[data-testid="book-mark-unread"]');
    await page.click('[data-testid="book-mark-unread"]');
    const u = await summary();
    check("the whole book unread: its sections", /^2 sections are marked unread\.$/.test(u), u);
    await shot("marking-12-read-only-unread-confirm", false);
    await confirm();
    await page.waitForSelector(`${row(300)} [data-testid="chapter-mark-read"]`);
    check("nothing marked read now", (await count('[data-testid="book-mark-unread"]')) === 0);
  });

  await t.finish("marking");
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
