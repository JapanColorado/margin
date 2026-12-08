// Mock of web books and read-aloud (VITE_MOCK=1; docs/api.md "Web books" and "Read aloud"):
//
//  - Open web page…: a LessWrong post's address makes a web book of the post (sections at its
//    headings, a figure, a table, formulas, its best comments as a last section); any other https
//    address a short article; a local or private address is refused as the server's guard refuses
//    it; the same address again is the book made from it before.
//  - Fetch a fresh copy: the post's second version (a paragraph gone, a section added), with a
//    report in which one passage could not be found again.
//  - A unit's narration: its blocks cut into sentences by rule, each word with its place; a table
//    said whole (as the narrator would), a passage held back by a question as `held`.
//  - Audio: the Read-only book (3) is rendered, as a silent WAV made here as long as its timings;
//    other books are read by the device's voice until Render on Colab has run for them.
//  - Render on Colab: narrating, queued, starting, installing, then a section a second, done; Stop
//    rendering. Colab's own state (the command, the sign-in, free disk, a failure to come) is set
//    by the smoke tests through window.__marginMockAudio.
import type { Api, AudioTimes, Book, ChapterSummary, ColabView, NarrationSentence, ReaderTextBlock, RefetchReport, RenderState, RenderStatus, UnitAudio, UnitNarration } from "./types";
import { books, delay, fail, graphs, iso, READ_ONLY_BOOK } from "./mock";
import { mockConfig } from "./mock_learn";
import { mockReader, otherText, textChanged, type BlockIn } from "./mock_reader";

// ---------- web books ----------

const POST_URL = "https://www.lesswrong.com/posts/zorb1/on-zorblatts-and-their-teapots";

/** The post as the site has it now: version 1, then (after a fresh copy) version 2. */
let postVersion = 1;

function postText(): { title: string; blocks: BlockIn[] }[] {
  const keep = postVersion === 1;
  return [
    {
      title: "On Zorblatts and Their Teapots",
      blocks: [
        { type: "heading", level: 1, md: "On Zorblatts and Their Teapots" },
        { type: "para", md: "*A. Writer · 3 March 2026*" },
        { type: "para", md: "Zorblatts are small creatures that live in teapots and sing at dawn. A healthy zorblatt hums when the kettle boils, and it prefers cold tea to warm." },
        ...(keep ? [{ type: "para" as const, md: "Every zorblatt keeps a tiny diary written in invisible ink. Nobody has ever read one." }] : []),
        { type: "para", md: "The area of a teapot's lid grows as $r^2$, so a zorblatt twice as wide needs a lid four times the size. Most owners find this out the hard way." },
        { type: "figure", md: "A zorblatt asleep in a blue teapot", image: true },
        { type: "para", md: "What follows is how to look after one, from rinsing to feeding." },
      ],
    },
    {
      title: "Rinsing",
      blocks: [
        { type: "heading", level: 2, md: "Rinsing" },
        { type: "para", md: "A zorblatt is rinsed in cold tea for 41 seconds every morning, before it sings. Warm tea makes it sulk for the rest of the day." },
        { type: "table", md: "| Day | Tea | Seconds |\n|---|---|---|\n| Monday | Cold | 41 |\n| Tuesday | Cold | 41 |\n| Sunday | None | 0 |" },
        { type: "para", md: "On Sundays it is left alone. It seems to like that best of all." },
      ],
    },
    ...(keep
      ? []
      : [
          {
            title: "Feeding",
            blocks: [
              { type: "heading" as const, level: 2, md: "Feeding" },
              { type: "para" as const, md: "Zorblatts eat crumbs of shortbread, never more than three a day. A fourth crumb and they stop singing for a week." },
            ],
          },
        ]),
    {
      title: "Comments",
      blocks: [
        { type: "para", md: "**teapot_owner** · 52 karma · 4 March 2026\n\nMine hums in a minor key when the tea is too warm. I had not noticed the pattern until reading this." },
        { type: "para", md: "**kettle** (replying to teapot_owner) · 31 karma · 4 March 2026\n\nSame here. A cold rinse fixed it within a week." },
        { type: "para", md: "**dawn_chorus** · 18 karma · 5 March 2026\n\nDoes anyone know whether they sing in winter? Mine has been quiet since November." },
      ],
    },
  ];
}

function articleText(title: string): () => { title: string; blocks: BlockIn[] }[] {
  return () => [
    {
      title,
      blocks: [
        { type: "heading", level: 1, md: title },
        { type: "para", md: "This page was kept from the web. Its text is the article alone: the site's menus, adverts and footers are left out." },
        { type: "para", md: "A second paragraph says a little more, so that there is something to read and to read aloud." },
      ],
    },
  ];
}

function chapter(id: number, title: string): ChapterSummary {
  return {
    id, number: null, title, page_start: 1, page_end: 1, condition: null,
    stage0: { status: "none", n_concepts: 0, n_items: 0, n_rejected: 0 },
    graph: { status: "none", n_nodes: 0 },
    study: { total_seconds: 0, completed_at: null },
  }; // prettier-ignore
}

function normalize(raw: string): string {
  let u = raw.trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(u)) u = `https://${u}`;
  if (!/^https?:\/\//i.test(u)) fail(400, "Only http and https addresses can be opened.");
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return fail(400, `Not a web address: ${raw}`);
  }
  if (url.username || url.password) fail(400, "Addresses with a user name or password in them are not opened.");
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$|0\.)/.test(host))
    fail(400, `${host} leads to a private address, which Margin does not fetch from.`);
  if (/\.(pdf|epub)$/i.test(url.pathname)) fail(400, "That address is a PDF or EPUB file: download it and add it as a book.");
  const forum = /(^|\.)(lesswrong\.com|alignmentforum\.org|greaterwrong\.com|forum\.effectivealtruism\.org)$/.test(host);
  return forum ? `https://www.lesswrong.com${url.pathname}` : `${url.protocol}//${host}${url.pathname}${url.search}`;
}

const isPost = (url: string) => url.startsWith("https://www.lesswrong.com/posts/");

function makeWebBook(url: string): Book {
  const id = Math.max(...books.map((b) => b.id)) + 1;
  const post = isPost(url);
  const title = post ? "On Zorblatts and Their Teapots" : "Zorblatt Care";
  const chapterId = id * 1000 + 1; // its units are chapter * 100 + their place (mock_reader.ts)
  otherText.set(id, post ? postText : articleText(title));
  const book: Book = {
    id, title, author: post ? "A. Writer" : null, format: "web", mode: "read", source_url: post ? POST_URL : url,
    resume: { chapter_id: chapterId, unit_id: null }, last_read_at: null, n_pages: post ? 2 : 1, created_at: iso(), chapters: [chapter(chapterId, title)],
    graph: { status: "none", n_nodes: 0, n_edges: 0 },
    diagnostic_bank: { status: "none", n_items: 0, n_nodes_covered: 0, n_nodes_total: 0, taken: false, topup_chapter_ids: [], check_chapter_ids: [] },
    n_concepts_studied: 0,
  }; // prettier-ignore
  books.push(book);
  graphs[id] = { nodes: [], edges: [], citations: {}, reviews: {}, sample: [] };
  return book;
}

// ---------- narration ----------

const STRIP = /[*_`$\\{}^]/g;
const tokensOf = (md: string) => Array.from(md.matchAll(/\S+/g), (m) => ({ s: m.index ?? 0, e: (m.index ?? 0) + m[0].length, said: m[0].replace(STRIP, "") }));

function blockSentences(b: ReaderTextBlock): NarrationSentence[] {
  if (b.type === "figure" || b.role === "cut" || b.role === "aside" || b.role === "described") return [];
  if (b.type === "table") {
    const rows = b.md.split("\n").filter((r) => r.startsWith("|") && !/^\|[-| ]+\|$/.test(r));
    const cells = rows.map((r) => r.split("|").slice(1, -1).map((c) => c.trim()));
    const text = `A table of ${cells.length - 1} rows. ${cells.slice(1).map((c) => c.join(", ")).join(". ")}.`;
    return [{ block: b.i, start: 0, end: b.md.length, text, pause: 0.35, words: [], held: false }];
  }
  const out: NarrationSentence[] = [];
  // A sentence ends at . ! ? (or a line break) followed by a capital or the block's end, so "1.1" and "e.g." do not end one.
  const spans: [number, number][] = [];
  let from = 0;
  for (let i = 0; i < b.md.length; i++) {
    const c = b.md[i];
    const end = c === "\n" || (/[.!?]/.test(c) && (i + 1 === b.md.length || /^\s+["“(*A-Z]/.test(b.md.slice(i + 1, i + 4))));
    if (end) {
      spans.push([from, i + 1]);
      from = i + 1;
    }
  }
  if (from < b.md.length) spans.push([from, b.md.length]);
  for (const [a, z] of spans) {
    const raw = b.md.slice(a, z);
    const lead = raw.length - raw.trimStart().length;
    const start = a + lead;
    const seg = raw.trim();
    if (!seg.replace(STRIP, "").trim()) continue;
    let text = "";
    const words: [number, number, number, number][] = [];
    for (const t of tokensOf(seg)) {
      if (!t.said) continue;
      if (text) text += " ";
      words.push([text.length, text.length + t.said.length, start + t.s, start + t.e]);
      text += t.said;
    }
    if (b.type === "heading" && !/[.!?]$/.test(text)) text += ".";
    out.push({ block: b.i, start, end: start + seg.length, text, pause: 0.12, words, held: false });
  }
  if (out.length) out[out.length - 1].pause = 0.35;
  return out;
}

const keyOf = (s: string) => {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0;
  return (h >>> 0).toString(16).padStart(8, "0");
};

// ---------- audio ----------

/** Books whose sections have audio: the Read-only book, and those rendered here. */
const rendered = new Set<number>([READ_ONLY_BOOK]);
const RENDER_SPEED = 1.3;
const wavs = new Map<string, string>();

/** A silent WAV of that length (8 kHz, 8-bit), as an object URL. */
function silentWav(seconds: number): string {
  const rate = 8000;
  const n = Math.ceil(seconds * rate);
  const buf = new ArrayBuffer(44 + n);
  const v = new DataView(buf);
  const w = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, "RIFF");
  v.setUint32(4, 36 + n, true);
  w(8, "WAVE");
  w(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate, true);
  v.setUint16(32, 1, true);
  v.setUint16(34, 8, true);
  w(36, "data");
  v.setUint32(40, n, true);
  new Uint8Array(buf, 44).fill(128);
  return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
}

/** Timings as Kokoro would give them at the rendered speed: 0.3 s a word; quiet inside sentences shortened by Skip silence. */
function timesFor(sentences: NarrationSentence[], speed: number, skip: boolean): AudioTimes {
  const stretch = speed / RENDER_SPEED;
  let t = 0;
  const out: AudioTimes["sentences"] = [];
  for (const s of sentences) {
    const n = Math.max(1, s.text.split(/\s+/).filter(Boolean).length);
    const per = skip ? 0.24 : 0.3;
    const start = t;
    const words: [number, number, number][] = s.words.map((_w, k) => [start + k * per, start + (k + 1) * per - 0.04, k]);
    t += s.held ? 1.5 : n * per;
    out.push({ start: round(start), end: round(t), words: words.map(([a, b, k]) => [round(a), round(b), k]) });
    t += s.pause * stretch;
  }
  return { seconds: round(t), sentences: out };
}
const round = (x: number) => Math.round(x * 1000) / 1000;

function audioFor(key: string, sentences: NarrationSentence[], speed: number, voice: string): UnitAudio {
  const plain = timesFor(sentences, speed, false);
  const skip = timesFor(sentences, speed, true);
  const src = wavs.get(key) ?? silentWav(plain.seconds + 0.3);
  const srcSkip = wavs.get(`${key}-s`) ?? silentWav(skip.seconds + 0.3);
  wavs.set(key, src);
  wavs.set(`${key}-s`, srcSkip);
  return { voice, speed: RENDER_SPEED, src, src_skip: srcSkip, plain, skip };
}

// ---------- Colab and rendering ----------

const SIGN_IN = "Colab is not signed in. Sign in once from a terminal on the server (Settings, Read aloud, says how), then render again.";
const NO_CLI = "The colab command is not installed on this server.";
const STEPS = [
  "On your computer, open a terminal and run: ssh rdwhite-vps",
  "Then run: docker exec -it margin-web margin colab sign-in",
  "Open the address it prints in a browser where you are signed in to Google, and allow Colab CLI.",
  "Google shows a code: paste it into the terminal and press Enter. It says when Margin is signed in.",
];
const colab = { cli: true, signed_in: true, free_gb: 31.4, min_free_gb: 2, gpu: "T4", failNext: false, phase: null as string | null, message: null as string | null };

interface MockRender {
  state: RenderState;
  started: number;
  total: number;
  failAt: number | null;
  message: string | null;
}
const renders = new Map<number, MockRender>();
const ACTIVE: RenderState[] = ["narrating", "queued", "starting", "installing", "rendering"];

const unitCount = (b: Book) => b.chapters.reduce((n, c) => n + (otherText.get(b.id)?.(c.id).length ?? 2), 0);

function renderNow(bookId: number): RenderStatus {
  const b = books.find((x) => x.id === bookId) ?? fail(404, "Book not found");
  const units = unitCount(b);
  const r = renders.get(bookId);
  const out: RenderStatus = { book_id: bookId, state: "none", message: null, units, units_with_audio: rendered.has(bookId) ? units : 0, rendered: 0, total: 0, job_id: null, gpu: colab.gpu };
  if (!r) return out;
  if (ACTIVE.includes(r.state)) {
    const t = (Date.now() - r.started) / 1000;
    const done = Math.max(0, Math.floor(t - 3));
    if (r.failAt !== null && done >= r.failAt) {
      r.state = "failed";
      r.message = "Colab stopped with an error: CUDA out of memory. The GPU was released.";
      colab.phase = "failed";
    } else if (done >= r.total) {
      r.state = "done";
      r.message = "All rendered, and the Colab GPU was released.";
      rendered.add(bookId);
      colab.phase = "done";
    } else {
      r.state = t < 0.8 ? "narrating" : t < 1.6 ? "queued" : t < 2.4 ? "starting" : t < 3 ? "installing" : "rendering";
      r.message = {
        narrating: "Writing what each section says aloud…",
        queued: "Waiting for Colab…",
        starting: `Starting a ${colab.gpu} on Colab…`,
        installing: `Setting up Kokoro on a Colab ${colab.gpu}…`,
        rendering: `Rendering ${b.title} on a Colab ${colab.gpu}: ${done} of ${r.total} sections.`,
      }[r.state as "narrating"];
      colab.phase = r.state === "narrating" ? colab.phase : r.state;
      out.rendered = r.state === "rendering" ? done : 0;
    }
  }
  out.state = r.state;
  out.message = r.message;
  out.total = r.total;
  out.units_with_audio = rendered.has(bookId) ? units : out.state === "rendering" ? out.rendered : 0;
  if (r.state === "done") out.rendered = r.total;
  return out;
}

const colabView = (): ColabView => {
  for (const id of renders.keys()) renderNow(id);
  const running = [...renders.values()].some((r) => ACTIVE.includes(r.state));
  return {
    cli: colab.cli, signed_in: colab.signed_in, sign_in_steps: STEPS, free_gb: colab.free_gb, min_free_gb: colab.min_free_gb,
    phase: colab.signed_in ? colab.phase : "needs_sign_in", message: colab.message, failed: null, running, gpu: colab.gpu,
  }; // prettier-ignore
};

// ---------- the API ----------

type AudioApi = Pick<Api, "openWebPage" | "refetchBook" | "unitNarration" | "colabStatus" | "renderStatus" | "renderBook" | "stopRendering">;

export const mockAudio: AudioApi = {
  openWebPage: (raw) => {
    const url = normalize(raw);
    const existing = books.find((b) => b.format === "web" && (b.source_url === url || (isPost(url) && b.source_url === POST_URL)));
    if (existing) return delay({ book: existing, existed: true }, 300);
    return delay({ book: makeWebBook(url), existed: false }, 900);
  },

  refetchBook: (bookId) => {
    const b = books.find((x) => x.id === bookId) ?? fail(404, "Book not found");
    if (b.format !== "web" || !b.source_url) fail(400, "This book was not made from a web page.");
    const post = b.source_url === POST_URL;
    if (post) postVersion = 2;
    textChanged(bookId);
    const report: RefetchReport = {
      book_id: bookId, title: b.title, url: b.source_url as string, chapters: 1, units: post ? 4 : 1, images: post ? 1 : 0,
      placed: post ? 2 : 0,
      unplaced: post ? [{ table: "passages", id: 9001, quote: "Every zorblatt keeps a tiny diary written in invisible ink." }] : [],
      kept_units: post ? 3 : 1, changed_units: post ? 1 : 0, dropped_chapters: [], position: null, converted: false,
    }; // prettier-ignore
    return delay({ report, book: b }, 1200);
  },

  unitNarration: async (unitId) => {
    const unit = await mockReader.readerUnit(unitId);
    const sentences: NarrationSentence[] = [];
    for (const b of unit.blocks) {
      if (b.type === "hidden") sentences.push({ block: b.i, start: 0, end: 0, text: "", pause: 0.35, words: [], held: true });
      else sentences.push(...blockSentences(b));
    }
    const key = keyOf(JSON.stringify(unit.blocks.map((b) => (b.type === "hidden" ? b.i : b.md))));
    const settings = await mockReaderSettings();
    const out: UnitNarration = {
      unit_id: unitId,
      key,
      sentences,
      model_blocks: unit.blocks.filter((b) => b.type === "table").length,
      audio: rendered.has(unit.book_id) ? audioFor(`${unitId}-${key}`, sentences, settings.speed, settings.voice) : null,
    };
    return delay(out, 150);
  },

  colabStatus: () => delay(colabView()),

  renderStatus: (bookId) => delay(renderNow(bookId)),

  renderBook: (bookId) => {
    const b = books.find((x) => x.id === bookId) ?? fail(404, "Book not found");
    if (!colab.cli) fail(409, NO_CLI);
    if (!colab.signed_in) fail(409, SIGN_IN);
    if (colab.free_gb < colab.min_free_gb) fail(409, `Only ${colab.free_gb.toFixed(1)} GB of disk is free on the server; rendering needs at least ${colab.min_free_gb} GB. Free some space, then render again.`);
    const now = renderNow(bookId);
    if (ACTIVE.includes(now.state)) return delay(now);
    const total = rendered.has(bookId) ? 0 : unitCount(b);
    renders.set(bookId, { state: total ? "narrating" : "done", started: Date.now(), total, failAt: colab.failNext ? 1 : null, message: total ? null : "Every section already has audio." });
    colab.failNext = false;
    return delay(renderNow(bookId));
  },

  stopRendering: () => {
    for (const [id, r] of renders) {
      renderNow(id);
      if (ACTIVE.includes(r.state)) {
        r.state = "stopped";
        r.message = "Stopped, and the Colab GPU was released.";
      }
    }
    colab.phase = "stopped";
    colab.message = "Stopped, and the Colab GPU was released.";
    return delay(colabView());
  },
};

/** The voice and speed in Settings → Read aloud (mock_learn.ts's configuration). */
async function mockReaderSettings(): Promise<{ speed: number; voice: string }> {
  const c = await mockConfig.config();
  return { speed: Number(c.fields["read_aloud.speed"]?.value ?? 2.3), voice: String(c.fields["read_aloud.voice"]?.value ?? "af_heart") };
}

// For the smoke tests: Colab's state, which nothing on screen can change.
(window as unknown as { __marginMockAudio?: unknown }).__marginMockAudio = {
  setColab: (patch: Partial<typeof colab>) => Object.assign(colab, patch),
  unrender: (bookId: number) => rendered.delete(bookId),
  forget: (bookId: number) => renders.delete(bookId),
};
