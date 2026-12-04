// Mock of Make a deck / Improve with Claude (docs/api.md, "Questions"): a draft is written by a
// job of kind cards_draft that finishes by itself after a few seconds. A new deck always comes back
// with the same scripted cards, one of them a calculation the Verifier's blind solver disagrees
// with (flagged, left unticked); a description holding "nothing usable" fails, as a model error
// would, and can be retried. Improving rewrites the first card it is given as a calculation,
// splits the second, and keeps the rest. Follow-ups understand "drop #n", "rename" and "add".
// Saving adds the ticked cards to the mock's cards (mock_cards.ts) and applies the rewrites.
import { cardsOf } from "../questions/cardData";
import { cardStore } from "./mock_cards";
import { books, delay, fail, MockJob, publicJob, startJob, tickJobs } from "./mock";
import { READER_CHAPTER } from "./mock_reader";
import { Api, CardFields, CardType, DeckDraft, DraftCard, DraftCounts, DraftItem, DraftItemStatus, VerifierCheck } from "./types";

interface Spec {
  type: CardType;
  fields: CardFields;
  tags: string[];
}
type Check = { ok: boolean; checks: VerifierCheck[] } | null;
interface MockItem {
  id: number;
  number: number;
  card_id: number | null;
  status: DraftItemStatus | "removed";
  reason: string;
  checked: boolean;
  edited: boolean;
  parts: Spec[];
  checks: Check[];
}
interface MockDraft {
  id: number;
  mode: "new" | "improve";
  title: string;
  deck: string;
  status: "pending" | "ready" | "error";
  note: string;
  error: string;
  request: DeckDraft["request"] & { card_ids?: number[]; book_id?: number | null };
  asks: { feedback: string; done: boolean; error: string | null }[];
  items: MockItem[];
  job: MockJob | null;
  created: number;
  updated: number;
}

const VERIFIED: CardType[] = ["calculation", "choice"];
const STAGES = ["writing cards", "checking calculation and choice cards"];
const drafts: MockDraft[] = [];
let nextDraft = 1;
let nextItem = 1;

const iso = (t: number) => new Date(t).toISOString();
const passed = (answer: string): Check => ({
  ok: true,
  checks: [
    { name: "exact answer", ok: true, detail: `The code Claude wrote gives ${answer}.` },
    { name: "blind solver", ok: true, detail: `A second model, given only the question, also got ${answer}.` },
  ],
});
const picked = (letter: string): Check => ({ ok: true, checks: [{ name: "blind solver", ok: true, detail: `A second model, given only the question and choices, picked ${letter}, the right choice.` }] });

/** The scripted deck every request gets. */
function newDeckSpecs(): { reason: string; spec: Spec; check: Check }[] {
  return [
    { reason: "The definition everything else uses.", spec: { type: "self_check", fields: { front: "What does $P(A \\mid B)$ mean?", back: "The probability of $A$ once we know $B$ happened.", extra: "" }, tags: ["definitions"] }, check: null },
    {
      reason: "A worked number, so the formula is used and not just recited.",
      spec: { type: "calculation", fields: { question: "A fair die is rolled. Given that the result is even, what is the probability it is a 6?", answer: "1/3", explanation: "Three even results, one of them a 6: $1/3$.", varies: true }, tags: ["conditional"] },
      check: passed("1/3 (0.3333)"),
    },
    {
      reason: "Two cards drawn without replacement: the step most often got wrong.",
      spec: { type: "calculation", fields: { question: "Two cards are drawn from a standard deck without replacement. What is the probability that both are aces?", answer: "1/13", explanation: "$\\frac{4}{52}\\cdot\\frac{3}{51}$", varies: true }, tags: ["conditional"] },
      check: {
        ok: false,
        checks: [
          { name: "exact answer", ok: true, detail: "The code Claude wrote gives 1/221 (0.004525)." },
          { name: "stated answer", ok: false, detail: "The card says 1/13 (0.07692), which does not match the code's 1/221." },
          { name: "blind solver", ok: false, detail: "A second model, given only the question, got 1/221 (0.004525), not the card's 1/13." },
        ],
      },
    },
    {
      reason: "The confusion between the two directions of conditioning.",
      spec: { type: "choice", fields: { question: "A test is 99% accurate and the disease is rare. Which is larger?", choices: ["P(positive | disease)", "P(disease | positive)", "They are equal"], answer: 0, explanation: "With a rare disease most positives are false, so $P(\\text{disease} \\mid \\text{positive})$ is small.", varies: true }, tags: ["base-rates"] },
      check: picked("A"),
    },
    { reason: "The two parts of the definition, one blank each.", spec: { type: "fill_in", fields: { text: "$P(A \\mid B)$ is {{c1::$P(A \\cap B)$}} divided by {{c2::$P(B)$::a probability}}.", extra: "" }, tags: ["definitions"] }, check: null },
    { reason: "A claim learners often believe.", spec: { type: "truefalse", fields: { question: "If $P(A \\mid B) = P(A)$, then $A$ and $B$ are independent.", answer: true, explanation: "That is one way to state independence." }, tags: [] }, check: null },
  ];
}

function counts(d: MockDraft): DraftCounts {
  const out: DraftCounts = { pending: 0, proposed: 0, kept: 0, error: 0, removed: 0, ticked: 0, rewrites: 0, new_cards: 0, flagged: 0 };
  for (const it of d.items) {
    out[it.status] += 1;
    if (it.status !== "proposed") continue;
    if (it.checks.some((c) => c && !c.ok)) out.flagged += 1;
    if (!it.checked) continue;
    out.ticked += 1;
    if (it.card_id !== null) out.rewrites += 1;
    else out.new_cards += it.parts.reduce((n, p) => n + cardsOf(p.type, p.fields).length, 0);
  }
  return out;
}

function itemView(it: MockItem): DraftItem {
  const c = it.card_id !== null ? cardStore.cards.find((x) => x.id === it.card_id) : undefined;
  const parts: DraftCard[] = it.parts.map((p, n) => ({ type: p.type, fields: structuredClone(p.fields), tags: [...p.tags], cards: cardsOf(p.type, p.fields), check: it.checks[n] ?? null, verified: VERIFIED.includes(p.type) }));
  return {
    id: it.id,
    number: it.number,
    card_id: it.card_id,
    status: it.status as DraftItemStatus,
    reason: it.reason,
    checked: it.checked,
    edited: it.edited,
    flagged: it.checks.some((x) => x && !x.ok),
    parts,
    now: c ? { type: c.type, fields: structuredClone(c.fields), tags: [...c.tags], card: cardStore.dataOf(c), deck: cardStore.deckName(c.deck_id) } : null,
  };
}

function view(d: MockDraft, items = true): DeckDraft {
  tickJobs();
  const out: DeckDraft = {
    id: d.id,
    mode: d.mode,
    title: d.title,
    deck: d.deck,
    status: d.status,
    note: d.note,
    error: d.error,
    request: { description: d.request.description, source_title: d.request.source_title, instructions: d.request.instructions, count: d.request.count, parent: d.request.parent },
    asks: d.asks.map((a) => ({ ...a })),
    can_retry: d.status === "error",
    counts: counts(d),
    job: d.job ? publicJob(d.job) : null,
    created_at: iso(d.created),
    updated_at: iso(d.updated),
  };
  if (items) out.items = d.items.filter((i) => i.status !== "removed").map(itemView);
  return out;
}

const draftOr404 = (id: number) => drafts.find((d) => d.id === id) ?? fail(404, "draft not found");
const editable = (id: number) => {
  const d = draftOr404(id);
  if (d.status === "pending") fail(422, "Claude is still writing this draft; wait for it to finish.");
  return d;
};
const touch = (d: MockDraft) => (d.updated = Date.now());

function item(number: number, reason: string, spec: Spec | Spec[], check: Check | Check[] = null, card_id: number | null = null, status: DraftItemStatus = "proposed"): MockItem {
  const parts = Array.isArray(spec) ? spec : [spec];
  const checks = Array.isArray(check) ? check : [check];
  return { id: nextItem++, number, card_id, status, reason, checked: status === "proposed" && !checks.some((c) => c && !c.ok), edited: false, parts, checks };
}

/** Write (or write again) a draft's cards: a job, then the scripted result. */
function write(d: MockDraft, then: () => void) {
  d.status = "pending";
  d.error = "";
  const fails = (d.request.description ?? "").includes("nothing usable");
  d.job = startJob("cards_draft", 0, {
    durationMs: 2600,
    stages: STAGES,
    onDone: () => {
      touch(d);
      if (fails && d.job) {
        d.job.status = "error";
        d.job.error = "Claude's reply could not be read as cards.";
        d.status = "error";
        d.error = "Claude's reply could not be read as cards.";
        return;
      }
      then();
      d.status = "ready";
    },
  });
}

function writeNew(d: MockDraft) {
  write(d, () => {
    d.items = newDeckSpecs().map((s, i) => item(i + 1, s.reason, s.spec, s.check));
    d.note = "I kept to the definitions and the two classic traps. One calculation did not pass the check: see #3.";
  });
}

const firstText = (f: CardFields) => {
  const x = f as unknown as Record<string, unknown>;
  return String(x.front ?? x.question ?? x.text ?? x.header ?? "");
};

function writeImprove(d: MockDraft) {
  write(d, () => {
    const ids = d.request.card_ids ?? [];
    d.items = ids.map((id, i) => {
      const c = cardStore.cardOr404(id);
      const q = firstText(c.fields).slice(0, 80);
      if (i === 0) return item(1, "This asks for a number, so it is better worked out than recalled.", { type: "calculation", fields: { question: q || "How many?", answer: "0.25", explanation: "Worked out from the definition.", varies: true }, tags: [...c.tags] }, passed("0.25"), id);
      if (i === 1)
        return item(
          2,
          "It asked two things at once: one card each.",
          [
            { type: "self_check", fields: { front: `${q || "The question"} (the first part)`, back: "The first half of the old answer.", extra: "" }, tags: [...c.tags] },
            { type: "self_check", fields: { front: `${q || "The question"} (the second part)`, back: "The second half of the old answer.", extra: "" }, tags: [...c.tags] },
          ],
          [null, null],
          id,
        );
      return item(i + 1, "Clear as it is.", [], [], id, "kept");
    });
    d.note = ids.length > 2 ? `I changed two of the ${ids.length} cards and left the rest as they are.` : "Both cards were worth changing.";
  });
}

export const mockDrafts: Pick<Api, "deckDrafts" | "draftSources" | "createDraft" | "deckDraft" | "changeDraft" | "changeDraftItem" | "askDraft" | "retryDraft" | "saveDraft" | "discardDraft"> = {
  deckDrafts: () => delay(drafts.map((d) => view(d, false)).reverse()),
  draftSources: () =>
    delay(
      books.map((b) => ({
        id: b.id,
        title: b.title,
        chapters: b.chapters.map((c) => ({
          id: c.id,
          number: c.number,
          title: c.title,
          sections:
            c.id === READER_CHAPTER
              ? [
                  { id: 601, title: "6.1 Conditional probability" },
                  { id: 602, title: "6.2 Order matters" },
                  { id: 603, title: "6.3 Base rates" },
                ]
              : [],
        })),
      })),
    ),
  createDraft: (body) => {
    const t = Date.now();
    if (body.mode === "improve") {
      const ids = body.card_ids ?? [];
      if (!ids.length) fail(422, "Choose the cards to improve.");
      if (ids.length > 400) fail(422, `That is ${ids.length} cards; improve at most 400 at a time.`);
      ids.forEach((id) => cardStore.cardOr404(id));
      const d: MockDraft = {
        id: nextDraft++,
        mode: "improve",
        title: `Improving ${ids.length} card${ids.length === 1 ? "" : "s"}`,
        deck: "",
        status: "pending",
        note: "",
        error: "",
        request: { description: null, source_title: null, instructions: body.instructions || null, count: ids.length, parent: null, card_ids: ids },
        asks: [],
        items: [],
        job: null,
        created: t,
        updated: t,
      };
      drafts.push(d);
      writeImprove(d);
      return delay(view(d));
    }
    const description = (body.description ?? "").trim();
    const material = (body.material ?? "").trim();
    const chapter = body.chapter_id ?? (body.unit_id ? Math.floor(body.unit_id / 100) : null);
    const book = chapter !== null ? books.find((b) => b.chapters.some((c) => c.id === chapter)) : undefined;
    const ch = book?.chapters.find((c) => c.id === chapter);
    if (!description && !material && !ch) fail(422, "Say what the deck should cover, or give it material to draw on.");
    const source = ch && book ? `${book.title}: ${body.unit_id ? `section ${body.unit_id % 100} of ` : ""}${ch.title}` : material ? "Pasted text" : null;
    const parent = (body.parent ?? "").trim();
    const d: MockDraft = {
      id: nextDraft++,
      mode: "new",
      title: description ? description.split(/[.;\n]/)[0].slice(0, 60) : ch ? ch.title : "Pasted text",
      deck: `${parent ? `${parent}::` : ""}${ch ? ch.title : "Conditional probability"}`,
      status: "pending",
      note: "",
      error: "",
      request: { description: description || null, source_title: source, instructions: null, count: null, parent: parent || null, book_id: book?.id ?? null },
      asks: [],
      items: [],
      job: null,
      created: t,
      updated: t,
    };
    drafts.push(d);
    writeNew(d);
    return delay(view(d));
  },
  deckDraft: (id) => delay(view(draftOr404(id))),
  changeDraft: (id, body) => {
    const d = editable(id);
    if (body.deck !== undefined) {
      const name = body.deck
        .split("::")
        .map((p) => p.trim())
        .filter(Boolean)
        .join("::");
      if (!name) fail(422, "A deck needs a name.");
      d.deck = name;
    }
    if (body.checked !== undefined) d.items.filter((i) => i.status === "proposed").forEach((i) => (i.checked = body.checked!));
    touch(d);
    return delay(view(d));
  },
  changeDraftItem: (id, itemId, body) => {
    const d = editable(id);
    const it = d.items.find((i) => i.id === itemId && i.status !== "removed") ?? fail(404, "item not found");
    if (body.drop) {
      if (it.card_id === null) it.status = "removed";
      else Object.assign(it, { status: "kept", parts: [], checks: [], edited: false, checked: false, reason: "you kept it as it is" });
    } else {
      if (body.parts) {
        if (!body.parts.length || body.parts.length > 4) fail(422, "An item holds one card, or up to 4 when a card is split.");
        it.parts = body.parts.map((p) => ({ type: p.type, fields: structuredClone(p.fields), tags: [...p.tags] }));
        Object.assign(it, { status: "proposed", edited: true });
        if (body.checked === undefined) it.checked = true;
      }
      if (body.checked !== undefined) {
        if (it.status !== "proposed") fail(422, "Only a proposed card can be ticked.");
        it.checked = body.checked;
      }
    }
    touch(d);
    return delay(view(d));
  },
  askDraft: (id, feedback) => {
    const d = editable(id);
    const text = feedback.trim() || fail(422, "Say what to change.");
    const ask = { feedback: text, done: false, error: null as string | null };
    d.asks.push(ask);
    write(d, () => {
      ask.done = true;
      for (const m of text.matchAll(/drop #(\d+)/gi)) {
        const it = d.items.find((i) => i.number === Number(m[1]) && i.status !== "removed");
        if (it) it.status = it.card_id === null ? "removed" : "kept";
      }
      if (/rename|call it/i.test(text)) d.deck = "Conditional probability, the traps";
      if (/\badd\b|more/i.test(text)) {
        const n = Math.max(0, ...d.items.map((i) => i.number)) + 1;
        d.items.push(item(n, "Added at your request.", { type: "self_check", fields: { front: "What is a base rate?", back: "How common something is before any evidence about the case at hand.", extra: "" }, tags: ["base-rates"] }));
      }
      d.note = "Done.";
    });
    return delay(view(d));
  },
  retryDraft: (id) => {
    const d = draftOr404(id);
    if (d.status !== "error") fail(409, "Nothing failed.");
    d.request.description = (d.request.description ?? "").replace("nothing usable", "").trim() || "Conditional probability";
    if (d.mode === "new") writeNew(d);
    else writeImprove(d);
    return delay(view(d));
  },
  saveDraft: (id) => {
    const d = editable(id);
    const chosen = d.items.filter((i) => i.status === "proposed" && i.checked);
    const added: number[] = [];
    const rewritten: number[] = [];
    let deckId: number | null = null;
    const t = Date.now();
    for (const it of chosen) {
      if (it.card_id !== null) {
        const c = cardStore.cardOr404(it.card_id);
        const [first, ...rest] = it.parts;
        const extra = rest.flatMap((p) => cardStore.add(p.type, p.fields, cardStore.deckName(c.deck_id), { tags: [...c.tags], book_id: c.book_id, page: c.page, ageDays: 0 }));
        c.rewrite = { type: c.type, fields: structuredClone(c.fields), tags: [...c.tags], at: t, added: extra.map((x) => x.id) };
        Object.assign(c, { type: first.type, fields: structuredClone(first.fields), tags: [...new Set([...c.tags, ...first.tags])], variant: null, updated: t });
        rewritten.push(c.id);
        added.push(...extra.map((x) => x.id));
        continue;
      }
      for (const p of it.parts) {
        const made = cardStore.add(p.type, p.fields, d.deck || "Made with Claude", { tags: p.tags, book_id: d.request.book_id ?? null, ageDays: 0 });
        deckId = made[0]?.deck_id ?? deckId;
        added.push(...made.map((x) => x.id));
      }
    }
    drafts.splice(drafts.indexOf(d), 1);
    return delay({ added: added.length, rewritten: rewritten.length, deck_id: deckId, deck: deckId !== null ? cardStore.deckName(deckId) : null, card_ids: [...rewritten, ...added] });
  },
  discardDraft: (id) => {
    const d = draftOr404(id);
    if (d.job && (d.job.status === "queued" || d.job.status === "running")) {
      d.job.status = "cancelled";
      d.job.onDone = undefined;
    }
    drafts.splice(drafts.indexOf(d), 1);
    return delay({ deleted: true });
  },
};
