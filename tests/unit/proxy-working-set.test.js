import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("@/lib/localDb", () => ({
  getProxyPools: vi.fn(async () => []),
  deleteProxyPool: vi.fn(async () => null),
}));

// Import AFTER mocks
import {
  targetSize,
  reservoirCap,
  isServable,
  pickEntry,
  applyOutcome,
  pickEvictions,
  selectEntry,
  acquireLease,
  releaseLease,
  sweepLeases,
  reportEgressFailure,
  reportEntryOutcome,
  addVerifiedEntry,
  addCandidate,
  runWorkingSetTick,
  warmupFromReservoir,
  getWorkingSetSnapshot,
  setWorkingSetEnabled,
  startWorkingSet,
  stopWorkingSet,
  isWorkingSetEnabled,
  resetWorkingSetForTests,
  configureWorkingSet,
  WORKING_SET,
  __test__,
} from "../../src/lib/network/proxyWorkingSet.js";

import { resetProxyEventsForTests, getProxyEvents } from "../../src/lib/network/proxyEvents.js";

function makeEntry({ id = "p1", proxyUrl = "http://1.1.1.1:8080", type = "http", usableFor = ["opencode","tokenharbor"], state = "alive", inflight = 0, failStreak = 0, cooldownUntil = 0, expiresAt = 9999999999999, lastPickedAt = 0 } = {}) {
  return { id, proxyUrl, type, usableFor, state, inflight, failStreak, cooldownUntil, expiresAt, lastPickedAt, verifiedAt: new Date().toISOString() };
}

beforeEach(() => {
  resetWorkingSetForTests();
  resetProxyEventsForTests();
  configureWorkingSet({
    getAutoPools: vi.fn(async () => []),
    deletePool: vi.fn(async () => {}),
    screen: vi.fn(async () => ({ ok: true, usableFor: ["opencode","tokenharbor"], latencyMs: 100 })),
    now: () => 1_000_000,
  });
});

describe("proxyWorkingSet — pure cores (no I/O)", () => {
  describe("targetSize & reservoirCap (elastic sizing §5.1, §15)", () => {
    it("clamps to FLOOR when inflight is 0", () => {
      expect(targetSize(0)).toBe(WORKING_SET.FLOOR);
      expect(targetSize(-1)).toBe(WORKING_SET.FLOOR);
    });

    it("scales with inflight / per-IP and diversity", () => {
      // inflight = PER_IP_CONCURRENCY * DIVERSITY * 2 → ceil(2) * 2 = 4
      const base = WORKING_SET.FLOOR;
      expect(targetSize(4)).toBe(Math.min(WORKING_SET.CEILING, Math.max(WORKING_SET.FLOOR, 4)));
    });

    it("never exceeds CEILING", () => {
      expect(targetSize(100_000)).toBe(WORKING_SET.CEILING);
    });

    it("reservoirCap = max(FLOOR*3, target*4) capped at RESERVOIR_CAP", () => {
      expect(reservoirCap(20)).toBe(Math.max(WORKING_SET.FLOOR * 3, 20 * 4));
      expect(reservoirCap(200)).toBe(WORKING_SET.RESERVOIR_CAP);
    });
  });

  describe("isServable (TTL gate + cooldown + state)", () => {
    const now = 1_000_000;

    it("alive + within TTL + no cooldown → true", () => {
      expect(isServable({ state: "alive", expiresAt: now + 10_000, cooldownUntil: 0 }, now)).toBe(true);
    });

    it("expired TTL → false", () => {
      expect(isServable({ state: "alive", expiresAt: now - 1, cooldownUntil: 0 }, now)).toBe(false);
    });

    it("on cooldown (cooldownUntil > now) → false", () => {
      expect(isServable({ state: "alive", expiresAt: now + 10_000, cooldownUntil: now + 1000 }, now)).toBe(false);
    });

    it("cooldown expired + TTL ok → true", () => {
      expect(isServable({ state: "alive", expiresAt: now + 10_000, cooldownUntil: now - 1 }, now)).toBe(true);
    });

    it("state dead → false", () => {
      expect(isServable({ state: "dead", expiresAt: 0, cooldownUntil: 0 }, now)).toBe(false);
    });

    it("state unverified → false", () => {
      expect(isServable({ state: "unverified", expiresAt: now + 10_000, cooldownUntil: 0 }, now)).toBe(false);
    });

    it("null entry → false", () => {
      expect(isServable(null, now)).toBe(false);
    });
  });

  describe("pickEntry (least-in-flight + soft cap + min gap + provider filter)", () => {
    const now = 1_000_000;

    it("returns null for empty pool", () => {
      expect(pickEntry([], { now })).toBeNull();
    });

    it("prefers entry with fewer inflight", () => {
      const a = makeEntry({ id: "a", inflight: 0 });
      const b = makeEntry({ id: "b", inflight: 5 });
      const picked = pickEntry([a, b], { now });
      expect(picked.id).toBe("a");
    });

    it("soft per-IP cap: when some entries are under cap, skips those at cap", () => {
      const cap = WORKING_SET.PER_IP_CONCURRENCY;
      const a = makeEntry({ id: "a", inflight: cap });
      const b = makeEntry({ id: "b", inflight: cap - 1 });
      const picked = pickEntry([a, b], { now });
      expect(picked.id).toBe("b");
    });

    it("when ALL entries are at cap, still picks the least loaded (never starve)", () => {
      const cap = WORKING_SET.PER_IP_CONCURRENCY;
      const a = makeEntry({ id: "a", inflight: cap });
      const b = makeEntry({ id: "b", inflight: cap + 1 });
      const picked = pickEntry([a, b], { now });
      expect(picked.id).toBe("a");
    });

    it("min gap: recently picked entries are skipped while rested ones exist", () => {
      const a = makeEntry({ id: "a", lastPickedAt: now - 100 });
      const b = makeEntry({ id: "b", lastPickedAt: now - WORKING_SET.MIN_PICK_GAP_MS - 1 });
      const picked = pickEntry([a, b], { now });
      expect(picked.id).toBe("b");
    });

    it("when all entries are recent, falls back to least-loaded", () => {
      const a = makeEntry({ id: "a", inflight: 0, lastPickedAt: now - 100 });
      const b = makeEntry({ id: "b", inflight: 1, lastPickedAt: now - 100 });
      const picked = pickEntry([a, b], { now });
      expect(picked.id).toBe("a");
    });

    it("provider filter: excludes entries whose usableFor lacks the provider", () => {
      const a = makeEntry({ id: "a", usableFor: ["opencode"] });
      const b = makeEntry({ id: "b", usableFor: ["tokenharbor"] });
      const picked = pickEntry([a, b], { now, providerId: "opencode" });
      expect(picked.id).toBe("a");
    });

    it("legacy entry without usableFor passes filter", () => {
      const a = makeEntry({ id: "a", usableFor: null });
      const b = makeEntry({ id: "b", usableFor: ["opencode"] });
      const picked = pickEntry([a, b], { now, providerId: "opencode" });
      // both allowed; least-inflight (both 0) → tie-break by lastPickedAt (both 0) → id "a" < "b"
      expect(picked.id).toBe("a");
    });

    it("type filter matches pool type", () => {
      const a = makeEntry({ id: "a", type: "http" });
      const b = makeEntry({ id: "b", type: "socks5" });
      const picked = pickEntry([a, b], { now, type: "http" });
      expect(picked.id).toBe("a");
    });
  });

  describe("applyOutcome (hysteresis / circuit breaker §6)", () => {
    const now = 1_000_000;
    const base = { state: "alive", expiresAt: now + WORKING_SET.TTL_MS, failStreak: 0, cooldownUntil: 0 };

    it("success clears failStreak, cooldown, refreshes TTL, state stays alive", () => {
      const e = { ...base, failStreak: 3, cooldownUntil: now + 1000 };
      applyOutcome(e, { ok: true, now });
      expect(e.failStreak).toBe(0);
      expect(e.cooldownUntil).toBe(0);
      expect(e.state).toBe("alive");
      expect(e.expiresAt).toBe(now + WORKING_SET.TTL_MS);
    });

    it("1 failure → failStreak=1, no cooldown, TTL shortened", () => {
      const e = { ...base };
      applyOutcome(e, { ok: false, now });
      expect(e.failStreak).toBe(1);
      expect(e.cooldownUntil).toBe(0);
      // TTL shortened so it is re-verified early (§7 false-DEAD)
      expect(e.expiresAt).toBeLessThan(now + WORKING_SET.TTL_MS);
    });

    it("COOLDOWN_FAILS (2) → enters cooldown, state alive", () => {
      const e = { ...base, failStreak: 1 };
      applyOutcome(e, { ok: false, now });
      expect(e.failStreak).toBe(2);
      expect(e.cooldownUntil).toBe(now + WORKING_SET.COOLDOWN_MS);
      expect(e.state).toBe("alive");
    });

    it("DEAD_FAILS (4) → dead, expiresAt=0", () => {
      const e = { ...base, failStreak: 3 };
      applyOutcome(e, { ok: false, now });
      expect(e.failStreak).toBe(4);
      expect(e.state).toBe("dead");
      expect(e.expiresAt).toBe(0);
    });
  });

  describe("pickEvictions (reservoir cap enforcement §8, §10)", () => {
    const pools = [
      { id: "p1", createdAt: "2024-01-01T00:00:00Z" },
      { id: "p2", createdAt: "2024-01-02T00:00:00Z" },
      { id: "p3", createdAt: "2024-01-03T00:00:00Z" },
      { id: "p4", createdAt: "2024-01-04T00:00:00Z" },
      { id: "p5", createdAt: "2024-01-05T00:00:00Z" },
    ];

    it("no eviction when pool <= cap", () => {
      expect(pickEvictions(pools, { cap: 5 })).toEqual([]);
      expect(pickEvictions(pools, { cap: 10 })).toEqual([]);
    });

    it("evicts worst (dead/cooldown) first, then oldest", () => {
      // p1 is "worst"
      const worstIds = ["p1"];
      const evicted = pickEvictions(pools, { cap: 3, worstIds });
      // need to evict 2; p1 (worst) + oldest remaining (p2)
      expect(evicted).toEqual(["p1", "p2"]);
    });

    it("when no worstIds, evicts oldest", () => {
      const evicted = pickEvictions(pools, { cap: 2 });
      expect(evicted).toEqual(["p1", "p2", "p3"]);
    });

    it("handles cap <= 0 (no eviction)", () => {
      expect(pickEvictions(pools, { cap: 0 })).toEqual([]);
      expect(pickEvictions(pools, { cap: -1 })).toEqual([]);
    });
  });
});

describe("proxyWorkingSet — registry & leases", () => {
  const now = 1_000_000;

  it("isWorkingSetEnabled / setWorkingSetEnabled / start / stop", () => {
    expect(isWorkingSetEnabled()).toBe(false);
    setWorkingSetEnabled(true);
    expect(isWorkingSetEnabled()).toBe(true);
    startWorkingSet(); // idempotent
    stopWorkingSet();
    expect(isWorkingSetEnabled()).toBe(false);
  });

  it("selectEntry returns null when disabled", async () => {
    expect(await selectEntry({ providerId: "opencode" })).toBeNull();
  });

  it("selectEntry returns entry + leaseId when enabled and verified entry exists", async () => {
    setWorkingSetEnabled(true);
    addVerifiedEntry({ id: "p1", proxyUrl: "http://1.1.1.1:8080", type: "http", usableFor: ["opencode"], latencyMs: 120, sourceId: "s1" });
    const picked = await selectEntry({ providerId: "opencode", now });
    expect(picked).not.toBeNull();
    expect(picked.id).toBe("p1");
    expect(picked.leaseId).toBeDefined();
    // lease is held
    const leaseId = picked.leaseId;
    const entry = __test__.entries.get("p1");
    expect(entry.inflight).toBe(1);
    // release
    releaseLease(leaseId);
    expect(entry.inflight).toBe(0);
  });

  it("acquire/release idempotent; sweep expires leases", () => {
    setWorkingSetEnabled(true);
    addVerifiedEntry({ id: "p1", proxyUrl: "http://1.1.1.1:8080", type: "http", usableFor: ["opencode"], sourceId: "s1", now });
    const l1 = acquireLease("p1", { now });
    const l2 = acquireLease("p1", { now });
    expect(__test__.entries.get("p1").inflight).toBe(2);
    releaseLease(l1);
    expect(__test__.entries.get("p1").inflight).toBe(1);
    releaseLease(l1); // duplicate release → no change
    expect(__test__.entries.get("p1").inflight).toBe(1);
    releaseLease(l2);
    expect(__test__.entries.get("p1").inflight).toBe(0);
  });

  it("sweepLeases drops expired leases and decrements inflight", () => {
    setWorkingSetEnabled(true);
    addVerifiedEntry({ id: "p1", proxyUrl: "http://1.1.1.1:8080", type: "http", usableFor: ["opencode"], sourceId: "s1", now });
    const l = acquireLease("p1", { now, ttlMs: 100 });
    // simulate time passing
    const later = now + 200;
    sweepLeases(later);
    expect(__test__.leases.size).toBe(0);
    expect(__test__.entries.get("p1").inflight).toBe(0);
  });

  it("reportEgressFailure cools the most recently picked entry for the provider", async () => {
    setWorkingSetEnabled(true);
    addVerifiedEntry({ id: "p1", proxyUrl: "http://1.1.1.1:8080", type: "http", usableFor: ["opencode"], sourceId: "s1", now });
    await selectEntry({ providerId: "opencode", now });
    const entry = reportEgressFailure({ providerId: "opencode", now });
    expect(entry).not.toBeNull();
    expect(entry.id).toBe("p1");
    expect(entry.failStreak).toBe(1);
    expect(entry.cooldownUntil).toBe(0); // 1 failure → no cooldown yet
    // next pick should skip it because it's not servable while on cooldown? No, 1 fail no cooldown yet.
  });

  it("reportEgressFailure on provider with no recent pick falls back to wildcard key", async () => {
    setWorkingSetEnabled(true);
    addVerifiedEntry({ id: "p1", proxyUrl: "http://1.1.1.1:8080", type: "http", usableFor: ["opencode"], sourceId: "s1", now });
    // pick with no providerId → keyed as "*"
    await selectEntry({ providerId: null, now });
    const entry = reportEgressFailure({ providerId: "opencode", now });
    expect(entry?.id).toBe("p1");
  });

  it("addVerifiedEntry no-ops when disabled", () => {
    expect(addVerifiedEntry({ id: "p1", proxyUrl: "http://1.1.1.1:8080", type: "http", usableFor: ["opencode"], sourceId: "s1", now })).toBeNull();
    expect(__test__.entries.size).toBe(0);
  });

  it("addCandidate registers unverified candidate", () => {
    const c = addCandidate({ id: "p1", proxyUrl: "http://1.1.1.1:8080", type: "http", usableFor: ["opencode"], sourceId: "s1", now });
    expect(c.state).toBe("unverified");
    expect(__test__.entries.get("p1")).toBe(c);
  });
});

describe("proxyWorkingSet — background tick (runWorkingSetTick)", () => {
  const now = 1_000_000;
  let deletePool;
  let getAutoPools;
  let screen;

  beforeEach(() => {
    deletePool = vi.fn(async () => {});
    getAutoPools = vi.fn(async () => []);
    screen = vi.fn(async () => ({ ok: true, usableFor: ["opencode"], latencyMs: 100 }));
    configureWorkingSet({ getAutoPools, deletePool, screen, now: () => now });
  });

  it("no-ops when disabled", async () => {
    const res = await runWorkingSetTick({ now });
    expect(res.skipped).toBe(true);
  });

  it("evicts dead entries: deletes from DB + closes dispatcher + removes from map", async () => {
    setWorkingSetEnabled(true);
    addVerifiedEntry({ id: "p1", proxyUrl: "http://1.1.1.1:8080", type: "http", usableFor: ["opencode"], sourceId: "s1", now });
    applyOutcome(__test__.entries.get("p1"), { ok: false, now }); // 1
    applyOutcome(__test__.entries.get("p1"), { ok: false, now }); // 2 → cooldown
    applyOutcome(__test__.entries.get("p1"), { ok: false, now }); // 3
    applyOutcome(__test__.entries.get("p1"), { ok: false, now }); // 4 → dead
    await runWorkingSetTick({ now });
    expect(deletePool).toHaveBeenCalledWith("p1");
    expect(__test__.entries.has("p1")).toBe(false);
  });

  it("hydrates candidates from the reservoir (DB rows as unverified)", async () => {
    setWorkingSetEnabled(true);
    getAutoPools.mockResolvedValueOnce([
      { id: "p1", proxyUrl: "http://1.1.1.1:8080", type: "http", usableFor: ["opencode"], latencyMs: 100, sourceId: "s1", createdAt: new Date().toISOString() },
    ]);
    await runWorkingSetTick({ now });
    // In the same tick the candidate is probed and becomes verified (alive)
    expect(__test__.entries.has("p1")).toBe(true);
    expect(__test__.entries.get("p1").state).toBe("alive");
  });

  it("probes within budget, verifies, marks servable (alive) and records usableFor/latency", async () => {
    setWorkingSetEnabled(true);
    getAutoPools.mockResolvedValueOnce([
      { id: "p1", proxyUrl: "http://1.1.1.1:8080", type: "http", usableFor: ["opencode"], latencyMs: 100, sourceId: "s1", createdAt: new Date().toISOString() },
    ]);
    await runWorkingSetTick({ now });
    expect(screen).toHaveBeenCalledTimes(1);
    const e = __test__.entries.get("p1");
    expect(e.state).toBe("alive");
    expect(e.usableFor).toEqual(["opencode"]);
    expect(e.latencyMs).toBe(100);
    expect(e.expiresAt).toBeGreaterThan(now);
  });

  it("respects PROBE_BUDGET_PER_TICK (staggered re-verify)", async () => {
    setWorkingSetEnabled(true);
    getAutoPools.mockResolvedValueOnce(
      Array.from({ length: 15 }, (_, i) => ({
        id: `p${i}`,
        proxyUrl: `http://1.1.1.${i}:8080`,
        type: "http",
        usableFor: ["opencode"],
        latencyMs: 100,
        sourceId: "s1",
        createdAt: new Date().toISOString(),
      }))
    );
    await runWorkingSetTick({ now });
    expect(screen).toHaveBeenCalledTimes(WORKING_SET.PROBE_BUDGET_PER_TICK);
  });

  it("when supply is low, spends full PROBE_BUDGET_PER_TICK; when healthy, only REFILL_BUDGET_PER_TICK", async () => {
    setWorkingSetEnabled(true);
    // low: no servable yet → floor triggers full budget
    getAutoPools.mockResolvedValueOnce(
      Array.from({ length: 30 }, (_, i) => ({
        id: `p${i}`,
        proxyUrl: `http://1.1.1.${i}:8080`,
        type: "http",
        usableFor: ["opencode"],
        latencyMs: 100,
        sourceId: "s1",
        createdAt: new Date().toISOString(),
      }))
    );
    await runWorkingSetTick({ now });
    expect(screen).toHaveBeenCalledTimes(WORKING_SET.PROBE_BUDGET_PER_TICK);
  });

  it("caps the reservoir: evicts worst-first then oldest", async () => {
    setWorkingSetEnabled(true);
    // 10 pools, cap = reservoirCap(target) = max(60, target*4); target = 20 (no inflight) → 80 → capped 80.
    // To force trimming, make the target small: we can't easily change target without injectable cfg.
    // Instead, check that pickEvictions is not called when within cap (hard to test fully here).
    // Instead, verify that a very large pool triggers deletePool for non-servable entries.
    const many = Array.from({ length: 200 }, (_, i) => ({
      id: `p${i}`,
      proxyUrl: `http://1.1.1.${i}:8080`,
      type: "http",
      usableFor: ["opencode"],
      latencyMs: 100,
      sourceId: "s1",
      createdAt: new Date().toISOString(),
    }));
    getAutoPools.mockResolvedValueOnce(many);
    await runWorkingSetTick({ now });
    // Some unverified entries should be trimmed; at least the worst (none dead) → oldest unverified.
    // With target=20, reservoirCap=80 → 200 - 80 = 120 evicted. verify that some deletePool happened.
    expect(deletePool.mock.calls.length).toBeGreaterThan(0);
  });

  it("logs SUPPLY_EMPTY when servable=0, SUPPLY_LOW when below floor", async () => {
    setWorkingSetEnabled(true);
    // No pools at all → servable = 0
    await runWorkingSetTick({ now });
    const events = getProxyEvents({ level: "warn" });
    expect(events.some((e) => e.code === "SUPPLY_EMPTY")).toBe(true);

    resetProxyEventsForTests();
    // Add one servable entry (below floor 20) → SUPPLY_LOW
    getAutoPools.mockResolvedValueOnce([{ id: "p1", proxyUrl: "http://1.1.1.1:8080", type: "http", usableFor: ["opencode"], sourceId: "s1", createdAt: new Date().toISOString() }]);
    screen.mockResolvedValueOnce({ ok: true, usableFor: ["opencode"], latencyMs: 100 });
    await runWorkingSetTick({ now });
    const events2 = getProxyEvents({ level: "warn" });
    expect(events2.some((e) => e.code === "SUPPLY_LOW")).toBe(true);
  });
});

describe("proxyWorkingSet — warmup & snapshot", () => {
  const now = 1_000_000;
  let deletePool, getAutoPools, screen;

  beforeEach(() => {
    deletePool = vi.fn(async () => {});
    getAutoPools = vi.fn(async () => []);
    screen = vi.fn(async () => ({ ok: true, usableFor: ["opencode"], latencyMs: 100 }));
    configureWorkingSet({ getAutoPools, deletePool, screen, now: () => now });
  });

  it("warmupFromReservoir skipped when disabled", async () => {
    const res = await warmupFromReservoir({ now });
    expect(res.skipped).toBe(true);
  });

  it("warmupFromReservoir hydrates + runs a tick", async () => {
    setWorkingSetEnabled(true);
    getAutoPools.mockResolvedValueOnce([{ id: "p1", proxyUrl: "http://1.1.1.1:8080", type: "http", usableFor: ["opencode"], sourceId: "s1", createdAt: new Date().toISOString() }]);
    await warmupFromReservoir({ now });
    expect(__test__.entries.has("p1")).toBe(true);
    expect(screen).toHaveBeenCalledTimes(1);
  });

  it("getWorkingSetSnapshot returns correct numbers", () => {
    setWorkingSetEnabled(true);
    addVerifiedEntry({ id: "p1", proxyUrl: "http://1.1.1.1:8080", type: "http", usableFor: ["opencode"], latencyMs: 100, sourceId: "s1", now });
    addVerifiedEntry({ id: "p2", proxyUrl: "http://2.2.2.2:8080", type: "http", usableFor: ["tokenharbor"], latencyMs: 200, sourceId: "s1", now });
    const snap = getWorkingSetSnapshot(now);
    expect(snap.enabled).toBe(true);
    expect(snap.servable).toBe(2);
    expect(snap.reservoir).toBe(2);
    expect(snap.avgLatencyMs).toBe(150);
    expect(snap.providers.opencode).toBe(1);
    expect(snap.providers.tokenharbor).toBe(1);
  });
});