// Builds the app against the in-memory mock API, serves it, and runs the browser smoke tests.
//
//   npm run e2e                        every script, E2E_JOBS at a time (default 6)
//   npm run e2e -- practice,drafts     only the scripts whose name contains one of these
//   E2E_JOBS=1 npm run e2e             one at a time, each script's output as it comes
//
// The mock API lives in each browser (localStorage), so scripts share no state and one preview
// server serves them all. With more than one job, a script's output is held until it ends and
// then printed in one piece, so a failure reads as it would alone.
//
// Playwright is a dev dependency (`npm install` brings it); its Chromium is downloaded once with
// `npx playwright install chromium`.
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const PORT = process.env.E2E_PORT || "4173";
// Another build directory lets two runs share a checkout (each with its own E2E_PORT).
const OUTDIR = process.env.E2E_OUTDIR || "dist-mock";
// How many scripts run at once, each with its own browser. The scripts mostly wait on the page,
// so this can go past what the core count suggests; 6 was measured on a 12-thread laptop (see
// web/README.md). 1 is the serial run, with each script's output streamed as it comes.
const JOBS = Math.max(1, parseInt(process.env.E2E_JOBS || "6", 10) || 1);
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

// pages.cjs runs in both colour schemes; the others take a viewport as well
// (VIEW=phone|desktop), each once at each size and in each scheme.
const RUNS = [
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

const label = ([script, scheme, view]) => `${script} (${scheme}${view ? ", " + view : ""})`;

// With more than one job, runs start longest first by the time each took last time (kept beside
// the screenshots), so that a slow one does not start last and run on alone; one not yet timed
// starts first.
const TIMES = path.join(__dirname, "shots", "run-times.json");
function readTimes() {
  try {
    return JSON.parse(fs.readFileSync(TIMES, "utf8"));
  } catch {
    return {};
  }
}
function saveTimes(results) {
  const times = readTimes();
  for (const r of results) times[label(r.run)] = Math.round(r.secs);
  fs.mkdirSync(path.dirname(TIMES), { recursive: true });
  const tmp = `${TIMES}.${process.pid}`; // two runs may share a checkout (E2E_OUTDIR)
  fs.writeFileSync(tmp, JSON.stringify(times, null, 1));
  fs.renameSync(tmp, TIMES);
}

const children = new Set();

// One script in its own Node process (and so its own browser). `live`: its output goes straight
// to the terminal; otherwise it is collected and printed in one piece when the script ends.
function runOne(run, live) {
  const [script, scheme, view] = run;
  const env = { ...process.env, BASE, SCHEME: process.env.SCHEME || scheme };
  if (view) env.VIEW = process.env.VIEW || view;
  if (live) console.log(`\n== ${label(run)} ==`);
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, script)], { env, stdio: live ? "inherit" : ["ignore", "pipe", "pipe"] });
    children.add(child);
    const out = [];
    if (!live) {
      child.stdout.on("data", (b) => out.push(b));
      child.stderr.on("data", (b) => out.push(b));
    }
    let failure = "";
    child.on("error", (e) => (failure = e.message));
    child.on("close", (status, signal) => {
      children.delete(child);
      const ok = status === 0 && !failure;
      const secs = (Date.now() - started) / 1000;
      if (!live) {
        console.log(`\n== ${label(run)} == ${ok ? "pass" : "FAIL"} in ${secs.toFixed(0)}s`);
        process.stdout.write(Buffer.concat(out));
      }
      if (failure || signal) console.log(`${label(run)}: ${failure || "killed by " + signal}`);
      resolve({ run, ok, secs });
    });
  });
}

// Up to `jobs` scripts at once, each next one starting as soon as one ends.
async function runAll(runs, jobs) {
  const results = [];
  let next = 0;
  const worker = async () => {
    while (next < runs.length) results.push(await runOne(runs[next++], jobs === 1));
  };
  await Promise.all(Array.from({ length: Math.min(jobs, runs.length) }, worker));
  return results;
}

let server = null;
function stopServer() {
  if (!server) return;
  try {
    if (process.platform !== "win32") process.kill(-server.pid);
    else server.kill();
  } catch {
    server.kill();
  }
  server = null;
}

// Interrupted (Ctrl+C, a kill): take the scripts' browsers and the preview server down too,
// rather than leaving them running on the port.
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    for (const c of children) c.kill("SIGTERM");
    stopServer();
    process.exit(130);
  });
}

(async () => {
  const build = spawnSync(npx, ["vite", "build", "--outDir", OUTDIR], { cwd: root, stdio: "inherit", env: { ...process.env, VITE_MOCK: "1" } });
  if (build.status !== 0) process.exit(build.status ?? 1);

  // In its own process group: npx starts vite as a child, and killing npx alone leaves the
  // preview server running on the port.
  server = spawn(npx, ["vite", "preview", "--outDir", OUTDIR, "--port", PORT, "--strictPort"], { cwd: root, stdio: "ignore", detached: process.platform !== "win32" });
  let code = 0;
  try {
    await waitFor(BASE + "/");
    // `npm run e2e -- practice` runs only the scripts whose name contains "practice";
    // `-- questions,drafts` those whose name contains either.
    const only = process.argv[2] ? process.argv[2].split(",") : null;
    const runs = RUNS.filter(([script]) => !only || only.some((o) => script.includes(o)));
    const started = Date.now();
    if (JOBS > 1) {
      const times = readTimes();
      const last = (r) => times[label(r)] ?? Infinity;
      runs.sort((a, b) => (last(a) === last(b) ? 0 : last(a) < last(b) ? 1 : -1));
      console.log(`\n${runs.length} runs, ${JOBS} at a time (E2E_JOBS)`);
    }
    const results = await runAll(runs, JOBS);
    saveTimes(results);
    // In the order of the list above, whatever order they finished in.
    results.sort((a, b) => RUNS.indexOf(a.run) - RUNS.indexOf(b.run));
    const lines = results.map((r) => `${r.ok ? "pass" : "FAIL"}  ${label(r.run)}  ${r.secs.toFixed(0)}s`);
    if (results.some((r) => !r.ok)) code = 1;
    console.log(`\n== summary ==\n${lines.join("\n")}\n${results.filter((r) => r.ok).length}/${results.length} passed in ${((Date.now() - started) / 1000).toFixed(0)}s, ${JOBS} at a time`);
  } catch (e) {
    console.error(e.message);
    code = 1;
  } finally {
    stopServer();
  }
  process.exit(code);
})();
