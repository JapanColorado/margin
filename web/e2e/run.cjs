// Builds the app against the in-memory mock API, serves it, and runs the browser smoke tests.
//
//   npm run e2e
//
// Playwright is a dev dependency (`npm install` brings it); its Chromium is downloaded once with
// `npx playwright install chromium`.
const { spawn, spawnSync } = require("node:child_process");
const http = require("node:http");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const PORT = process.env.E2E_PORT || "4173";
// Another build directory lets two runs share a checkout (each with its own E2E_PORT).
const OUTDIR = process.env.E2E_OUTDIR || "dist-mock";
const BASE = `http://127.0.0.1:${PORT}`;
const npx = process.platform === "win32" ? "npx.cmd" : "npx";

function waitFor(url, tries = 60) {
  return new Promise((resolve, reject) => {
    const attempt = (n) => {
      http
        .get(url, (res) => {
          res.resume();
          resolve();
        })
        .on("error", () => (n <= 0 ? reject(new Error(`server did not start at ${url}`)) : setTimeout(() => attempt(n - 1), 250)));
    };
    attempt(tries);
  });
}

(async () => {
  const build = spawnSync(npx, ["vite", "build", "--outDir", OUTDIR], { cwd: root, stdio: "inherit", env: { ...process.env, VITE_MOCK: "1" } });
  if (build.status !== 0) process.exit(build.status ?? 1);

  // In its own process group: npx starts vite as a child, and killing npx alone leaves the
  // preview server running on the port.
  const server = spawn(npx, ["vite", "preview", "--outDir", OUTDIR, "--port", PORT, "--strictPort"], { cwd: root, stdio: "ignore", detached: process.platform !== "win32" });
  let code = 0;
  try {
    await waitFor(BASE + "/");
    // pages.cjs runs in both colour schemes; the others take a viewport as well
    // (VIEW=phone|desktop), each once at each size and in each scheme.
    const runs = [
      ["pages.cjs", "light"],
      // Today's book lines, Practice, and the apprentice and missions opened from a concept.
      ["practice.cjs", "light", "phone"],
      ["practice.cjs", "dark", "desktop"],
      // Practice with cards: the picker, every card type and a concept problem, the summary, a quick session.
      ["practice-cards.cjs", "light", "desktop"],
      ["practice-cards.cjs", "dark", "phone"],
      // Today (counts from both sides, rewards, the books, the decks, nothing else), the Reader's entry, Stats (the week, the calendar).
      ["today-stats.cjs", "light", "desktop"],
      ["today-stats.cjs", "dark", "phone"],
      ["stage23.cjs", "light", "desktop"],
      ["stage23.cjs", "dark", "phone"],
      // The self-experiment on any book: set up, draft, registered, a reading-only chapter,
      // withdrawn, the report; in all four looks, since its states differ most.
      ["experiment.cjs", "light", "phone"],
      ["experiment.cjs", "dark", "desktop"],
      ["experiment.cjs", "dark", "phone"],
      ["experiment.cjs", "light", "desktop"],
      ["pwa.cjs", "light", "phone"],
      ["pwa.cjs", "dark", "desktop"],
      ["offline.cjs", "light", "phone"],
      ["offline.cjs", "dark", "desktop"],
      // The calculator, opened from a sealed test.
      ["calculator.cjs", "light", "phone"],
      ["calculator.cjs", "dark", "desktop"],
      // The setup guide and the starter textbooks.
      ["welcome.cjs", "light", "phone"],
      ["welcome.cjs", "dark", "desktop"],
      // A book from upload to study: map, first chapter, placement quiz, a later chapter's top-up.
      ["placement.cjs", "light", "phone"],
      ["placement.cjs", "dark", "desktop"],
      // Graph questions: every way of answering on a figure, the reveal, a test, the placement quiz.
      ["graph.cjs", "light", "phone"],
      ["graph.cjs", "dark", "desktop"],
      ["graph.cjs", "dark", "phone"],
      ["graph.cjs", "light", "desktop"],
      // The Reader: a chapter's sections, a section on its own page.
      ["reader.cjs", "light", "phone"],
      ["reader.cjs", "dark", "desktop"],
      // The Library as a short list (twelve books on about one screen) and the book's page, each kind, at both sizes in both schemes.
      ["library.cjs", "light", "desktop"],
      ["library.cjs", "dark", "phone"],
      ["library.cjs", "light", "phone"],
      ["library.cjs", "dark", "desktop"],
      // Marking read and unread: a chapter from its row, one with no sections yet (a job), Read up to
      // here and a section's Mark unread, the whole book; in a Study book and a Read-only one.
      ["marking.cjs", "light", "phone"],
      ["marking.cjs", "dark", "desktop"],
      ["marking.cjs", "dark", "phone"],
      ["marking.cjs", "light", "desktop"],
      // Book modes: a Read-only book, the switch both ways, More practice at a section's end and on a concept.
      ["modes.cjs", "light", "phone"],
      ["modes.cjs", "dark", "desktop"],
      // Settings: the tabs at one width, the plan / API switch, configuration, a book reset, the token.
      ["settings.cjs", "light", "phone"],
      ["settings.cjs", "dark", "desktop"],
      // Chats and notes: in the Reader (a selection asked about, Stop, edit, a visualisation,
      // regenerate, highlights reopening chats and notes, the notes panel, a figure) and in Practice.
      ["chat.cjs", "light", "desktop"],
      ["chat.cjs", "dark", "phone"],
      // Cards: the mock of the cards API, driven directly as the Practice page drives it.
      ["cards.cjs", "light"],
      // Questions: search and its help, columns, paging, the editor, bulk actions, decks, a report.
      ["questions.cjs", "light", "desktop"],
      ["questions.cjs", "dark", "phone"],
      // Make a deck / Improve with Claude: the request, a draft with a flagged card, saving.
      ["drafts.cjs", "light", "phone"],
      ["drafts.cjs", "dark", "desktop"],
      // Migrate from Anki: the upload in pieces, picking decks, the report.
      ["anki.cjs", "light", "desktop"],
      ["anki.cjs", "dark", "phone"],
      // Web books and read-aloud: Open web page…, Fetch a fresh copy, the read-aloud bar with rendered
      // audio and with the device's voice, Render on Colab in every state, Settings → Read aloud.
      ["readaloud.cjs", "light", "phone"],
      ["readaloud.cjs", "dark", "desktop"],
    ];
    // `npm run e2e -- practice` runs only the scripts whose name contains "practice";
    // `-- questions,drafts` those whose name contains either.
    const only = process.argv[2] ? process.argv[2].split(",") : null;
    const results = [];
    for (const [script, scheme, view] of runs) {
      if (only && !only.some((o) => script.includes(o))) continue;
      console.log(`\n== ${script} (${scheme}${view ? ", " + view : ""}) ==`);
      const env = { ...process.env, BASE, SCHEME: process.env.SCHEME || scheme };
      if (view) env.VIEW = process.env.VIEW || view;
      const r = spawnSync(process.execPath, [path.join(__dirname, script)], { stdio: "inherit", env });
      results.push(`${r.status === 0 ? "pass" : "FAIL"}  ${script} (${scheme}${view ? ", " + view : ""})`);
      if (r.status !== 0) code = 1;
    }
    console.log("\n== summary ==\n" + results.join("\n"));
  } catch (e) {
    console.error(e.message);
    code = 1;
  } finally {
    try {
      if (process.platform !== "win32") process.kill(-server.pid);
      else server.kill();
    } catch {
      server.kill();
    }
  }
  process.exit(code);
})();
