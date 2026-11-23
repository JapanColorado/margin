// Builds the app against the in-memory mock API, serves it, and runs the browser smoke tests.
//
//   npm run e2e
//
// Needs Playwright with a Chromium it can launch (`npm i -D playwright && npx playwright install
// chromium`, or a global install). It is deliberately not a dependency of the app.
const { spawn, spawnSync } = require("node:child_process");
const http = require("node:http");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const PORT = process.env.E2E_PORT || "4173";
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
  const build = spawnSync(npx, ["vite", "build", "--outDir", "dist-mock"], { cwd: root, stdio: "inherit", env: { ...process.env, VITE_MOCK: "1" } });
  if (build.status !== 0) process.exit(build.status ?? 1);

  const server = spawn(npx, ["vite", "preview", "--outDir", "dist-mock", "--port", PORT, "--strictPort"], { cwd: root, stdio: "ignore" });
  let code = 0;
  try {
    await waitFor(BASE + "/");
    // The model (response-curve) flow runs in both colour schemes: its chart reads theme colours.
    for (const [script, scheme] of [["study.cjs", "light"], ["model.cjs", "light"], ["model.cjs", "dark"], ["pages.cjs", "light"]]) {
      console.log(`\n== ${script} (${scheme}) ==`);
      const r = spawnSync(process.execPath, [path.join(__dirname, script)], { stdio: "inherit", env: { ...process.env, BASE, SCHEME: process.env.SCHEME || scheme } });
      if (r.status !== 0) code = 1;
    }
  } catch (e) {
    console.error(e.message);
    code = 1;
  } finally {
    server.kill();
  }
  process.exit(code);
})();
