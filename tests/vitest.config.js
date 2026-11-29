import { defineConfig } from "vitest/config";
import { resolve } from "path";
import { fileURLToPath } from "url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  // The app source (src/) is Next.js-style: JSX written inside .js files. Vitest 4 /
  // Vite 8 use the oxc transformer, which by default EXCLUDES .js files
  // (`exclude: /\.js$/`) and infers the parser language from the extension, so JSX
  // inside .js fails to parse. Cover src/ and tests/ .js files, force the parser
  // language to jsx, and keep the default react-jsx transform. open-sse/ (plain JS)
  // and node_modules stay untouched.
  oxc: {
    include: /\/(src|tests)\/.*\.js$/,
    exclude: /\/node_modules\//,
    lang: "jsx",
  },
  test: {
    environment: "node",
    globals: true,
    include: ["**/*.test.js"],
    // Don't scan into git worktrees nested under .claude/ — they carry their
    // own copies of the test files but lack an installed node_modules (open-sse,
    // etc.), which makes provider imports fail during collection.
    exclude: ["**/node_modules/**", "**/.claude/**", "**/dist/**"],
    // Allow many it.concurrent cases (real provider smoke runs ~50 providers in parallel)
    maxConcurrency: 60,
    // Suppress noisy console output from handlers under test
    silent: false,
  },
  resolve: {
    // Use array form so subpath aliases (e.g. "@/lib/db/index.js") resolve correctly.
    alias: [
      { find: /^open-sse\//, replacement: resolve(__dirname, "../open-sse") + "/" },
      { find: "open-sse", replacement: resolve(__dirname, "../open-sse") },
      { find: /^@\//, replacement: resolve(__dirname, "../src") + "/" },
      // Force a SINGLE React copy. @testing-library/react installed into tests/
      // auto-adds its own react/react-dom (19.3.1) alongside the app's root copy
      // (19.2.4); two Reacts → "Invalid hook call". Pin everything (incl. the JSX
      // runtimes the oxc auto-runtime emits) to the root package so app + test
      // components share one reconciler.
      { find: /^react$/, replacement: resolve(__dirname, "../node_modules/react") },
      { find: /^react-dom$/, replacement: resolve(__dirname, "../node_modules/react-dom") },
      { find: /^react\/jsx-runtime$/, replacement: resolve(__dirname, "../node_modules/react/jsx-runtime.js") },
      { find: /^react\/jsx-dev-runtime$/, replacement: resolve(__dirname, "../node_modules/react/jsx-dev-runtime.js") },
    ],
  },
});
