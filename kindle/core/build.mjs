// Bundle core.ts for the interpreter in the app (goja: ES2017 and no module loader).
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
const at = (p) => fileURLToPath(new URL(p, import.meta.url));
await build({
  entryPoints: [at("core.ts")],
  outfile: at("../app/core.js"),
  bundle: true,
  minify: true,
  format: "iife",
  target: "es2020",
  nodePaths: [at("../../web/node_modules")],
  // The HTML entity decoder has a browser version that wants a document; the worker one does not.
  conditions: ["worker"],
  platform: "neutral",
  mainFields: ["module", "main"],
  legalComments: "none",
});
// The tests' server (mock.ts).
await build({
  entryPoints: [at("mock.ts")],
  outfile: at("../build/mock.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  define: { "import.meta.env": "{}" },
  banner: { js: "globalThis.window ??= globalThis; globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }; globalThis.location ??= { search: '', href: 'http://localhost/', origin: 'http://localhost' };" },
  nodePaths: [at("../../web/node_modules")],
  loader: { ".svg": "dataurl", ".png": "dataurl", ".css": "empty", ".woff2": "empty" },
});
