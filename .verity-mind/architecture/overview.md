# Architecture overview

Status: `CONFIRMED`

## What the system is

9Router is a local AI routing gateway + Next.js dashboard. It exposes one OpenAI-compatible endpoint (`/v1/*`) and routes traffic across 40+ upstream providers. It performs format translation, model-combo fallback, multi-account fallback, OAuth/API-key credential management, token refresh, quota/usage tracking, and optional cloud sync.

## Major layers

```
Client (OpenAI-compatible)
  ↓
src/app/api/v1/* (Next rewrite → /api/v1/*)
  ↓
src/sse/handlers/chat.js (parse, combo expansion, account-selection loop)
  ↓
open-sse/handlers/chatCore.js (detect source format, translate request, dispatch executor, retry/refresh, stream setup)
  ↓
open-sse/executors/* (per-provider upstream call; default.js handles OpenAI-compatible)
  ↓
open-sse/translator/* (client format ↔ provider format, OpenAI as pivot)
  ↓
SSE back to client
```

**App vs Engine boundary:** `src/sse/` is app-side entry glue; `open-sse/` is the provider-agnostic engine (standalone-usable). The engine must NOT import app-side modules.

**Persistence:** SQLite under `src/lib/db/`. `localDb.js` is a backward-compat shim re-exporting `db/index.js`. Per-entity logic lives in `db/repos/*`. Schema/migrations in `db/migrations/`.

## Notable invariants

- OpenAI as intermediate translation pivot — prefer direct `source:target` routes for fragile pairs (thinking, images, tool ids, is_error).
- Translators self-register via `register(from, to, reqFn, resFn)`; new files MUST be imported in `translator/index.js`.
- `registry/index.js` is auto-generated static import list — regenerate with `scripts/migrate-registry.mjs`, don't hand-edit.
- RTK + savers mutate request body in-place and are fail-open (never throw).
- Security: SSRF guard (`fetchPublic`/`assertPublicUrlResolved`), strict TLS for untrusted proxy pools, mask credentials (`safeProxyHost`), don't render proxy list in UI.
