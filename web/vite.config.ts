import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
// The simulation core lives in the Python package so the Node verifier and the browser
// run byte-identical code. It is imported as raw text (see src/sim/sandbox.ts).
const simCore = path.resolve(here, "../src/crucible/sandbox/sim_core.js");

export default defineConfig({
  plugins: [react()],
  resolve: {
    // Regex form so the `?raw` query survives the rewrite.
    alias: [{ find: /^@simcore/, replacement: simCore }],
  },
  server: {
    port: 5173,
    fs: { allow: [here, path.dirname(simCore)] },
    proxy: { "/api": { target: "http://127.0.0.1:8000", changeOrigin: false } },
  },
  build: {
    outDir: "dist",
    chunkSizeWarningLimit: 1500,
  },
});
