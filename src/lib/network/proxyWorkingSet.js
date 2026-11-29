// P2 working set: the ONLY set of auto-sourced proxies that may be served.
// (docs/free-proxy-pool.md §5, §5.1, §5.2, §6, §8, §10)
//
// Hard invariant: never serve an entry that has not been verified within its TTL.
//
//   Reservoir (DB, origin:"auto")  ──verify──►  Working set (memory, all verified)  ──pick──► response
//
// - *Reservoir* = the DB rows (may hold dead/unverified entries) — never served directly.
// - *Working set* = this module's `entries` map. Only `state:"alive"` + unexpired +
//   not on cooldown is servable; everything else is a probe candidate.
// - *Sizing is elastic* (§5.1): demand-driven target from in-flight concurrency,
//   floor 20 / ceiling 200 — deliberately NOT a fixed small number.
// - *Picker* (§5.2): least-in-flight with a soft per-IP concurrency cap, and entries
//   picked within MIN_PICK_GAP_MS are skipped while any rested entry exists (anti-hammer).
// - *Leases*: in-flight slots are held by a lease. Callers release on completion;
//   an unreleased lease expires on its own (LEASE_TTL_MS), so accounting can never
//   grow without bound even if a caller forgets.
//
// All I/O is injected (`deps`) so the core is unit-testable without network.

import { getProxyPools, deleteProxyPool } from "@/lib/localDb.js";
import { screenProxy } from "./proxyScreening.js";
import { logProxyEvent } from "./proxyEvents.js";
import { tryAcquireLease, releaseLease as releaseMultiProcessLease, sweepLeases as sweepMultiProcessLeases } from "@/lib/db/repos/proxyLeaseRepo.js";

export const WORKING_SET = {
  FLOOR: 20,                 // never shrink below this
  CEILING: 200,              // never grow beyond this
  RESERVOIR_CAP: 500,        // hard cap on auto rows kept in the DB
  TTL_MS: 45_000,            // a verified entry is servable for this long (§15)
  REFILL_FLOOR_RATIO: 0.3,   // refill when servable < target × this (§15)
  PER_IP_CONCURRENCY: 2,     // free proxies are safe for ~1–2 parallel tunnels
  LEASE_TTL_MS: 60_000,      // safety net for a lease that is never released
  COOLDOWN_FAILS: 2,         // hysteresis: 2 fails → cooldown…
  DEAD_FAILS: 4,             // …4 fails → dead (anti-flapping, §6)
  COOLDOWN_MS: 60_000,
  PROBE_BUDGET_PER_TICK: 10, // probes per tick (concurrency cap, §8.3)
  REFILL_BUDGET_PER_TICK: 2, // spare probes when supply is healthy
  TICK_MS: 10_000,
  MIN_PICK_GAP_MS: 1_500,    // do not pick the same entry again this soon (§5.2)
  DIVERSITY: 2,              // diversityFactor in the sizing formula (§5.1)
};

/** scheme://host:port only — never credentials (mirrors proxyFetch's safeProxyHost). */
function maskProxyHost(proxyUrl) {
  try {
    const parsed = new URL(String(proxyUrl));
    return `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}`;
  } catch {
    return "unparseable-proxy-url";
  }
}

async function defaultCloseDispatcher(proxyUrl) {
  try {
    const mod = await import("open-sse/utils/proxyFetch.js");
    mod.closeProxyDispatcher?.(proxyUrl);
  } catch {
    // closing is best-effort: the dispatcher caches are bounded anyway
  }
}

const entries = new Map();          // poolId -> entry
const leases = new Map();           // leaseId -> { entryId, expiresAt }
const lastPickByProvider = new Map(); // providerId -> { entryId, at } (bounded by provider count)

let enabled = false;
let timer = null;
let leaseSeq = 0;

/**
 * Tri-state auto-sourcing mode (docs/free-proxy-pool.md §5, §12, §13):
 *  - true  : explicit ON  → resolver uses working set only; empty → none.
 *  - false : explicit OFF → auto pools unusable; resolver returns none (kill switch).
 *  - null  : undetermined → legacy DB rotation (back-compat for manual auto lines).
 */
let autoSourcingMode = null;
let deps = {
  getAutoPools: () => getProxyPools({ origin: "auto" }),
  deletePool: (id) => deleteProxyPool(id),
  screen: (proxyUrl, opts) => screenProxy(proxyUrl, opts),
  closeDispatcher: defaultCloseDispatcher,
  now: () => Date.now(),
};

/** Test seam: swap the I/O layer (pools repo / screener / clock). */
export function configureWorkingSet(next = {}) {
  deps = { ...deps, ...next };
}

export function resetWorkingSetForTests() {
  entries.clear();
  leases.clear();
  lastPickByProvider.clear();
  leaseSeq = 0;
  enabled = false;
  looping = false;
  if (timer) clearTimeout(timer);
  timer = null;
  deps = {
    getAutoPools: () => getProxyPools({ origin: "auto" }),
    deletePool: (id) => deleteProxyPool(id),
    screen: (proxyUrl, opts) => screenProxy(proxyUrl, opts),
    closeDispatcher: defaultCloseDispatcher,
    now: () => Date.now(),
  };
}

// ─── pure cores (no I/O, unit-tested directly) ─────────────────────────────

/**
 * Elastic working-set target (§5.1): demand-driven, not a fixed number.
 * ceil(inflight / perIP) × diversity, clamped to [FLOOR, CEILING].
 */
export function targetSize(inflight, cfg = WORKING_SET) {
  const demand = Math.ceil(Math.max(0, inflight) / cfg.PER_IP_CONCURRENCY) * cfg.DIVERSITY;
  return Math.min(cfg.CEILING, Math.max(cfg.FLOOR, demand));
}

/** Reservoir budget for the DB rows: working set × 3–5 (§15), capped (§5). */
export function reservoirCap(target, cfg = WORKING_SET) {
  return Math.min(cfg.RESERVOIR_CAP, Math.max(cfg.FLOOR * 3, target * 4));
}

/** Servable = verified alive, inside TTL, not on cooldown. */
export function isServable(entry, now) {
  return !!entry
    && entry.state === "alive"
    && (entry.expiresAt || 0) > now
    && !((entry.cooldownUntil || 0) > now);
}

function matchesProvider(entry, providerId) {
  if (!providerId) return true;
  const use = entry.usableFor;
  // No per-provider verdict recorded (legacy row) → it passed the admission probe.
  if (!Array.isArray(use) || use.length === 0) return true;
  return use.includes(providerId);
}

/**
 * Load-aware picker (§5.2): least in-flight, soft per-IP cap, skip recently used.
 * Deterministic (no RNG) so behaviour is testable; spreading comes from the
 * in-flight ranking plus MIN_PICK_GAP_MS.
 */
export function pickEntry(candidates, { now, providerId = null, type = null, cfg = WORKING_SET } = {}) {
  const eligible = (candidates || []).filter(
    (e) => isServable(e, now)
      && (!type || !e.type || e.type === type)
      && matchesProvider(e, providerId)
  );
  if (eligible.length === 0) return null;

  // Soft cap: honour it while any entry is under it, otherwise pick the least loaded
  // (a working set smaller than demand must still serve — never starve the request).
  const underCap = eligible.filter((e) => (e.inflight || 0) < cfg.PER_IP_CONCURRENCY);
  const pool = underCap.length > 0 ? underCap : eligible;

  const rested = pool.filter((e) => now - (e.lastPickedAt || 0) >= cfg.MIN_PICK_GAP_MS);
  const from = rested.length > 0 ? rested : pool;

  from.sort(
    (a, b) => (a.inflight || 0) - (b.inflight || 0)
      || (a.lastPickedAt || 0) - (b.lastPickedAt || 0)
      || String(a.id).localeCompare(String(b.id))
  );
  return from[0];
}

/**
 * Hysteresis / circuit breaker (§6): a success clears the streak; a failure moves
 * the entry to cooldown (≥ COOLDOWN_FAILS) and only to dead at DEAD_FAILS.
 */
export function applyOutcome(entry, { ok, now, cfg = WORKING_SET } = {}) {
  if (!entry) return entry;
  if (ok) {
    entry.failStreak = 0;
    entry.cooldownUntil = 0;
    entry.state = "alive";
    entry.expiresAt = now + cfg.TTL_MS;
    entry.verifiedAt = new Date(now).toISOString();
    return entry;
  }
  entry.failStreak = (entry.failStreak || 0) + 1;
  if (entry.failStreak >= cfg.DEAD_FAILS) {
    entry.state = "dead";
    entry.expiresAt = 0;
  } else if (entry.failStreak >= cfg.COOLDOWN_FAILS) {
    entry.cooldownUntil = now + cfg.COOLDOWN_MS;
  } else {
    // A single blip must not make the entry unusable — shorten its life instead
    // so it is re-verified early in the staggered queue (§7 false-DEAD controls).
    entry.expiresAt = Math.min(entry.expiresAt || Infinity, now + cfg.TTL_MS / 2);
  }
  return entry;
}

/**
 * Eviction order for an over-cap reservoir: dead/cooldown-proxy rows first, then
 * oldest-created (§8, §10 orphan handling).
 */
export function pickEvictions(pools, { cap, worstIds = [] } = {}) {
  const list = Array.isArray(pools) ? pools : [];
  if (list.length <= cap || cap <= 0) return [];
  const worst = new Set(worstIds);
  const ranked = [...list].sort((a, b) => {
    const aw = worst.has(a.id) ? 0 : 1;
    const bw = worst.has(b.id) ? 0 : 1;
    if (aw !== bw) return aw - bw;
    return new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime();
  });
  return ranked.slice(0, list.length - cap).map((p) => p.id);
}

// ─── registry ─────────────────────────────────────────────────────────────

function upsert(id, { proxyUrl, type, usableFor, latencyMs, sourceId, state = "unverified", now = deps.now() }) {
  const prev = entries.get(id);
  const entry = {
    id,
    proxyUrl,
    type: type || prev?.type || "http",
    usableFor: Array.isArray(usableFor) ? usableFor : (prev?.usableFor || null),
    latencyMs: Number.isFinite(latencyMs) ? latencyMs : (prev?.latencyMs ?? null),
    sourceId: sourceId ?? prev?.sourceId ?? null,
    state,
    verifiedAt: prev?.verifiedAt || null,
    expiresAt: prev?.expiresAt || 0,
    failStreak: prev?.failStreak || 0,
    cooldownUntil: prev?.cooldownUntil || 0,
    inflight: prev?.inflight || 0,
    lastPickedAt: prev?.lastPickedAt || 0,
  };
  if (state === "alive") {
    entry.state = "alive";
    entry.failStreak = 0;
    entry.cooldownUntil = 0;
    entry.verifiedAt = new Date(now).toISOString();
    entry.expiresAt = now + WORKING_SET.TTL_MS;
  }
  entries.set(id, entry);
  return entry;
}

/**
 * Register a verified proxy (screen-on-admit, §2.3). No-op while the working set
 * is off, so a kill-switched instance does not accumulate state.
 */
export function addVerifiedEntry({ id, proxyUrl, type, usableFor = null, latencyMs = null, sourceId = null, now = deps.now() }) {
  if (!enabled || !id || !proxyUrl) return null;
  return upsert(id, { proxyUrl, type, usableFor, latencyMs, sourceId, state: "alive", now });
}

/** Register a known-but-unverified candidate (reservoir hydrate / warmup). */
export function addCandidate({ id, proxyUrl, type, usableFor = null, latencyMs = null, sourceId = null, now = deps.now() }) {
  if (!id || !proxyUrl) return null;
  const existing = entries.get(id);
  if (existing) return existing;
  return upsert(id, { proxyUrl, type, usableFor, latencyMs, sourceId, state: "unverified", now });
}

export function isWorkingSetEnabled() {
  return enabled;
}

/** Get the tri-state auto-sourcing mode (true/false/null). */
export function getAutoSourcingMode() {
  return autoSourcingMode;
}

/** Set the tri-state auto-sourcing mode. Called at boot and by the toggle API. */
export function setAutoSourcingMode(mode) {
  // Accept only true, false, or null (anything else → null).
  if (mode !== true && mode !== false) mode = null;
  if (mode === autoSourcingMode) return autoSourcingMode;
  autoSourcingMode = mode;
  logProxyEvent({
    level: "info",
    code: mode === true ? "TOGGLE_ON" : (mode === false ? "TOGGLE_OFF" : "MODE_RESET"),
    scope: "auto-sourcing",
    message: mode === true
      ? "auto proxy sourcing enabled (working-set path)"
      : (mode === false ? "auto proxy sourcing disabled (kill switch)" : "auto proxy sourcing reset to legacy mode"),
  });
  return autoSourcingMode;
}

export function clearWorkingSet() {
  entries.clear();
  leases.clear();
  lastPickByProvider.clear();
}

/** Kill switch (§12): OFF clears the working set; requests fall back / fail (strict). */
export function setWorkingSetEnabled(next) {
  const on = next === true;
  if (on === enabled) return enabled;
  enabled = on;
  if (!on) {
    looping = false;
    clearWorkingSet();
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }  logProxyEvent({
    level: "info",
    code: on ? "TOGGLE_ON" : "TOGGLE_OFF",
    scope: "working-set",
    message: on ? "auto proxy pool enabled" : "auto proxy pool disabled — working set cleared",
  });
  return enabled;
}

/**
 * Pick a servable entry and hold a lease on it (in-flight accounting, §5.2).
 * Returns null when disabled or when nothing is verified — callers must then
 * fall back rather than serve an unverified proxy.
 *
 * If MULTI_PROCESS_LEASE=1, also attempts an atomic DB lease so another
 * process doesn't pick the same egress IP simultaneously.
 */
export async function selectEntry({ providerId = null, type = null, now = deps.now() } = {}) {
  if (!enabled) return null;
  sweepLeases(now);
  const all = [...entries.values()];
  const eligible = all.filter(
    (e) => isServable(e, now)
      && (!type || !e.type || e.type === type)
      && matchesProvider(e, providerId)
  );
  if (eligible.length === 0) return null;

  // Sort by least-in-flight + min-gap, same as pickEntry
  eligible.sort(
    (a, b) => (a.inflight || 0) - (b.inflight || 0)
      || (a.lastPickedAt || 0) - (b.lastPickedAt || 0)
      || String(a.id).localeCompare(String(b.id))
  );

  // Try each candidate in order; if multi-process lease is enabled and fails, skip to next
  const multiProcessEnabled = process.env.MULTI_PROCESS_LEASE === "1";
  for (const entry of eligible) {
    let multiLeaseId = null;
    if (multiProcessEnabled) {
      const multiLease = await tryAcquireLease(entry.id, providerId || "global", WORKING_SET.LEASE_TTL_MS);
      if (!multiLease.acquired) {
        // Another process holds this egress IP; try the next candidate
        continue;
      }
      multiLeaseId = multiLease.leaseId;
    }
    entry.lastPickedAt = now;
    lastPickByProvider.set(providerId || "*", { entryId: entry.id, at: now });

    const leaseId = acquireLease(entry.id, { now });
    return {
      id: entry.id,
      proxyUrl: entry.proxyUrl,
      type: entry.type,
      usableFor: entry.usableFor,
      latencyMs: entry.latencyMs,
      leaseId,
      // Auto-sourced proxies are untrusted: never allow the insecure-TLS fallback.
      strictTls: true,
      // DB lease id for release on completion (only when MULTI_PROCESS_LEASE=1)
      multiLeaseId,
    };
  }
  // All candidates were held by other processes
  return null;
}

export function acquireLease(entryId, { now = deps.now(), ttlMs = WORKING_SET.LEASE_TTL_MS } = {}) {
  const entry = entries.get(entryId);
  if (!entry) return null;
  entry.inflight = (entry.inflight || 0) + 1;
  const leaseId = `l${(leaseSeq += 1)}`;
  leases.set(leaseId, { entryId, expiresAt: now + ttlMs });
  return leaseId;
}

/** Release an in-flight slot. Idempotent (unknown/expired lease → false). */
export function releaseLease(leaseId, multiLeaseId = null) {
  if (!leaseId) return false;
  const lease = leases.get(leaseId);
  if (!lease) return false;
  leases.delete(leaseId);
  const entry = entries.get(lease.entryId);
  if (entry) entry.inflight = Math.max(0, (entry.inflight || 0) - 1);
  if (multiLeaseId) releaseMultiProcessLease(multiLeaseId);
  return true;
}

/** Drop leases that were never released (caller error or a lost response). */
export function sweepLeases(now = deps.now()) {
  let swept = 0;
  for (const [leaseId, lease] of [...leases]) {
    if (lease.expiresAt > now) continue;
    // Get the lease object before deleting, so we can decrement the entry's inflight counter
    const leaseData = lease;
    leases.delete(leaseId);
    const entry = entries.get(leaseData.entryId);
    if (entry) entry.inflight = Math.max(0, (entry.inflight || 0) - 1);
    swept += 1;
  }
  return swept;
}

/**
 * Feed a real request outcome back (§6). A 429 after rotating means "this egress
 * IP is burned" → the entry goes on cooldown (2) and dies at 4.
 */
export function reportEgressFailure({ providerId = null, now = deps.now() } = {}) {
  if (!enabled) return null;
  const last = lastPickByProvider.get(providerId || "*") || lastPickByProvider.get("*");
  const entry = last ? entries.get(last.entryId) : null;
  if (!entry) return null;
  applyOutcome(entry, { ok: false, now });
  logProxyEvent({
    level: entry.state === "dead" ? "error" : "warn",
    code: entry.state === "dead" ? "PROXY_DEAD" : "PROXY_COOLDOWN",
    scope: providerId || null,
    message: `${maskProxyHost(entry.proxyUrl)} fail ×${entry.failStreak} → ${entry.state}`,
    now,
  });
  return entry;
}

export function reportEntryOutcome(entryId, { ok, now = deps.now() } = {}) {
  const entry = entries.get(entryId);
  if (!entry) return null;
  return applyOutcome(entry, { ok: ok === true, now });
}

// ─── background work ──────────────────────────────────────────────────────

/**
 * One maintenance tick: hydrate candidates from the reservoir, re-verify within a
 * probe budget (staggered, §5.3), evict dead entries, cap the reservoir, and log
 * supply degradation. Never throws.
 *
 * @param {{now?: number, probe?: Function, cfg?: object}} [opts] — injectable for tests.
 */
export async function runWorkingSetTick(opts = {}) {
  const now = typeof opts.now === "number" ? opts.now : deps.now();
  const cfg = { ...WORKING_SET, ...(opts.cfg || {}) };
  const screen = opts.probe || deps.screen;
  if (!enabled) return { skipped: true };

  const summary = { evicted: 0, hydrated: 0, probed: 0, verified: 0, trimmed: 0, servable: 0, target: 0 };

  // 1. Evict dead entries (and their DB row + cached dispatcher, §8.7).
  for (const [id, entry] of [...entries]) {
    if (entry.state !== "dead") continue;
    entries.delete(id);
    for (const [leaseId, lease] of [...leases]) {
      if (lease.entryId === id) leases.delete(leaseId);
    }
    summary.evicted += 1;
    try {
      await deps.deletePool(id);
    } catch {
      // row already gone / DB unavailable — the entry stays out of the working set
    }
    Promise.resolve(deps.closeDispatcher?.(entry.proxyUrl)).catch(() => {});
  }

  // 2. Hydrate known auto rows as *candidates* (never served before verification).
  let pools = [];
  try {
    pools = (await deps.getAutoPools()) || [];
  } catch {
    pools = [];
  }
  for (const pool of pools) {
    if (!pool?.proxyUrl) continue;
    if (entries.has(pool.id)) continue;
    addCandidate({
      id: pool.id,
      proxyUrl: pool.proxyUrl,
      type: pool.type,
      usableFor: pool.usableFor || null,
      latencyMs: pool.latencyMs ?? null,
      sourceId: pool.sourceId || null,
      now,
    });
    summary.hydrated += 1;
  }

  // 3. Staggered re-verify within budget (supply low → spend the full budget).
  const all = [...entries.values()];
  const servableBefore = all.filter((e) => isServable(e, now));
  const inflight = all.reduce((n, e) => n + (e.inflight || 0), 0);
  const target = targetSize(inflight, cfg);
  const refillFloor = Math.max(1, Math.ceil(target * cfg.REFILL_FLOOR_RATIO));
  const budget = servableBefore.length < refillFloor
    ? cfg.PROBE_BUDGET_PER_TICK
    : cfg.REFILL_BUDGET_PER_TICK;

  const needing = all
    .filter((e) => e.state === "unverified" || e.expiresAt <= now)
    .sort((a, b) => (a.expiresAt || 0) - (b.expiresAt || 0));

  for (const entry of needing) {
    if (summary.probed >= budget) break;
    summary.probed += 1;
    let verdict = null;
    try {
      verdict = await screen(entry.proxyUrl, { providers: entry.usableFor || undefined });
    } catch {
      verdict = { ok: false };
    }
    if (verdict?.ok) {
      if (Array.isArray(verdict.usableFor) && verdict.usableFor.length) entry.usableFor = verdict.usableFor;
      if (Number.isFinite(verdict.latencyMs)) entry.latencyMs = verdict.latencyMs;
      applyOutcome(entry, { ok: true, now });
      summary.verified += 1;
    } else {
      applyOutcome(entry, { ok: false, now });
    }
  }

  // 4. Cap the reservoir: evict worst-first, never below the working-set floor.
  const cap = reservoirCap(target, cfg);
  const worstIds = all.filter((e) => e.state === "dead" || (e.cooldownUntil || 0) > now).map((e) => e.id);
  const victims = pickEvictions(pools, { cap, worstIds });
  for (const id of victims) {
    const entry = entries.get(id);
    if (entry && isServable(entry, now)) continue; // keep verified-live rows
    entries.delete(id);
    summary.trimmed += 1;
    if (entry?.proxyUrl) Promise.resolve(deps.closeDispatcher?.(entry.proxyUrl)).catch(() => {});
    try {
      await deps.deletePool(id);
    } catch {
      // ignore
    }
  }

  // 5. Supply signal (§12.1): only state changes, deduped by the ring buffer.
  const servable = [...entries.values()].filter((e) => isServable(e, now));
  summary.servable = servable.length;
  summary.target = target;
  if (servable.length === 0) {
    logProxyEvent({ level: "warn", code: "SUPPLY_EMPTY", scope: "working-set", message: "no verified proxy — requests fall back to direct", now });
  } else if (servable.length < refillFloor) {
    logProxyEvent({ level: "warn", code: "SUPPLY_LOW", scope: "working-set", message: `live ${servable.length}/${target} (floor ${refillFloor})`, now });
  }

  // 6. Sweep expired multi-process leases (P4 hardening, §4).
  if (process.env.MULTI_PROCESS_LEASE === "1") {
    try {
      const removed = await sweepMultiProcessLeases();
      if (removed) summary.multiLeasesSwept = removed;
    } catch {
      // best effort
    }
  }

  return summary;
}

/** Warmup boot (§10): fill the working set from the reservoir within seconds. */
export async function warmupFromReservoir(opts = {}) {
  if (!enabled) return { skipped: true };
  // Candidates first, then a tick that verifies within the probe budget; the loop
  // keeps refilling, so requests during warmup fall back instead of going stale.
  return runWorkingSetTick(opts);
}

let looping = false;

export function startWorkingSet() {
  enabled = true;
  if (looping) return;
  looping = true;
  const loop = async () => {
    timer = null;
    try {
      await runWorkingSetTick();
    } catch {
      // a tick must never kill the loop
    }
    if (enabled) timer = setTimeout(loop, WORKING_SET.TICK_MS);
    else looping = false;
  };
  setImmediate(loop);
}

export function stopWorkingSet() {
  looping = false;
  setWorkingSetEnabled(false);
}

/** Numbers for the P3 panel / status API (§12) — no proxy list, no credentials. */
export function getWorkingSetSnapshot(now = deps.now()) {
  const all = [...entries.values()];
  const servable = all.filter((e) => isServable(e, now));
  const latencies = servable.map((e) => e.latencyMs).filter((n) => Number.isFinite(n));
  const inflight = all.reduce((n, e) => n + (e.inflight || 0), 0);
  return {
    enabled,
    servable: servable.length,
    candidates: all.length - servable.length,
    reservoir: all.length,
    inflight,
    activeLeases: leases.size,
    target: targetSize(inflight),
    avgLatencyMs: latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null,
    providers: servable.reduce((acc, e) => {
      for (const p of e.usableFor || []) acc[p] = (acc[p] || 0) + 1;
      return acc;
    }, {}),
  };
}

export const __test__ = {
  entries,
  leases,
  lastPickByProvider,
  maskProxyHost,
};
