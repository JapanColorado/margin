// The oral examiner against the MOCK build (see run.cjs). Real speech recognition cannot run
// headless (no microphone, no speech service), so a scripted fake SpeechRecognition is injected
// before the app loads. Three passes over the same block:
//   A  the fake recognises a scripted answer: live transcript, edit a misheard word, submit
//      (spoken: true), rubric, spot-check
//   B  the fake refuses the microphone: the block says so and falls back to typing; the
//      grader is unreachable, so the spot-check is required
//   C  no SpeechRecognition at all (Firefox, most desktop Safari): typed, spoken: false
// Screenshots into e2e/shots/. Exits non-zero on a failed check, a layout problem (see
// lib.cjs) or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open } = require("./lib.cjs");

// What the fake does is chosen per page load through localStorage["e2e.speech"]:
//   "none"  remove the API    "deny"  fail with not-allowed    otherwise  play the script
const fakeSpeech = () => {
  let mode = null;
  try {
    mode = localStorage.getItem("e2e.speech");
  } catch (e) {}
  if (mode === "none") {
    for (const k of ["SpeechRecognition", "webkitSpeechRecognition"]) Object.defineProperty(window, k, { value: undefined, configurable: true, writable: true });
    return;
  }
  const SCRIPT = [
    ["independent means", false],
    ["Independent means one outcome does not change the probability of the other.", true],
    ["the wheel has", false],
    ["The wheel has no memory, so each spin has the same chances.", true],
    ["Expecting black to be dew is the gambler's fallacy.", true],
  ];
  window.__speechStarts = [];
  class FakeRecognition {
    start() {
      window.__speechStarts.push({ continuous: this.continuous, interimResults: this.interimResults, lang: this.lang });
      this._stopped = false;
      if (mode === "deny") {
        setTimeout(() => this.onerror && this.onerror({ error: "not-allowed" }), 20);
        setTimeout(() => this.onend && this.onend(), 40);
        return;
      }
      const finals = [];
      let i = 0;
      const emit = () => {
        if (this._stopped || i >= SCRIPT.length) return;
        const [transcript, isFinal] = SCRIPT[i++];
        const result = { isFinal, 0: { transcript } };
        const results = finals.concat([result]);
        if (isFinal) finals.push(result);
        if (this.onresult) this.onresult({ resultIndex: results.length - 1, results });
        this._timer = setTimeout(emit, isFinal ? 250 : 500);
      };
      setTimeout(() => this.onstart && this.onstart(), 20);
      setTimeout(() => this.onspeechstart && this.onspeechstart(), 60);
      this._timer = setTimeout(emit, 150);
    }
    stop() {
      this._stopped = true;
      clearTimeout(this._timer);
      setTimeout(() => this.onend && this.onend(), 15);
    }
    abort() {
      this._stopped = true;
      clearTimeout(this._timer);
    }
  }
  window.SpeechRecognition = FakeRecognition;
  window.webkitSpeechRecognition = FakeRecognition;
};

(async () => {
  const t = await open({ init: [fakeSpeech] });
  const { page, BASE, check, text, count, shot, step } = t;
  const clickText = (label) => page.locator(`button:has-text("${label}")`).first().click();
  const field = '[data-testid="transcript-text"]';
  const speech = () => page.getAttribute(".transcript-speech", "data-speech");

  // Start a session and go straight to its oral block: the blocks before it are marked done
  // through the mock, and the page resumes at the first block that is not.
  const toOralBlock = async (mode) => {
    await page.goto(BASE + "/books/1/today");
    await page.evaluate((m) => (m ? localStorage.setItem("e2e.speech", m) : localStorage.removeItem("e2e.speech")), mode);
    await page.reload();
    await page.waitForSelector('[data-testid="today-counts"]');
    await clickText("Start session");
    await page.waitForSelector('[data-testid="forecast-block"]');
    const oral = await page.evaluate(async () => {
      const id = Number(location.pathname.split("/").pop());
      const api = window.__crucibleMock;
      const s = await api.dailySession(id);
      await api.dailyForecast(id, { score: 0.6 });
      const at = s.blocks.findIndex((b) => b.type === "oral");
      for (let i = 1; i < at; i++) await api.blockDone(id, i, { seconds: 0 });
      // record what the block sends
      window.__answers = [];
      const answer = api.answer;
      api.answer = (itemId, body) => {
        window.__answers.push(body);
        return answer(itemId, body);
      };
      return { at, title: s.blocks[at].title, name: s.blocks[at].node_name };
    });
    await page.click('.session-tools a:has-text("Leave")');
    await page.waitForSelector("text=Session in progress");
    await clickText("Continue session");
    await page.waitForSelector('.item-answer[data-item-id="5204"]');
    return oral;
  };

  // ---------------------------------------------------------------- A: spoken
  await step("spoken: prompt, clock, control", async () => {
    const oral = await toOralBlock(null);
    check("block title is generic, the concept comes separately", oral.title === "Explain aloud" && oral.name === "Independence", JSON.stringify(oral));
    check("named in the bar, concept not named before the answer", /Explain aloud/.test(await text(".session-where")) && !/Independence/.test(await text(".item-head")));
    check("prompt shown", /sceptical colleague/.test(await text(".item-prompt")));
    check("countdown from the suggested time, not started", (await text('[data-testid="countdown"]')) === "1:30" && /starts when you start speaking/.test(await text('[data-testid="clock-hint"]')));
    check("large start control", (await text('[data-testid="speech-toggle"]')) === "Start speaking" && (await page.locator('[data-testid="speech-toggle"]').boundingBox()).height >= 52);
    check("says once that the browser sends the audio to its speech service", (await count('[data-testid="speech-privacy"]')) === 1 && /sends the audio to its own speech service/.test(await text('[data-testid="speech-privacy"]')));
    check("no confidence-free shortcut: Check is disabled with nothing said", await page.locator('button:has-text("Check")').isDisabled());
    await shot("oral-1-ready");
  });

  await step("spoken: live transcript", async () => {
    await page.click('[data-testid="speech-toggle"]');
    await page.waitForSelector('.transcript-speech[data-speech="listening"]');
    await page.waitForFunction((sel) => /the wheel has$/.test(document.querySelector(sel).value), field, { timeout: 8000 });
    const cfg = await page.evaluate(() => ({ starts: window.__speechStarts, lang: navigator.language }));
    check("recognition is continuous, with interim results, in the browser's language", cfg.starts.length === 1 && cfg.starts[0].continuous === true && cfg.starts[0].interimResults === true && cfg.starts[0].lang === cfg.lang, JSON.stringify(cfg));
    check("interim words appear as they are heard", /^Independent means one outcome .* the wheel has$/.test(await page.inputValue(field)), await page.inputValue(field));
    check("the field cannot be typed into while listening", (await page.getAttribute(field, "readonly")) !== null && (await text('[data-testid="speech-toggle"]')) === "Stop");
    await page.waitForTimeout(700);
    check("the clock started with the speech", (await text('[data-testid="countdown"]')) !== "1:30", await text('[data-testid="countdown"]'));
    await shot("oral-2-listening");
    await page.waitForFunction((sel) => /gambler's fallacy\.$/.test(document.querySelector(sel).value), field, { timeout: 8000 });
    await page.click('[data-testid="speech-toggle"]');
    await page.waitForSelector('.transcript-speech[data-speech="idle"]');
    check("stopping keeps everything that was said", (await page.inputValue(field)) === "Independent means one outcome does not change the probability of the other. The wheel has no memory, so each spin has the same chances. Expecting black to be dew is the gambler's fallacy.", await page.inputValue(field));
    check("a deliberate stop is not reported as a problem", (await count('[data-testid="speech-problem"]')) === 0);
  });

  await step("spoken: fix a misheard word, submit, check the grade", async () => {
    check("the transcript can be edited once listening has stopped", (await page.getAttribute(field, "readonly")) === null);
    await page.fill(field, (await page.inputValue(field)).replace("dew", "due"));
    await page.locator(".conf-btn").nth(2).click();
    await shot("oral-3-transcript");
    await clickText("Check");
    await page.waitForSelector('[data-testid="free-grade"]');
    const sent = await page.evaluate(() => window.__answers);
    check("sent as a review, marked as spoken, with the corrected text", sent.length === 1 && sent[0].spoken === true && sent[0].context === "review" && /to be due is/.test(sent[0].text), JSON.stringify(sent));
    check("graded against the rubric", /Score 100%/.test(await text('[data-testid="answer-result"]')) && (await count(".rubric .is-met")) === 3, await text('[data-testid="answer-result"]'));
    check("feedback and model answer shown", /Feedback/.test(await text('[data-testid="free-grade"]')) && /Model answer/.test(await text('[data-testid="free-grade"]')));
    check("the concept is named with the result", /Independence/.test(await text('[data-testid="learner-note"]')), await text('[data-testid="learner-note"]'));
    check("the recording control is switched off after handing in", await page.locator('[data-testid="speech-toggle"]').isDisabled());
    await clickText("I disagree");
    await page.fill(".spot-check .percent-num", "30");
    await clickText("Save my score");
    await page.waitForSelector('[data-testid="spot-check-done"]');
    check("spot-check: own score replaces the grade", /30%.*replaces the grade/.test(await text('[data-testid="spot-check-done"]')), await text('[data-testid="spot-check-done"]'));
    check("spot-check: the learner model's state after the corrected grade", /With your score counted: (next review|due for review)/.test(await text('[data-testid="learner-after-check"]')), await text('[data-testid="spot-check-done"]'));
    await page.click('[data-testid="learner-after-check"] .hint');
    check("spot-check: the ? gives the mastery behind it", /mastery \d+%/.test(await text(".help-pop")), await text(".help-pop"));
    await page.keyboard.press("Escape");
    await shot("oral-4-graded");
    await clickText("Continue");
    await page.waitForSelector('[data-testid="close-block"]');
  });

  // ---------------------------------------------------------------- B: the microphone is refused
  await step("refused: says so, falls back to typing; overtime; ungraded answer must be scored", async () => {
    await toOralBlock("deny");
    await page.click('[data-testid="speech-toggle"]');
    await page.waitForSelector('[data-testid="speech-problem"]');
    check("says plainly that the microphone is blocked", /microphone is blocked for this site/.test(await text('[data-testid="speech-problem"]')), await text('[data-testid="speech-problem"]'));
    await page.waitForSelector(`${field}:not([readonly])`);
    check("the control goes away, typing stays", (await speech()) === "blocked" && (await count('[data-testid="speech-toggle"]')) === 0 && (await page.getAttribute(field, "readonly")) === null);
    // The clock is a guide: it runs over and counts the overtime, and nothing is cut off.
    await page.clock.install();
    await page.fill(field, "grader offline: independent means one outcome tells you nothing about the other, and the wheel has no memory.");
    await page.clock.fastForward(97_000);
    await page.waitForSelector('[data-testid="countdown"].is-over');
    check("overtime is shown, not cut off", /^\+0:\d\d$/.test(await text('[data-testid="countdown"]')) && /nothing is cut off/.test(await text('[data-testid="clock-hint"]')) && !(await page.locator(field).isDisabled()), await text('[data-testid="countdown"]'));
    await page.locator(".conf-btn").nth(1).click();
    await shot("oral-5-refused-overtime");
    await clickText("Check");
    await page.waitForSelector('[data-testid="free-grade"]');
    const sent = await page.evaluate(() => window.__answers);
    check("typed after a refusal is not marked as spoken", sent.length === 1 && sent[0].spoken === false, JSON.stringify(sent));
    check("grader unreachable: not graded, model answer and rubric shown", /Not graded/.test(await text('[data-testid="answer-result"]')) && (await count(".rubric .is-open")) === 3 && /Model answer/.test(await text('[data-testid="free-grade"]')));
    check("spot-check is required before moving on", await page.locator('.item-answer button:has-text("Continue")').isDisabled());
    await page.fill(".spot-check .percent-num", "70");
    await clickText("Save my score");
    await page.waitForSelector('[data-testid="spot-check-done"]');
    check("own score is the grade, and moves the learner model", /70% is the grade/.test(await text('[data-testid="spot-check-done"]')) && (await count('[data-testid="learner-after-check"]')) === 1, await text('[data-testid="spot-check-done"]'));
    await shot("oral-6-self-scored");
    await clickText("Continue");
    await page.waitForSelector('[data-testid="close-block"]');
  });

  // ---------------------------------------------------------------- C: no speech recognition at all
  await step("unsupported: says so, typed answer", async () => {
    await toOralBlock("none");
    check("the API really is missing", await page.evaluate(() => !window.SpeechRecognition && !window.webkitSpeechRecognition));
    check("says plainly that this browser cannot do it", /has no speech recognition/.test(await text('[data-testid="speech-unsupported"]')) && (await speech()) === "unsupported");
    check("no recording control, no claim about audio", (await count('[data-testid="speech-toggle"]')) === 0 && (await count('[data-testid="speech-privacy"]')) === 0);
    check("clock starts with typing instead", /starts when you start typing/.test(await text('[data-testid="clock-hint"]')));
    await page.fill(field, "Independent means one outcome does not change the probability of the other. The wheel has no memory. Expecting black to be due is the gambler's fallacy.");
    await page.locator(".conf-btn").nth(2).click();
    await shot("oral-7-unsupported");
    await clickText("Check");
    await page.waitForSelector('[data-testid="free-grade"]');
    const sent = await page.evaluate(() => window.__answers);
    check("typed answer is sent with spoken: false", sent.length === 1 && sent[0].spoken === false && sent[0].context === "review", JSON.stringify(sent));
    check("graded all the same", /Score 100%/.test(await text('[data-testid="answer-result"]')));
    await clickText("Grade looks right");
    await page.waitForSelector('[data-testid="spot-check-done"]');
    await clickText("Continue");
    await page.waitForSelector('[data-testid="close-block"]');
  });

  await t.finish("oral examiner");
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
