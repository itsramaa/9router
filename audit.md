# Audit: Account Pause / Rate-Limit Lock System

Date: 2026-11-28  
Status: Open — TokenHarbor pause logic identified 4 issues; system-level trace documented.

---

## 1. System-Level: How Accounts Get Paused (All Providers)

### Core Mechanism: `modelLock_*` Fields

Every connection row in `providerConnections` stores flat fields in the `data` JSON column:

| Field | Meaning |
|-------|---------|
| `modelLock___all` | **Account-level lock** — blocks ALL models on this connection until expiry |
| `modelLock_<modelName>` | **Per-model lock** — blocks only that model on this connection until expiry |

Each value is an **ISO timestamp** (expiry time). The lock is active when `expiry > now`.

### Where Locks Are Created

All locks are created in one place: `src/sse/services/auth.js` → `markAccountUnavailable()`.

Call chain from the gateway:

```
chat.js
  └─ handleChatCore() → returns { success: false, status, error, resetsAtMs }
       └─ markAccountUnavailable(connId, status, error, provider, model, resetsAtMs)
            └─ updateProviderConnection(connId, { modelLock_...: expiry, ... })
```

### How Locks Are Checked (On Every Request)

`getProviderCredentials()` in `auth.js` filters out locked connections:

```js
// For each connection:
if (isModelLockActive(c, model)) return false;  // skip this account

// isModelLockActive reads:
//   modelLock_<model> || modelLock___all  (per-model first, account-wide as fallback)
```

If **ALL** connections are locked → returns `{ allRateLimited: true, retryAfter, retryAfterHuman }` → gateway responds `503` with `retry-after` header.

### Lock Expiry: How the UI Shows "Paused Xs"

`ConnectionRow.js` reads the **earliest active** `modelLock_*` value:

```js
const modelLockUntil = Object.entries(connection)
  .filter(([k]) => k.startsWith("modelLock_"))
  .map(([, v]) => v).filter(v => !!v)
  .sort()[0] || null;
```

If `modelLockUntil` is in the future → renders `<CooldownTimer until={modelLockUntil} />` which shows a live countdown (`⏱ 30s`, `⏱ 2m 15s`, etc.).

The "30 detik" the user sees = a `modelLock_*` field set to `now + 30_000ms`. This comes from `TRANSIENT_COOLDOWN_MS = 30 * 1000` — the **default for any error that matches no specific rule** (typically 5xx upstream errors).

### Lock Clearing: `clearAccountError()`

Called on every **successful** request:

```js
// Keys to clear:
//  1. modelLock_<succeededModel>          — the model that just worked
//  2. modelLock___all                      — the account-level lock (always cleared)
//  3. Any other modelLock_<other> that has expired

// If NO active locks remain → also resets testStatus/lastError/errorCode/backoffLevel
```

**Design note**: clearing `modelLock___all` on any successful model means that if a Token Harbor account has a 30-min account-wide rate-limit pause, and the user successfully calls a DIFFERENT model on the same account within that window, the account-wide lock gets cleared early. This is intentional (a success proves the account is usable) but has implications for Token Harbor specifically (see §3 Issue 4 below).

---

## 2. Cooldown Values Reference

### Exponential Backoff (for 429 / quota / rate-limit text matches)

| Backoff Level | Cooldown |
|---------------|----------|
| 1 | 2 s |
| 2 | 4 s |
| 3 | 8 s |
| 4 | 16 s |
| 5 | 32 s |
| 6 | 64 s |
| 7 | 128 s |
| 8 | 256 s (~4m 16s) |
| 9+ | capped at 5 min |

Base: `2000ms`, cap: `300_000ms` (`BACKOFF_CONFIG.max`), max level: `15`.

### Fixed Cooldowns (from `ERROR_RULES` in `open-sse/config/errorConfig.js`)

| Rule | Cooldown |
|------|----------|
| `401` unauthorized | 2 min |
| `402` payment required | 2 min |
| `403` permission denied | 2 min |
| `404` not found | 2 min |
| `nvidia "degraded"` (400) | 15 min |
| **Token Harbor "next request in"** | exact duration from message |
| **Token Harbor "many free accounts"** | **1 hour** (fixed) |
| Unmatched transient (any 5xx) | **30 seconds** ← this is what shows in UI |

---

## 3. TokenHarbor-Specific Pause Logic (Current State)

Located in `src/sse/services/auth.js` `markAccountUnavailable()` (lines ~256–307).

### Detection

```js
const isTokenharbor =
  /tokenharbor/i.test((conn?.displayName || conn?.name || "").toString())
  || /tokenharbor/i.test(baseUrl)
  || provider === "tokenharbor";
```

### Two Hardcoded Patterns (strict to tokenharbor only)

| Error message pattern | Regex / check | Cooldown |
|---|---|---|
| `"...next request in 30 min 18 s."` | `/you can send your next request in\s+(\d+)\s*m\w*\s*(?:(\d+)\s*s\w*)?/i` | exact: `min*60s + sec*1s` |
| `"...many free accounts are sharing this network address..."` | `lowerError.includes("many free accounts are sharing this network")` | **rotate egress IP** (no account lock) |

Only the "next request in" pattern creates an **account-level lock** (`modelLock___all`) and resets `backoffLevel` to 0. The shared-network case does **not** lock the account — it cools down the current egress IP and rotates to a different one (§3c, 2026-11-29).

### Fallback (when neither pattern matches)

**Changed (2026-11-29, corrected 2026-11-29 after confirming the limit is PER-KEY):** a
generic 429 on TokenHarbor (no "next request in" duration, and not the shared-network
message) now **locks the account** (per-key, not per-IP) — `modelLock___all` for
`TOKENHARBOR_GENERIC_429_COOLDOWN_MS` (default 5 min) + `backoffLevel` reset to 0, so
rotation moves to a healthy key instead of re-calling an exhausted one. Only the
shared-network case still treats the 429 as IP-level (rotates the egress). Non-429
errors fall through to `checkFallbackError` as before.

### `getPauseInfo()` in UI

`src/shared/utils/connectionStatus.js` reads `modelLock_*` fields + `lastError` text to classify:
- `"next_request"` → shows `Paused ~Xm`
- `"shared_network"` → shows `Paused 1h (shared network)`
- anything else → not considered a "pause"

---

## 3b. AgnesAI-Specific Rate-Limit Handling (NEW)

**Production issue** (from log `2026-11-28 11:07:56`):

```
[429] "You have used up today's text quota and are now limited to 1 request every 3 minutes.
Try again after 11:08:14."
→ system locked modelLock_agnes-2.5-flash for 128s (backoff level 7)
→ actual needed pause was only 18s (11:08:14 − 11:07:56)
```

**Root cause**: No AgnesAI-specific handling in `markAccountUnavailable`. The 429 fell through to `checkFallbackError` → exponential backoff (2s, 4s, 8s… up to 5 min). The accumulated `backoffLevel=7` gave 128s — far longer than needed.

**Fix applied** in `src/sse/services/auth.js` — three-pattern block for `isAgnesai`:

| Pattern | Regex / check | Cooldown |
|---|---|---|
| `"...Try again after 11:08:14."` | `/try again after\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/i` | exact clock-time diff (most precise) |
| `"...limited to 1 request every 3 minutes."` | `/limited to\s+\d+\s+request every\s+(\d+)\s*min/i` | N × 60s |
| Generic 429 (no specific pattern matched) | `status === 429` | **1 minute** flat |

Clock-time priority: `"Try again after"` wins over `"every N minutes"` when both are present (most precise).

**Detection**: `isAgnesai = /agnes/i.test(displayName/name) || /agnes/i.test(baseUrl) || provider === "agnes" || provider === "agnesai"`

**Tests**: 6 new cases in `tests/unit/tokenharbor-rate-limit-pause.test.js` (file now covers both providers).

### Issue 1 — Test uses wrong `provider` value ✅ FIXED

**File**: `tests/unit/tokenharbor-rate-limit-pause.test.js`

All tokenharbor test cases now call `markAccountUnavailable(...)` with `provider = "tokenharbor"`, exercising the `provider === "tokenharbor"` detection branch in `auth.js`.

### Issue 2 — Regex doesn't handle hours ✅ FIXED

**File**: `src/sse/services/auth.js`

Old regex: `/you can send your next request in\s+(\d+)\s*m\w*\s*(?:(\d+)\s*s\w*)?/i` (minutes + seconds only)

New regex: `/you can send your next request in\s+(?:(\d+)\s*h\w*\s+)?(?:(\d+)\s*m\w*\s*)?(?:(\d+)\s*s\w*)?/i` (optional hours + minutes + seconds)

Test: `"in 1h 30m 15s"` → `cooldownMs = 5_415_000` ✅

### Issue 3 — Generic 429 on Token Harbor gets too-short backoff ✅ FIXED

**File**: `src/sse/services/auth.js`

Added a new block inside `if (isTokenharbor && lowerError)` that handles any 429 not matching the two specific patterns:

```js
// Generic 429 on tokenharbor (unmatched error text): 5-min account-level pause
if (status === 429) {
  const cooldownMs = 5 * 60 * 1000;
  // → buildModelLockUpdate(null, cooldownMs) + backoffLevel: 0
}
```

This prevents the "slow burn" where a 2s backoff immediately retries the same account.

> **Updated 2026-11-29 (now stale):** the implementation moved on — generic 429 on
> TokenHarbor no longer applies a 5-min `modelLock___all`. It now treats the 429 as
> IP-based and rotates the egress proxy IP (`reportEgressFailure` + `retryWithRotate`,
> `cooldownMs = 0`), consistent with the shared-network case. See §3 "Fallback".

> **Corrected 2026-11-29 (current):** the IP-based assumption was wrong for the user's
> setup — TokenHarbor free keys are rate-limited **PER-KEY**. A generic 429 (no
> "next request in" duration) now locks the account for
> `TOKENHARBOR_GENERIC_429_COOLDOWN_MS` (5 min) so rotation skips the exhausted key.
> Only the shared-network message still rotates the egress IP. Tests:
> `tests/unit/tokenharbor-rate-limit-pause.test.js` ("locks the key (per-key) …").

### Issue 4 — Account-wide lock cleared by any model success ✅ FIXED

**File**: `src/sse/services/auth.js` `clearAccountError()`

`clearAccountError` previously cleared `modelLock___all` unconditionally whenever any model succeeded, even if the account-wide lock hadn't expired yet. For Token Harbor where the rate-limit pause is **account-wide and IP-based**, this meant a success on a different model prematurely lifted the pause, and the next request on the rate-limited model hit the same 429 again.

**Fix applied** (`src/sse/services/auth.js`): `modelLock___all` is now only cleared when its expiry timestamp has naturally passed. A success on any model still clears that model's per-model lock (`modelLock_<model>`) and any already-expired locks, but **not** an active `modelLock___all`.

```js
// Before (buggy)
const keysToClear = allLockKeys.filter(k => {
  if (model && k === `modelLock_${model}`) return true;
  if (model && k === "modelLock___all") return true;  // ← always cleared
  const expiry = conn[k];
  return expiry && new Date(expiry).getTime() <= now;
});

// After (fixed)
const keysToClear = allLockKeys.filter(k => {
  if (model && k === `modelLock_${model}`) return true; // succeeded model's lock
  // modelLock___all: clear only when naturally expired
  const expiry = conn[k];
  return expiry && new Date(expiry).getTime() <= now;
});
```

**Tests added**: 3 new cases in `tests/unit/tokenharbor-rate-limit-pause.test.js` covering:
- `modelLock___all` stays active when a different model succeeds and the lock hasn't expired
- `modelLock___all` clears normally when it has expired
- Per-model lock clears on success even while `modelLock___all` is still active

---

## 5. Design Rationale: Why `modelLock_*` Pause Instead of `isActive = false`

The two mechanisms serve different purposes and are not interchangeable:

| | `modelLock_*` (pause) | `isActive = false` (deactivate) |
|---|---|---|
| Set by | System automatically on error | User manual toggle, or OAuth expired |
| Auto-recover | Yes — `expiry > now` comparison at read time, **no background task needed** | No — requires explicit re-activation (DB write + UI update) |
| Granularity | Per-model OR account-wide (`modelLock___all`) | Whole account only |
| DB write on expiry | None — self-resolving timestamp | Yes — `UPDATE ... SET isActive = 1` per account, requires a daemon |

**Why not just set `isActive = false` when rate-limited?**

1. **No background daemon exists** — setting `isActive = false` would require a background process that polls "which locks expired, re-activate those accounts." The `modelLock_*` timestamp approach is a **lazy expiry**: the system only writes the expiry timestamp once, and every subsequent read just compares `timestamp > now`. No polling, no timer, no DB write on expiry.

2. **Scale: 400+ accounts** — re-activating 400 accounts would require 400 individual `UPDATE` statements (or a batch). The timestamp approach requires zero writes on expiry.

3. **Per-model granularity** — `modelLock_claude-opus-5.5` can be active while `modelLock_gpt-6-astra` is not. `isActive` has no such granularity.

4. **`isActive` is already used for the correct purpose**: user-intent "I don't want to use this key" or "OAuth token is permanently dead." Rate limits are transient and expected to resolve automatically.

---

## 6. Scale Analysis: 400+ Paused Accounts

### Does the retry loop iterate 400 accounts one-by-one?

**No.** The filter happens in a single `getProviderCredentials` call:

```js
// All 400 accounts read in one SQLite query
const connections = await getProviderConnections({ provider, isActive: true });

// Single O(n) filter pass
const availableConnections = connections.filter(c => {
  if (excludeSet.has(c.id)) return false;
  if (isModelLockActive(c, model)) return false;  // O(1) per account
  ...
});

if (availableConnections.length === 0) {
  // → allRateLimited → gateway immediately returns 503 with retry-after
  // NO per-account retry loop
}
```

The `while (true)` loop in `chat.js` only runs when accounts **are available but fail at the upstream**. It short-circuits at `allRateLimited` without iterating.

### Cost at 400 accounts

| Operation | Complexity | Time |
|---|---|---|
| `SELECT *` 400 rows (SQLite, in-memory) | O(400) | <1ms |
| `filter` + `isModelLockActive` × 400 | O(400) | <1ms |
| `getEarliestModelLockUntil` × 400 (only when allRateLimited) | O(400 × k) k=number of modelLock fields (~5) | ~2ms |
| `data` JSON column, 400 rows × ~500B | — | ~200KB total |

**Conclusion: no memory leak, no unbounded loop, no O(n²) behavior.** The worst-case cost is O(n × k) where n = total connections and k = modelLock fields per connection, which is linear and trivial even at 400+ accounts.

### `retry-after` semantics

When all accounts are locked, `getProviderCredentials` computes:
```js
const earliest = expiries.sort()[0] || null;
// retry-after = time until at least ONE account unlocks
```
This is intentional: "in X seconds at least one account will be available again." It does **not** promise all accounts are back. Clients that respect `retry-after: 30` and retry in 30s may still get `503` if the other 399 accounts have longer locks. This is correct HTTP semantics.

---

## 7. Combo Interaction with `modelLock_*`

### Why Combo Makes "Stale" Responses Worse

When the user's model is part of a combo (e.g., `"fast" = [tokenharbor/claude-opus, openai/gpt-4o, ...]`), a pause on any member's provider causes **silent fallback** to the next model:

```
TH paused → combo skips TH → serves GPT-4o → user sees "different" content
TH unpauses → combo serves TH again → user sees "Claude-like" content
```

This is **by design** but is not surfaced to the user. They only perceive "the response is different/stale."

### `clearAccountError` Fix Improves Combo Stability

Before the fix:
- TH paused → combo fallback to GPT → GPT succeeds → `modelLock___all` cleared early → combo retries TH → TH still rate-limited → 429 → fallback GPT again → **jittery**

After the fix:
- TH paused → combo consistently serves GPT for the full pause duration → **stable**

### Remaining UX Gap

Combo fallback is silent. There is no `X-Served-By` response header or client-visible log line that says "I served this from GPT-4o, not your requested Claude Opus, because TH is paused." The only record is the server log: `COMBO | Model tokenharbor/claude-opus failed (429), trying next`.

**Recommendation**: add an optional `X-Combo-Fallback: <provider/model>` response header so clients can detect they got a different model than requested.

### `combo.js:577` — `checkFallbackError` Called with `backoffLevel=0`

The combo path calls `checkFallbackError(result.status, errorText, 0, provider)` with a hardcoded `backoffLevel=0`, bypassing the accumulated backoff level. This means:
- Combo always starts at the 2-second backoff for 429
- The single-model path (`markAccountUnavailable` in `chat.js:378`) uses the accumulated `backoffLevel`
- If a combo keeps hitting the same failing provider, it never escalates the backoff — it always resets to level 0 each attempt

This is a minor issue: the combo already advances to the next model on failure, so the backoff escalation on the combo path is less important than on the single-model path. But it means `checkFallbackError` returns `cooldownMs = 2000` (level 1) every time, and the combo's `await new Promise(r => setTimeout(r, cooldownMs))` waits 2s before trying the next model — for a 503/502/504 (line 616 in `combo.js`). For 429 the combo does **not** wait — it advances immediately.

---

## 8. Files Touched / Referenced

| File | Role |
|---|---|
| `src/sse/services/auth.js` | Core pause logic: `markAccountUnavailable`, `clearAccountError`, `getProviderCredentials` |
| `open-sse/services/accountFallback.js` | `checkFallbackError`, `isModelLockActive`, `buildModelLockUpdate`, `getQuotaCooldown` |
| `open-sse/config/errorConfig.js` | `ERROR_RULES`, `TRANSIENT_COOLDOWN_MS`, `NETWORK_SHARED_COOLDOWN_MS`, `MAX_RATE_LIMIT_COOLDOWN_MS` |
| `src/sse/handlers/chat.js` | Caller: passes `result.status/error` into `markAccountUnavailable` |
| `open-sse/utils/error.js` | `createErrorResult` — formats the `error` string that gets matched |
| `src/shared/utils/connectionStatus.js` | UI: `getPauseInfo()` — reads locks + classifies from `lastError` text |
| `src/app/(dashboard)/dashboard/providers/[id]/ConnectionRow.js` | UI: renders `CooldownTimer` countdown |
| `src/app/(dashboard)/dashboard/providers/[id]/CooldownTimer.js` | UI: live countdown display |
| `tests/unit/tokenharbor-rate-limit-pause.test.js` | Unit tests (21 total, all passing — tokenharbor + agnesai + clearAccountError) |

---

## 9. 2026-11-29 — Reliability Follow-ups (from a critic pass)

Changes applied after a VERITY MIND critic review of the lock/pause system. None change
the correctness of the single-account filter; they harden scale + concurrency.

### 9.1 Jitter on `allRateLimited` retry-after (thundering-herd mitigation)
`getProviderCredentials` now adds a bounded random spread (`RETRY_AFTER_JITTER_MS`,
default 5s, in `open-sse/config/errorConfig.js`) to the `retryAfter` it returns when every
account for a model/provider is locked. Forward-only: clients retry at `earliest + [0, 5s)`,
so a fleet that all received the same 503 no longer re-fires in a single burst.
Config-driven: set `RETRY_AFTER_JITTER_MS = 0` for deterministic behavior.

### 9.2 `lockCache` sweep (close the slow memory leak)
The in-memory lock cache was only pruned lazily on access, so a connection that was locked
once and then never touched again (deleted account, unused provider) kept its entry forever.
`cacheLock` now triggers an amortized `sweepLockCache()` when `lockCache.size` exceeds
`LOCK_CACHE_SWEEP_THRESHOLD` (512), dropping entries whose lock keys are all expired.

### 9.3 Per-connection write serialization (closes the mark/clear clobber)

A cache-coupled guard ("don't clear a key the cache shows freshly re-locked") was prototyped
first, then **reverted**: it coupled `clearAccountError` to cross-request cache state and
regressed the "clears modelLock___all only when it has naturally expired" test.

The race it targets is real but narrow — two overlapping requests on the *same* connection,
one failing (`mark`) and one succeeding (`clear`), where the success's `null` write lands
after the failure's lock write and wipes a just-set pause. It is closed the right way:

- `withConnectionWrite(connectionId, mutate)` — a per-connection promise chain
  (`writeChains` Map, tail auto-dropped when settled and still the tail so it stays bounded).
  All lock writes for one connection run strictly in order.
- `markAccountUnavailable` routes every lock write through `applyMarkWrite`
  (DB `updateProviderConnection` + `cacheLock` inside the chain).
- `clearAccountError` runs inside the same chain and **re-reads the live row**
  (`getProviderConnectionById`) before deciding what to clear, so a lock a concurrent
  mark just set is honored instead of clobbered. When the fresh read is unavailable
  (unit tests that don't mock it) it falls back to the caller's snapshot, so existing
  snapshot-driven tests are unchanged.

This preserves the §3 Issue-4 invariant: `modelLock___all` is still only cleared when
naturally expired (now evaluated against the *fresh* row).

**Tests** (`account-lock-cache.test.js`):
- "per-connection write chain — a clear cannot clobber a just-set lock": fresh row shows
  `modelLock___all` active + a per-model lock expired → only the expired one is cleared, the
  active one is preserved.
- "true concurrency — mark + clear on one connection (both orderings)": a consistent
  in-memory store (update write visible to the next by-id read, like a real DB); the
  clobber-prone *mark-then-clear* ordering ends with the fresh lock intact, and the
  *clear-then-mark* ordering does too.

Both were **mutation-verified**: disabling the fresh re-read makes the clobber-prone
ordering fail (the safe order still passes, as expected — that order was never clobber-prone).
Note: this proves the logic under a simulated consistent-DB race; a true multi-process
live-DB race is not exercised (would need real SQLite + multiple processes).

### 9.4 Doc/comment corrections
- `audit.md §3` updated: TokenHarbor generic 429 + shared-network now **rotate the egress IP**,
  not a 5-min account lock (§3 "Fallback", Issue 3 note).
- `accountFallback.js getQuotaCooldown` comment corrected to the real backoff ladder
  (base 2s, doubling; capped at `BACKOFF_CONFIG.max` = 5 min).
