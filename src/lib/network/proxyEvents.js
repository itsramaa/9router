// Curated proxy event log for the dashboard (docs/free-proxy-pool.md §12.1).
//
// SIGNAL, not NOISE: only state changes and their cause are recorded — never a line
// per request or per probe. Bounded in-memory ring buffer (no DB growth), identical
// events collapse within a window ("×N in Ym"), and reads are filtered by level.

const MAX_EVENTS = 300;        // hard cap; oldest evicted first
const DEDUP_WINDOW_MS = 60_000; // same code+scope within 1 min collapses into one row

const LEVEL_RANK = { info: 1, warn: 2, error: 3 };

let seq = 0;
const entries = [];            // insertion order (oldest first)
const live = new Map();        // "code\0scope" -> entry (dedup target)

function dedupKey(code, scope) {
  return `${code}\u0000${scope || ""}`;
}

/**
 * Record a proxy event. Same `code`+`scope` within DEDUP_WINDOW_MS bumps `count`
 * instead of adding a row.
 *
 * @param {{level?: "info"|"warn"|"error", code: string, scope?: string|null, message?: string, now?: number}} ev
 * @returns {object|null} the stored entry (or null when `code` is missing)
 */
export function logProxyEvent({ level = "info", code, scope = null, message = "", now = Date.now() } = {}) {
  if (!code) return null;

  const k = dedupKey(code, scope);
  const existing = live.get(k);
  if (existing && now - existing.lastAt <= DEDUP_WINDOW_MS) {
    existing.count += 1;
    existing.lastAt = now;
    if (message) existing.message = message;
    return existing;
  }

  const entry = { seq: (seq += 1), at: now, lastAt: now, count: 1, level, code, scope, message };
  entries.push(entry);
  live.set(k, entry);

  while (entries.length > MAX_EVENTS) {
    const dropped = entries.shift();
    const dk = dedupKey(dropped.code, dropped.scope);
    if (live.get(dk) === dropped) live.delete(dk);
  }
  return entry;
}

/**
 * Read events, newest-first, filtered by minimum level.
 *
 * @param {{level?: "info"|"warn"|"error"|null, limit?: number}} [opts]
 * @returns {Array<{at: string, level: string, code: string, scope: string|null, message: string, count: number}>}
 */
export function getProxyEvents({ level = null, limit = 100 } = {}) {
  const min = level ? (LEVEL_RANK[level] || 0) : 0;
  return entries
    .filter((e) => (LEVEL_RANK[e.level] || 0) >= min)
    .sort((a, b) => b.lastAt - a.lastAt || b.seq - a.seq)
    .slice(0, Math.max(0, limit))
    .map((e) => ({
      at: new Date(e.lastAt).toISOString(),
      level: e.level,
      code: e.code,
      scope: e.scope,
      message: e.message,
      count: e.count,
    }));
}

export function resetProxyEventsForTests() {
  entries.length = 0;
  live.clear();
  seq = 0;
}

export const __test__ = { MAX_EVENTS, DEDUP_WINDOW_MS };
