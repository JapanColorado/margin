// Mock of migrating from Anki (docs/api.md, "Questions: reports, Make a deck, Anki"): uploads kept in
// memory and sent in small pieces (64 KiB, so a file of a few hundred KB takes several), with the
// server's rules for offsets (a piece can be sent again; a gap is a 409); reading a file gives a
// fixed summary of five decks (one nested, one whose cards are all here already, FSRS on); a file
// with "broken" in its name cannot be read; with "slow", its pieces take a quarter of a second
// each (so the e2e can watch, or leave, an upload part way); with "flaky", its second piece fails
// once with a 503 (so the page's retry is exercised). An import runs as a job that finishes after three
// polls, with a report holding every kind of line the page shows, and adds a few cards to the
// cards mock under the chosen decks (so the link to Questions finds them). One earlier import is
// listed from the start.
import { AnkiDeckSummary, AnkiImport, AnkiImportOptions, AnkiReport, AnkiSummary, Api, Job } from "./types";
import { cardStore } from "./mock_cards";
import { DAY, delay, fail } from "./mock";

const CHUNK_BYTES = 64 * 1024;
const MAX_BYTES = 4 * 1024 ** 3;
const POLLS = 3;
const FILE = /\.(colpkg|apkg|anki2|anki21)$/i;
const NO_IMAGES = "A collection file holds no images: to bring them, upload a .colpkg instead (in Anki: File > Export, Anki Collection Package).";
const WEIGHTS = [0.4072, 1.1829, 3.1262, 15.4722, 7.2102, 0.5316, 1.0651, 0.0234, 1.616, 0.1544, 1.0824, 1.9813, 0.0953, 0.2975, 2.2042, 0.2407, 2.9466, 0.5034, 0.6567, 0.0658, 0.1542];

const DECKS: AnkiDeckSummary[] = [
  { id: 1001, name: "Anatomy", cards: 42, suspended: 2, already: 42, note_types: ["Image Occlusion"] },
  { id: 1002, name: "Physics", cards: 3, suspended: 0, already: 0, note_types: ["Basic"] },
  { id: 1003, name: "Physics::Mechanics", cards: 64, suspended: 0, already: 12, note_types: ["Basic", "Physics formulas"] },
  { id: 1004, name: "Spanish", cards: 120, suspended: 4, already: 0, note_types: ["Basic", "Basic (and reversed card)"] },
  { id: 1005, name: "Spanish::Verbs", cards: 85, suspended: 0, already: 0, note_types: ["Cloze", "Words"] },
];

interface MockImport {
  id: number;
  filename: string;
  size: number;
  received: number;
  status: AnkiImport["status"];
  summary: AnkiSummary | null;
  options: AnkiImportOptions | null;
  report: AnkiReport | null;
  error: string | null;
  job: Job | null;
  created: number;
  updated: number;
  polls: number;
  flaked: boolean;
}

const imports: MockImport[] = [];
let nextImport = 1;
let nextJob = 9001;
const iso = (t: number) => new Date(t).toISOString();

function view(m: MockImport): AnkiImport {
  return {
    id: m.id,
    filename: m.filename,
    size: m.size,
    received: m.received,
    status: m.status,
    summary: m.summary,
    options: m.options,
    report: m.report,
    error: m.error,
    job: m.job,
    created_at: iso(m.created),
    updated_at: iso(m.updated),
  };
}

const importOr404 = (id: number) => imports.find((m) => m.id === id) ?? fail(404, "There is no such import.");

function formatOf(filename: string): AnkiSummary["format"] {
  return /\.colpkg$/i.test(filename) ? "colpkg" : /\.apkg$/i.test(filename) ? "apkg" : "collection";
}

function summaryOf(filename: string): AnkiSummary {
  const format = formatOf(filename);
  return { format, schema: 18, notes: 260, cards: DECKS.reduce((n, d) => n + d.cards, 0), reviews: 5120, media: format === "collection" ? 0 : 37, fsrs: true, decks: structuredClone(DECKS) };
}

function job(total: number): Job {
  const t = iso(Date.now());
  return {
    id: nextJob++,
    kind: "cards_import",
    book_id: 0,
    chapter_ids: [],
    status: "running",
    progress: { stage: "bringing cards over from Anki", done: 0, total, detail: `0 of ${total} notes` },
    cost_usd: 0,
    error: null,
    resume_at: null,
    created_at: t,
    updated_at: t,
    log_tail: [],
  };
}

/** What bringing the chosen decks over reports (and the cards it adds to the cards mock). */
function finishImport(m: MockImport): void {
  const opts = m.options!;
  const chosen = DECKS.filter((d) => opts.decks.includes(d.id));
  const cards = chosen.reduce((n, d) => n + d.cards - d.already, 0);
  const here = chosen.reduce((n, d) => n + d.already, 0);
  const fromStudyReader = Math.min(here, chosen.some((d) => d.id === 1003) ? 12 : 0);
  const collection = m.summary?.format === "collection";
  const parent = opts.parent.trim();
  m.report = {
    notes: Math.round(cards * 0.82),
    cards,
    reviews: opts.history ? cards * 14 : 0,
    decks: chosen.length + (parent ? 1 : 0),
    media_copied: collection ? 0 : 23,
    media_present: collection ? 0 : 2,
    missing_media: collection ? ["heart-diagram.png", "ventricle 2.jpg", "verb-table.png", "lever.svg"] : ["verb-table.png", "ventricle 2.jpg"],
    missing_media_count: collection ? 25 : 2,
    note_types: chosen.some((d) => d.id === 1005) ? { Words: 2 } : {},
    converted: chosen.some((d) => d.id === 1005) ? 1 : 0,
    fallback_types: chosen.some((d) => d.id === 1003) ? { "Physics formulas": 9 } : {},
    already: here - fromStudyReader,
    from_study_reader: fromStudyReader,
    kept_anki_due: opts.history ? Math.min(31, cards) : 0,
    schedule_only: opts.history ? Math.min(2, cards) : 0,
    skipped: 3,
    errors: [
      "Anki note 1650000000123 (Basic): the front is empty.",
      "Anki note 1650000000456 (Cloze): a fill-in-the-blank needs a blank: {{c1::text}}.",
      "Anki card 1650000000789 (note 1650000000788, Basic (and reversed card)): card 3 has no counterpart here; skipped.",
    ],
    error_count: 3,
    sounds: 5,
    parameters: opts.fsrs ? WEIGHTS : null,
    retention: opts.fsrs ? 0.9 : null,
    hints: collection ? [NO_IMAGES] : [],
  };
  for (const d of chosen) {
    if (d.cards === d.already) continue;
    const leaf = d.name.split("::").pop() ?? d.name;
    const deck = parent ? `${parent}::${d.name}` : d.name;
    cardStore.add("self_check", { front: `${leaf}: a card from Anki`, back: "Its answer, as Anki had it." }, deck, { ageDays: 300, tags: ["from_anki"] });
    cardStore.add("fill_in", { text: `${leaf} has {{c1::a blank}} from Anki.`, extra: "" }, deck, { ageDays: 250, tags: ["from_anki"] });
  }
  m.status = "done";
  const total = m.job!.progress.total;
  m.job = { ...m.job!, status: "done", progress: { stage: "done", done: total, total, detail: null }, updated_at: iso(Date.now()) };
}

// An earlier import, finished twelve days ago.
{
  const created = Date.now() - 12 * DAY;
  imports.push({
    id: nextImport++,
    filename: "Japanese.apkg",
    size: 18_400_000,
    received: 18_400_000,
    status: "done",
    created,
    updated: created + 60_000,
    polls: 0,
    flaked: false,
    summary: { format: "apkg", schema: 18, notes: 410, cards: 820, reviews: 9300, media: 12, fsrs: false, decks: [{ id: 2001, name: "Japanese", cards: 820, suspended: 10, already: 0, note_types: ["Basic (and reversed card)"] }] },
    options: { decks: [2001], history: true, fsrs: false, parent: "" },
    report: {
      notes: 410,
      cards: 820,
      reviews: 9300,
      decks: 1,
      media_copied: 12,
      media_present: 0,
      missing_media: [],
      missing_media_count: 0,
      note_types: {},
      converted: 0,
      fallback_types: {},
      already: 0,
      from_study_reader: 0,
      kept_anki_due: 104,
      schedule_only: 0,
      skipped: 0,
      errors: [],
      error_count: 0,
      sounds: 0,
      parameters: null,
      retention: null,
      hints: [],
    },
    error: null,
    job: null,
  });
}

export const mockAnki: Pick<Api, "ankiImports" | "createAnkiImport" | "sendAnkiChunk" | "finishAnkiImport" | "startAnkiImport" | "ankiImport" | "deleteAnkiImport"> = {
  ankiImports: () => delay([...imports].sort((a, b) => b.id - a.id).slice(0, 20).map(view)),
  createAnkiImport: ({ filename, size }) => {
    if (!FILE.test(filename)) fail(422, "That isn't an Anki file: choose a .colpkg, an .apkg or a collection.anki2.");
    if (size <= 0) fail(422, "The file is empty.");
    if (size > MAX_BYTES) fail(413, "That file is larger than 4 GB.");
    const t = Date.now();
    const m: MockImport = { id: nextImport++, filename, size, received: 0, status: "uploading", summary: null, options: null, report: null, error: null, job: null, created: t, updated: t, polls: 0, flaked: false };
    imports.push(m);
    return delay({ ...view(m), chunk_bytes: CHUNK_BYTES, max_bytes: MAX_BYTES });
  },
  sendAnkiChunk: (id, offset, chunk) => {
    const m = importOr404(id);
    if (m.status !== "uploading") fail(409, "This upload is complete.");
    if (offset > m.received) fail(409, `A piece is missing: send from byte ${m.received}.`);
    if (chunk.size > CHUNK_BYTES) fail(413, "Send the file in pieces of at most 64 KB.");
    if (offset + chunk.size > m.size) fail(413, "That piece goes past the end of the file.");
    if (/flaky/i.test(m.filename) && !m.flaked && offset > 0) {
      m.flaked = true;
      return delay(null, 60).then(() => fail(503, "The server didn't answer."));
    }
    m.received = offset + chunk.size;
    m.updated = Date.now();
    return delay({ received: m.received }, /slow/i.test(m.filename) ? 250 : 40);
  },
  finishAnkiImport: (id) => {
    const m = importOr404(id);
    if (m.status !== "uploading" && m.status !== "ready") fail(409, "This file has been read already.");
    if (m.received < m.size) fail(409, `The upload isn't complete: ${m.received} of ${m.size} bytes are here.`);
    if (/broken/i.test(m.filename)) {
      Object.assign(m, { status: "error", error: "This isn't an Anki collection: the file is not a zip archive or an SQLite database.", updated: Date.now() });
      fail(422, m.error!);
    }
    Object.assign(m, { status: "ready", summary: summaryOf(m.filename), updated: Date.now() });
    return delay(view(m), 400);
  },
  startAnkiImport: (id, body) => {
    const m = importOr404(id);
    if (m.status !== "ready") fail(409, "This file isn't ready to import.");
    const decks = body.decks.filter((d) => m.summary?.decks.some((x) => x.id === d));
    if (!decks.length) fail(422, "Pick at least one deck to bring over.");
    const total = Math.max(1, Math.round(DECKS.filter((d) => decks.includes(d.id)).reduce((n, d) => n + d.cards - d.already, 0) * 0.82));
    Object.assign(m, { status: "importing", options: { decks, history: body.history, fsrs: body.fsrs, parent: body.parent }, job: job(total), polls: 0, updated: Date.now() });
    return delay(view(m));
  },
  ankiImport: (id) => {
    const m = importOr404(id);
    if (m.status === "importing" && m.job) {
      m.polls += 1;
      const total = m.job.progress.total;
      const done = Math.min(total, Math.round((total * m.polls) / POLLS));
      m.job = { ...m.job, progress: { ...m.job.progress, done, detail: `${done} of ${total} notes` }, updated_at: iso(Date.now()) };
      if (m.polls >= POLLS) finishImport(m);
    }
    return delay(view(m));
  },
  deleteAnkiImport: (id) => {
    const m = importOr404(id);
    if (m.status === "importing") fail(409, "The import is still running.");
    imports.splice(imports.indexOf(m), 1);
    return delay({ deleted: true });
  },
};
