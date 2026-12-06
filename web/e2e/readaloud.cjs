// Web books and read-aloud against the MOCK build (see run.cjs): Open web page… on the Library (a
// private address refused, a LessWrong post opened as a Read-only web book); the web book's page
// and one of its sections in the Reader (a figure, a formula, its comments as the last section);
// Fetch a fresh copy and its report; reading aloud with rendered audio (the bar, the sentence and
// word highlighted and moving, Skip silence, pause, the next section turned to by itself) and with
// the device's voice (a stand-in speechSynthesis that gives word boundaries); Render on Colab in
// every state (narrating to done, stopped, failed, needs sign-in, low disk); Settings → Read aloud.
// Screenshots into e2e/shots/. Exits non-zero on a failed check, a layout problem (see lib.cjs)
// or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open } = require("./lib.cjs");

// The device's voice, stood in for: each word "said" in 120 ms, with a boundary event for each.
const FAKE_SPEECH = () => {
  class FakeUtterance {
    constructor(text) {
      this.text = text;
      this.rate = 1;
      this.voice = null;
    }
  }
  const timers = [];
  const synth = {
    speaking: false,
    getVoices: () => [{ name: "Test voice", lang: "en-US", localService: true, default: true, voiceURI: "test" }],
    speak(u) {
      this.speaking = true;
      window.__spoken = (window.__spoken || []).concat(u.text);
      let t = 0;
      for (const m of u.text.matchAll(/\S+/g)) {
        timers.push(setTimeout(() => u.onboundary && u.onboundary({ name: "word", charIndex: m.index }), t));
        t += 120;
      }
      timers.push(
        setTimeout(() => {
          this.speaking = false;
          if (u.onend) u.onend({});
        }, t + 40),
      );
    },
    cancel() {
      timers.splice(0).forEach(clearTimeout);
      this.speaking = false;
    },
    pause() {},
    resume() {},
  };
  Object.defineProperty(window, "speechSynthesis", { value: synth, configurable: true });
  window.SpeechSynthesisUtterance = FakeUtterance;
};

(async () => {
  const t = await open({ init: [FAKE_SPEECH], launch: { args: ["--autoplay-policy=no-user-gesture-required"] } });
  const { page, BASE, check, text, count, shot, step } = t;
  // A client-side move keeps the mock's state (a full load would reset it).
  const go = (url) =>
    page.evaluate((u) => {
      history.pushState({}, "", u);
      dispatchEvent(new PopStateEvent("popstate"));
    }, url);
  const mockAudio = (fn, arg) => page.evaluate(([f, a]) => window.__marginMockAudio[f](a), [fn, arg]);
  const bar = '[data-testid="read-bar"]';
  const attr = (sel, name) => page.getAttribute(sel, name);
  let webBook = null;

  await step("library: open web page", async () => {
    await page.goto(BASE + "/");
    // Open web page… sits with Add book's drop zone.
    await page.waitForSelector('[data-testid="add-book"]');
    await page.click('[data-testid="add-book"]');
    await page.waitForSelector('[data-testid="open-web-page"]');
    await page.click('[data-testid="open-web-page"]');
    await page.waitForSelector('[data-testid="web-page-form"]');
    await page.fill('[data-testid="web-page-url"]', "http://192.168.1.4/admin");
    await page.click('[data-testid="web-page-open"]');
    await page.waitForSelector('[data-testid="web-page-error"]');
    check("open: a private address is refused", /private address/.test(await text('[data-testid="web-page-error"]')));
    await shot("readaloud-01-open-refused");
    await page.fill('[data-testid="web-page-url"]', "lesswrong.com/posts/zorb1/on-zorblatts-and-their-teapots?commentId=x");
    await page.click('[data-testid="web-page-open"]');
    await page.waitForSelector('[data-testid="book-page"][data-mode="read"]');
    webBook = Number(/\/books\/(\d+)$/.exec(page.url())[1]);
    check("open: the post is a Read-only book, on its page", /Read only/.test(await text('[data-testid="book-mode-line"]')));
    const meta = await text('[data-testid="book-meta"]');
    check("open: the header says web page and its site, no page count", /Web page · lesswrong\.com/.test(meta) && !/\d+ (pages?|sections?)/.test(meta), meta);
    check("open: where it came from", /lesswrong\.com/.test(await text('[data-testid="book-web"] [data-testid="web-book-source"]')));
    check("open: Fetch a fresh copy", (await count('[data-testid="book-web"] [data-testid="refetch"]')) === 1);
    check("open: Render on Colab", (await count('[data-testid="book-read-aloud"] [data-testid="render-start"]')) === 1);
    await shot("readaloud-02-web-book");
    // In the Library: its row says which site it came from.
    await go("/");
    await page.waitForSelector(`.lib-row[data-book-id="${webBook}"]`);
    const where = await text(`.lib-row[data-book-id="${webBook}"] [data-testid="book-where"]`);
    check("library: the web book's row names its site", /From lesswrong\.com · not started/.test(where), where);
    await go(`/books/${webBook}`);
    await page.waitForSelector(`[data-testid="book-page"][data-book-id="${webBook}"] [data-testid="book-continue"]`);
  });

  await step("a Study book's page: Read aloud, no Web page", async () => {
    await go("/books/1");
    await page.waitForSelector('[data-testid="book-page"][data-mode="study"]');
    await page.waitForSelector('[data-testid="book-read-aloud"] [data-testid="render-controls"]');
    check("study book: Read aloud on its page", /Render on Colab/.test(await text('[data-testid="book-read-aloud"]')));
    check("study book: no Web page block", (await count('[data-testid="book-web"]')) === 0);
    check("study book: the header keeps its format", /PDF · \d+ pages/.test(await text('[data-testid="book-meta"]')), await text('[data-testid="book-meta"]'));
    await page.locator('[data-testid="book-read-aloud"]').scrollIntoViewIfNeeded();
    await shot("readaloud-02b-study-book");
    await go(`/books/${webBook}`);
    await page.waitForSelector(`[data-testid="book-page"][data-book-id="${webBook}"] [data-testid="book-continue"]`);
  });

  await step("web book: a section in the Reader", async () => {
    // Its contents, from its chapter's title (Continue reading opens the first section itself).
    await page.click(`[data-testid="book-page"][data-book-id="${webBook}"] [data-testid="book-chapters"] tr[data-chapter-id] a[href$="/read"] >> nth=0`);
    await page.waitForSelector('[data-testid="reader-contents"]');
    const sections = await page.$$eval('[data-testid="reader-contents"] li', (els) => els.map((e) => e.textContent));
    check("contents: the post's sections, then its comments", sections.length === 3 && /Comments/.test(sections[2]), sections.join(" | "));
    await page.click('[data-testid="reader-contents"] li:first-child a');
    await page.waitForSelector('[data-testid="reader-unit"]');
    check("unit: its figure", (await count(".reader-figure img")) === 1);
    check("unit: its formula", (await count(".reader-flow .katex")) >= 1);
    check("unit: no page numbers", (await count(".reader-page")) === 0);
    await shot("readaloud-03-web-unit");
  });

  await step("web book: fetch a fresh copy", async () => {
    await go(`/books/${webBook}`);
    await page.waitForSelector('[data-testid="refetch"]');
    await page.click('[data-testid="refetch"]');
    await page.waitForSelector('[data-testid="refetch-confirm"]');
    await page.click('[data-testid="refetch-confirm"]');
    await page.waitForSelector('[data-testid="refetch-report"]');
    const r = await text('[data-testid="refetch-report"]');
    check("refetch: what came", /4 sections/.test(r), r.slice(0, 120));
    check("refetch: what was found again", /2 passages and notes found again/.test(r));
    check("refetch: the passage not found, by its words", /invisible ink/.test(await text('[data-testid="refetch-unplaced"] + ul')));
    await shot("readaloud-04-refetch-report");
    await page.click('[data-testid="refetch-done"]');
    await go(`/chapters/${webBook * 1000 + 1}/read`);
    await page.waitForSelector('[data-testid="reader-contents"]');
    check("refetch: the new section is there", /Feeding/.test(await text('[data-testid="reader-contents"]')));
  });

  await step("read aloud: the device's voice", async () => {
    await go(`/read/${(webBook * 1000 + 1) * 100 + 2}`);
    await page.waitForSelector('[data-testid="read-aloud"]');
    await page.click('[data-testid="read-aloud"]');
    await page.waitForSelector(`${bar}[data-mode="speech"][data-phase="playing"]`);
    const w0 = Number(await attr(bar, "data-word"));
    await page.waitForFunction((b) => Number(document.querySelector(b).dataset.word) > 1, bar);
    check("speech: the word highlight moves", Number(await attr(bar, "data-word")) > w0);
    check("speech: a sentence and a word are highlighted", await page.evaluate(() => CSS.highlights.has("margin-read") && CSS.highlights.has("margin-read-word")));
    check("speech: no Skip silence for the device's voice", (await count('[data-testid="read-skip"]')) === 0);
    check("speech: said aloud", await page.evaluate(() => (window.__spoken || []).some((s) => /Rinsing/.test(s))));
    await page.waitForFunction((b) => Number(document.querySelector(b).dataset.sentence) >= 4, bar, { timeout: 20000 });
    check("speech: a table read whole", await page.evaluate(() => (window.__spoken || []).some((s) => /^A table of 3 rows/.test(s))));
    await shot("readaloud-05-speech");
    await page.click('[data-testid="read-close"]');
    await page.waitForSelector(bar, { state: "detached" });
    check("speech: closed, nothing highlighted", await page.evaluate(() => !CSS.highlights.has("margin-read")));
  });

  await step("read aloud: rendered audio", async () => {
    await go("/read/30001");
    await page.waitForSelector('[data-testid="read-aloud"]');
    await page.click('[data-testid="read-aloud"]');
    await page.waitForSelector(`${bar}[data-mode="audio"][data-phase="playing"]`);
    check("audio: Kokoro's voice named", /Kokoro, Heart/.test(await text('[data-testid="read-bar-status"]')));
    check("audio: at the speed in Settings", /2\.3×/.test(await text('[data-testid="read-speed"]')));
    // (The section's heading is the page's title, not in the text: the first paragraph's words are.)
    await page.waitForFunction((b) => Number(document.querySelector(b).dataset.sentence) >= 1 && Number(document.querySelector(b).dataset.word) >= 2, bar, { timeout: 15000 });
    check("audio: the word highlight moves with the audio", await page.evaluate(() => CSS.highlights.has("margin-read-word")));
    check("audio: Skip silence on, as in Settings", (await attr('[data-testid="read-skip"]', "aria-pressed")) === "true");
    await shot("readaloud-06-audio");
    await page.click('[data-testid="read-skip"]');
    check("audio: Skip silence off", (await attr('[data-testid="read-skip"]', "aria-pressed")) === "false");
    await page.click('[data-testid="read-skip"]');
    await page.click('[data-testid="read-faster"]');
    check("audio: faster", /2\.4×/.test(await text('[data-testid="read-speed"]')));
    await page.click('[data-testid="read-play"]');
    await page.waitForSelector(`${bar}[data-phase="paused"]`);
    const s = await attr(bar, "data-sentence");
    await page.waitForTimeout(700);
    check("audio: paused stays put", (await attr(bar, "data-sentence")) === s);
    // On to the last sentence, and the next section is opened and read by itself.
    for (let i = 0; i < 4; i++) await page.click('[data-testid="read-next"]');
    await page.waitForURL(/\/read\/30002$/, { timeout: 30000 });
    await page.waitForSelector(`${bar}[data-phase="playing"]`);
    check("audio: the next section, read on", /Catchments/.test(await text('[data-testid="read-bar"] .read-bar-title')));
    await page.click('[data-testid="read-close"]');
  });

  await step("render on colab: narrating to done", async () => {
    await go(`/books/${webBook}`);
    await page.waitForSelector('[data-testid="render-start"]');
    await page.click('[data-testid="render-start"]');
    await page.waitForSelector('[data-testid="render-controls"][data-state="narrating"], [data-testid="render-controls"][data-state="queued"]');
    check("render: Stop rendering offered", (await count('[data-testid="render-stop"]')) === 1);
    await page.waitForSelector('[data-testid="render-controls"][data-state="rendering"]', { timeout: 10000 });
    check("render: progress", (await count('[data-testid="render-controls"] .meter')) === 1 && /Rendering/.test(await text('[data-testid="render-status"]')));
    await shot("readaloud-07-rendering");
    await page.waitForSelector('[data-testid="render-controls"][data-state="done"]', { timeout: 15000 });
    check("render: done, GPU released", /released/.test(await text('[data-testid="render-status"]')));
    await shot("readaloud-08-rendered");
  });

  await step("render on colab: stopped, failed, needs sign-in, low disk", async () => {
    await mockAudio("unrender", webBook);
    await mockAudio("forget", webBook);
    await go("/");
    await go(`/books/${webBook}`);
    await page.waitForSelector('[data-testid="render-start"]');
    await page.click('[data-testid="render-start"]');
    await page.waitForSelector('[data-testid="render-stop"]');
    await page.click('[data-testid="render-stop"]');
    await page.waitForSelector('[data-testid="render-controls"][data-state="stopped"]');
    check("stop: said so", /released/.test(await text('[data-testid="render-status"]')));
    await mockAudio("setColab", { failNext: true });
    await page.click('[data-testid="render-start"]');
    await page.waitForSelector('[data-testid="render-controls"][data-state="failed"]', { timeout: 15000 });
    check("failed: the reason", /CUDA out of memory/.test(await text('[data-testid="render-status"]')) && /Render again/.test(await text('[data-testid="render-start"]')));
    await shot("readaloud-09-failed");
    await mockAudio("setColab", { signed_in: false });
    await go("/");
    await go(`/books/${webBook}`);
    await page.waitForSelector('[data-testid="render-controls"][data-state="needs_sign_in"]');
    check("sign-in: no button, a way to the steps", (await count('[data-testid="render-start"]')) === 0 && (await count('[data-testid="render-sign-in"]')) === 1);
    await shot("readaloud-10-needs-sign-in");
    await page.click('[data-testid="render-sign-in"]');
    await page.waitForSelector('[data-testid="colab-sign-in"]');
    const steps = await text('[data-testid="colab-sign-in"]');
    check("sign-in: the steps", /ssh rdwhite-vps/.test(steps) && /docker exec -it margin-web margin colab sign-in/.test(steps));
    await shot("readaloud-11-settings-sign-in");
    await mockAudio("setColab", { signed_in: true, free_gb: 0.8 });
    await go("/");
    await go(`/books/${webBook}`);
    await page.waitForSelector('[data-testid="render-controls"][data-state="low_disk"]');
    check("low disk: refused, said why", /0\.8 GB/.test(await text('[data-testid="render-status"]')) && (await count('[data-testid="render-start"]')) === 0);
    await shot("readaloud-12-low-disk");
    await mockAudio("setColab", { free_gb: 31.4 });
  });

  await step("settings: the read aloud tab", async () => {
    await go("/settings/read-aloud");
    await page.waitForSelector('[data-testid="config-read-aloud"]');
    const card = await text('[data-testid="config-read-aloud"]');
    check("settings: voice, speed, skip silence, GPU", /Voice/.test(card) && /Speed/.test(card) && /Skip silence/.test(card) && /Colab GPU/.test(card));
    check("settings: the defaults", (await page.inputValue('[data-key="read_aloud.voice"] select')) === "af_heart" && (await page.isChecked('[data-key="read_aloud.skip_silence"] input')));
    check("settings: Colab signed in", (await attr('[data-testid="colab-card"]', "data-signed-in")) === "1");
    check("settings: the tab is in the tab bar", (await count('[data-testid="settings-tabs"] a[href="/settings/read-aloud"]')) === 1);
    await shot("readaloud-13-settings");
  });

  await t.finish("readaloud");
})();
