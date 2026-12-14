// The cards API's mock (src/api/mock_cards.ts) against the MOCK build (see run.cjs): this drives
// `window.__marginMock` directly, the way the Practice page does (practice-cards.cjs walks the page
// itself), and checks the server's rules hold in the mock too: practice shows no answer before an attempt, ratings are
// derived from the verdict and the tap, a reveal is recorded and then rated, rewards and stats
// answer in their shapes. Exits non-zero on a failed check or any browser console error.
const { chromium } = require("playwright");
const BASE = process.env.BASE || "http://127.0.0.1:4173";

(async () => {
  const browser = await chromium.launch();
  const page = await (await browser.newContext()).newPage();
  const errors = [];
  const fails = [];
  page.on("console", (m) => m.type() === "error" && errors.push("console: " + m.text()));
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  const check = (name, ok, detail = "") => {
    console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
    if (!ok) fails.push(name);
  };

  await page.goto(BASE + "/");
  await page.waitForFunction(() => window.__marginMock !== undefined);
  const r = await page.evaluate(async () => {
    const api = window.__marginMock;
    const out = {};
    out.decks = await api.decks();
    const listing = await api.cards({ limit: 100 });
    out.types = [...new Set(listing.cards.map((c) => c.type))].sort();
    out.total = listing.total;
    // A choice card: prompt, answer, rating, re-rating.
    const choiceId = listing.cards.find((c) => c.type === "choice").id;
    // Practice's next card in the choice card's section: its prompt, without its answer.
    const next = await api.practiceNext({ tags: ["Odds_and_Ends::Chapter_2_Conditional_Probability"] });
    out.prompt = next.next && next.next.kind === "card" ? next.next.card.prompt : null;
    out.leaked = ["two are greater than three", "makes a six impossible", "HH, HT, TH", "opening example"].some((x) => JSON.stringify(next).includes(x));
    const answered = await api.answerCard(choiceId, { response: { choice: 2 }, confidence: 3 });
    out.answered = { verdict: answered.verdict, rating: answered.rating, explanation: answered.answer.explanation, xp: answered.rewards.some((e) => e.kind === "xp") };
    out.rerated = (await api.rateCardReview(answered.review_id, { rating: 2 })).rating;
    // A self-rated card: reveal, then rate.
    const fill = listing.cards.find((c) => c.type === "fill_in" && c.state === "new");
    try {
      await api.answerCard(fill.id, { response: {}, confidence: 2 });
      out.selfRatedRefused = false;
    } catch (e) {
      out.selfRatedRefused = e.status === 409;
    }
    const revealed = await api.revealCard(fill.id, {});
    out.revealed = { rating: revealed.rating, pending: revealed.pending, hasAnswer: String(revealed.answer.answer).includes("cloze") };
    out.afterRate = (await api.rateCardReview(revealed.review_id, { rating: 3 })).schedule.state;
    // A calculation: a wrong answer is Missed whatever the tap; then a new version comes back.
    const calcId = listing.cards.find((c) => c.type === "calculation").id;
    const calc = await api.answerCard(calcId, { response: { text: "0.9" }, confidence: 3 });
    out.calc = { verdict: calc.verdict, rating: calc.rating };
    out.varied = (await api.card(calcId)).variant !== null;
    try {
      await api.answerCard(calcId, { response: { text: "1/(" }, confidence: 2 });
      out.unreadable = false;
    } catch (e) {
      out.unreadable = e.status === 422;
    }
    const rewards = await api.rewards(0);
    out.rewards = { level: rewards.level, achievements: rewards.achievements.length, events: rewards.events.length };
    const stats = await api.cardStats({ deck: [out.decks[0].id] });
    out.stats = { forecast: stats.forecast.length, reviews: stats.reviews.length, total: stats.counts.total };
    const made = await api.createCard({ type: "cloze", fields: { text: "{{c1::a}} and {{c2::b}}" }, deck: "Scratch::Sub" });
    out.made = made.cards.length;
    out.deckAfter = (await api.decks()).some((d) => d.name === "Scratch::Sub");
    return out;
  });

  check("decks listed with parents first", r.decks.length >= 6 && r.decks.every((d, i) => !d.parent_id || r.decks.slice(0, i).some((p) => p.id === d.parent_id)));
  check("every card type in the fixtures", r.types.length === 8, r.types.join(","));
  check("prompt holds no answer", !r.leaked && r.prompt !== null && !("answer" in r.prompt), JSON.stringify(r.prompt));
  check("right at 95% is Easy", r.answered.verdict === "correct" && r.answered.rating === 4 && r.answered.xp, JSON.stringify(r.answered));
  check("explanation after the attempt", r.answered.explanation.length > 0);
  check("rating changed", r.rerated === 2);
  check("self-rated cards are revealed, not answered", r.selfRatedRefused);
  check("reveal recorded as Missed, then rated", r.revealed.rating === 1 && r.revealed.pending && r.revealed.hasAnswer && r.afterRate !== "new");
  check("wrong is Missed whatever the tap", r.calc.verdict === "incorrect" && r.calc.rating === 1);
  check("a new version after a calculation", r.varied);
  check("unreadable answer refused", r.unreadable);
  check("rewards", r.rewards.achievements === 23 && r.rewards.events >= 3, JSON.stringify(r.rewards));
  check("stats", r.stats.forecast === 30 && r.stats.reviews === 30 && r.stats.total > 0, JSON.stringify(r.stats));
  check("a fill-in makes one card per blank in a new deck", r.made === 2 && r.deckAfter);

  console.log("ERRORS:", JSON.stringify(errors));
  await browser.close();
  process.exit(fails.length || errors.length ? 1 : 0);
})();
