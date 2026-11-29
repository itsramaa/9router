version: 1
status: CONFIRMED
date: "2026-11-29T09:02:00+07:00"
scope: "Auto-sourced free proxy pool (P0–P4)"
riskLevel: L2
intent: verify

# Verification record

## Evidence

| Check | Command | Result |
|---|---|---|
| Proxy unit suite | `npx vitest run --config tests/vitest.config.js tests/unit/proxy-*.test.js ...` | 146 passed / 0 failed (13 files) |
| 429 rotate path | `npx vitest run ... account-lock-cache, tokenharbor-rate-limit-pause, antigravity-quota-routing, ...` | 111 passed / 0 failed (8 files) |
| Lint (feature files) | `npx eslint --no-cache <19 files>` | 0 errors; 1 pre-existing `react-hooks/set-state-in-effect` in the panel (same pattern as `page.js`) |
| Live GET `/api/proxy-sources/status` | against dev server :20127 | HTTP 200, JSON `{mode, schedulerRunning, workingSet, sources, proxyAutoSourcingSetting}` |
| Live GET `/api/proxy-events` | :20127 | HTTP 200 `{"events":[]}` |
| Live GET `/api/proxy-sources` | :20127 | HTTP 200 `{"proxySources":[]}` |
| Live GET `/api/proxy-pools?origin=auto` | :20127 | HTTP 200 `{"proxyPools":[]}` |
| Live POST toggle ON/OFF | :20127 | HTTP 200 (after fix), mode flips true/false |
| Live POST source (public) | :20127 | HTTP 201; fetcher ran live (contentHash + lastFetchedAt recorded) |
| Live POST source (127.0.0.1) | :20127 | HTTP 400 — SSRF guard blocks |
| Live POST source (invalid url) | :20127 | HTTP 400 |
| Live DELETE source | :20127 | HTTP 200 `{"success":true}`; list empty afterwards |

## Defect found and fixed (live testing)

`POST /api/proxy-sources/toggle` returned **HTTP 500 on every call**. `const sources` was
declared inside the `if (enabled)` block but read in the response outside it →
`ReferenceError`, swallowed by the handler's own try/catch. The state change still applied
(settings + working set), so it was silent apart from the status code.

Fix: declare `let sourceCount = 0` before the branch, assign inside, return `sources: sourceCount`.
Regression guard: `tests/unit/proxy-sources-api.test.js` (8 tests, route-level, mocks deps).

## UI panel ↔ API contract check (2026-11-29, code-level)

Panel `free-proxy-pool-panel.js` mounted in `page.js:648`. Read the panel against the
route handlers it calls — every field it renders is present and correctly typed:

| Panel reads | Source | Status |
|---|---|---|
| `status.mode` (tri-state true/false/null) | `getAutoSourcingMode()` | matches `readMode()` + `getModeLabel` |
| `status.workingSet.{servable,reservoir,target,avgLatencyMs,inflight,activeLeases,providers}` | `getWorkingSetSnapshot()` | all keys present; `avgLatencyMs` null-guarded via `Number.isFinite` |
| `status.sources[]` (`id,url,name,isActive,state,newCount,admitRate,lastFetchedAt,lastError,failStreak`) | status route `sourceStatus` map | all fields present |
| `GET /api/proxy-events?level=&limit=` → `{events:[{at,level,code,scope,message,count}]}` | `getProxyEvents()` | all keys present; `at` is ISO string |
| `PUT /api/proxy-sources/[id] {isActive}` | `[id]` route PUT | `isActive === true` coercion confirmed |

- Panel↔API data contract: `VERIFIED` (code-level; no field mismatch).
- Existing proxy suite: `npx vitest run --config vitest.config.js unit/proxy-sources-api.test.js unit/proxy-events.test.js unit/proxy-working-set.test.js` → 63 passed / 0.

## UI render smoke test (jsdom) — added this session

`tests/unit/free-proxy-pool-panel.test.js` (8 cases, `// @vitest-environment jsdom`):
renders the real `FreeProxyPoolPanel` with `@testing-library/react` + jsdom, mocking
`fetch` + the 6 shared components + notification store, and asserts render branches and
event wiring without a browser:
- skeleton → loaded content; "Failed to load status" + surfaces `data.error` on res !ok
- toggle → `POST /api/proxy-sources/toggle {enabled:true}` then re-fetch flips badge to ON
- add source → `POST /api/proxy-sources {url,name}`
- delete → ConfirmModal → `DELETE /api/proxy-sources/[id]`
- log modal → opens, fetches `/api/proxy-events`, level filter re-fetches
- source rows render state/newCount/admitRate/lastFetchedAt; working-set + per-provider badges
Result: `npx vitest run --config vitest.config.js unit/free-proxy-pool-panel.test.js` → 8/8 pass.

Test infra added to support JSX-in-.js under Vitest 4/Vite 8:
- `tests/vitest.config.js`: `oxc: { include: /\/(src|tests)\/.*\.js$/, exclude: /\/node_modules\//, lang: "jsx" }`
  (Vite 8 default oxc EXCLUDES .js, so JSX-in-.js like the Next.js components never parsed);
  plus `react`/`react-dom`/`react/jsx-runtime`/`react/jsx-dev-runtime` aliases pinned to the
  ROOT `node_modules` so app + test share one reconciler.
- `tests/.npmrc` (`legacy-peer-deps=true`) so `npm install` in tests/ does not auto-add a
  second `react`/`react-dom` (a duplicate copy → "Invalid hook call").
- Regression-checked: full `unit` suite failing-file set is identical to a clean original
  config except the new panel test now passes (0 new failures introduced by the config change).

## Status

- Proxy logic + API: `VERIFIED`
- UI panel data contract: `VERIFIED` (code-level read of panel vs routes above)
- UI panel rendering + interaction wiring: `VERIFIED` via jsdom render smoke test (8/8).
  This is a DOM-level smoke test, NOT a live in-browser E2E.
- UI panel live in-browser E2E: `BLOCKED` this session — Browser MCP descriptors not
  resolvable via CallMcpTool ("MCP descriptor not found") after context compaction;
  server status still reports `connected`. Needs a fresh browser session to drive.
- Unrelated pre-existing failure (out of scope): `unit/proxy-keepalive-dead-socket.test.js`
  — 5 undici fresh-socket-retry tests fail identically on a clean original config, so they
  are not caused by this session's changes. Not catalogued in `known-fails.txt`.
- Lint: `react-hooks/set-state-in-effect` on the fetch-on-mount effect (same pattern as the
  pre-existing `page.js`); new test file lints clean.
- State left as found: user settings key `proxyAutoSourcing` removed (baseline had none).
  In the running dev process the in-memory mode still reads `false`; it resolves to `null`
  from settings on next server start.
