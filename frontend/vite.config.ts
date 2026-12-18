/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import path from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig, loadEnv } from "vite"

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  /* dev-server proxy target — the backend the vite dev server forwards
   * /api + /ws to. SORCERY_BACKEND_URL overrides for non-standard ports
   * (SORCERY_PORT=0 ephemeral, a remote dev box, …). loadEnv picks it
   * up from .env* files too — plain process.env only sees the shell. */
  const env = loadEnv(mode, import.meta.dirname, "")
  const backend = env.SORCERY_BACKEND_URL ?? "http://localhost:8899"
  const backendWs = backend.replace(/^http/, "ws")

  return {
  plugins: [react(), tailwindcss()],
  /* ketcher-react's prebuilt bundle inlines `process.env.NODE_ENV` for
   * Emotion's CSS-in-JS — browsers have no `process`, so shim it. Only
   * NODE_ENV is defined; anything else ketcher asks for stays
   * undefined rather than lying about a Node runtime. */
  define: {
    "process.env.NODE_ENV": JSON.stringify(
      process.env.NODE_ENV ?? "production"
    ),
    /* ketcher-react's bundle uses bare `global` (fileOpener, copyAs,
     * undo/redo state) — webpack auto-shims it, Vite doesn't. */
    global: "globalThis",
  },
  /* the top-level `define` does NOT reach optimized deps — esbuild's
   * dep pre-bundler needs its own copy, else `global.currentState`
   * inside ketcher-react stays a bare `global` and throws at init. */
  optimizeDeps: {
    /* cfb is CJS-only — force it into the main pre-bundle epoch.
     * Auto-discovered late it gets its own ?v= hash; after package.json
     * changes invalidate the cache the stale chunk 504s and the slides
     * editor's dynamic import dies. */
    include: ["cfb"],
    esbuildOptions: {
      define: {
        "process.env.NODE_ENV": JSON.stringify(
          process.env.NODE_ENV ?? "production"
        ),
        /* ketcher deps also touch process.env.NODE_DEBUG (lazy
         * debuglog path) — give bare process.env an empty object. */
        "process.env": "{}",
        global: "globalThis",
      },
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
      /* ketcher-core imports Node builtins that Vite externalizes to
       * warning stubs in the browser — alias them to real polyfills:
       *   events → EventEmitter (SettingsService constructs one)
       *   assert → assert() calls fire on many init/edit paths */
      events: path.resolve(import.meta.dirname, "node_modules/events/events.js"),
      assert: path.resolve(import.meta.dirname, "node_modules/assert/build/assert.js"),
    },
  },
  server: {
    proxy: {
      "/api": backend,
      "/health": backend,
      "/ws": { target: backendWs, ws: true },
    },
  },
  }
})
