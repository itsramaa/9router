import { describe, expect, it, beforeEach, vi } from "vitest";

const localDbMocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getProviderConnectionById: vi.fn(),
  getSettings: vi.fn(),
  updateProviderConnection: vi.fn(),
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
}));

const connectionProxyMocks = vi.hoisted(() => ({
  resolveConnectionProxyConfig: vi.fn(),
  pickProxyPoolId: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: localDbMocks.getProviderConnections,
  getProviderConnectionById: localDbMocks.getProviderConnectionById,
  getSettings: localDbMocks.getSettings,
  updateProviderConnection: localDbMocks.updateProviderConnection,
  getProxyPools: localDbMocks.getProxyPools,
  validateApiKey: localDbMocks.validateApiKey,
}));

vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: connectionProxyMocks.resolveConnectionProxyConfig,
  pickProxyPoolId: connectionProxyMocks.pickProxyPoolId,
}));

vi.mock("@/sse/utils/logger.js", () => ({
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
  maskKey: (k) => k,
}));

import {
  markAccountUnavailable,
  getProviderCredentials,
  clearAccountError,
} from "@/sse/services/auth.js";
import { RETRY_AFTER_JITTER_MS } from "open-sse/config/errorConfig.js";

// Simulated "clobbered" DB row: the account-level lock was wiped by a
// testStatus:"active" write elsewhere, so isModelLockActive(DB) says free.
// Only the in-memory lock cache in auth.js still excludes it.
function clobberedConn(id, proxyPoolId = null) {
  const psd = { baseUrl: "https://tokenharbor.ai/v1" };
  if (proxyPoolId) psd.proxyPoolId = proxyPoolId;
  return {
    id,
    name: `acc-${id}-tokenharbor`,
    provider: "tokenharbor",
    providerSpecificData: psd,
    backoffLevel: 0,
  };
}

function setupConns(conns) {
  localDbMocks.getProviderConnections.mockResolvedValue(conns);
  localDbMocks.updateProviderConnection.mockResolvedValue(undefined);
}

beforeEach(() => {
  vi.clearAllMocks();
  localDbMocks.getProviderConnectionById.mockResolvedValue(null);
  localDbMocks.getSettings.mockResolvedValue({});
  localDbMocks.getProxyPools.mockResolvedValue([]);
  connectionProxyMocks.resolveConnectionProxyConfig.mockImplementation(async (psd = {}) => ({
    source: psd?.proxyPoolId ? "pool" : "none",
    proxyPoolId: psd?.proxyPoolId || null,
    proxyPool: null,
    connectionProxyEnabled: false,
    connectionProxyUrl: "",
    connectionNoProxy: "",
    strictProxy: false,
    strictTls: false,
    vercelRelayUrl: "",
  }));
});

describe("in-memory lock cache — a locked account is never called again", () => {
  it("excludes the account even when the DB row lost its modelLock field", async () => {
    const conn = clobberedConn("th-a");
    setupConns([conn]);

    // 429 → DB lock + in-memory cache lock.
    await markAccountUnavailable(
      "th-a", 429,
      "Rate limit reached. You can send your next request in 46 s.",
      "tokenharbor", "deepseek-v4.1-flash:free",
    );

    // DB row now has no lock (clobbered / WAL lag). The cache still excludes it.
    setupConns([clobberedConn("th-a")]);
    const result = await getProviderCredentials("tokenharbor", new Set(), "deepseek-v4.1-flash:free");

    expect(result === null || result.allRateLimited).toBe(true);
  });

  it("routes around a locked direct account to a proxied one", async () => {
    const direct = clobberedConn("th-b");
    const proxied = clobberedConn("th-b-proxy", "pool-1");
    setupConns([direct, proxied]);

    await markAccountUnavailable(
      "th-b", 429,
      "Rate limit reached. You can send your next request in 46 s.",
      "tokenharbor", "deepseek-v4.1-flash:free",
    );

    setupConns([direct, proxied]);
    const result = await getProviderCredentials("tokenharbor", new Set(), "deepseek-v4.1-flash:free");

    expect(result.connectionId).toBe("th-b-proxy");
  });

  it("re-includes the account after its cache window expires", async () => {
    const conn = clobberedConn("th-c");
    setupConns([conn]);

    await markAccountUnavailable(
      "th-c", 429,
      "Rate limit reached. You can send your next request in 1 s.",
      "tokenharbor", "model-x",
    );

    // Immediately after: still locked.
    setupConns([conn]);
    let result = await getProviderCredentials("tokenharbor", new Set(), "model-x");
    expect(result === null || result.allRateLimited).toBe(true);

    // Past the 1s window: available again.
    await new Promise(r => setTimeout(r, 1200));
    setupConns([conn]);
    result = await getProviderCredentials("tokenharbor", new Set(), "model-x");
    expect(result.connectionId).toBe("th-c");
  });

  it("a success on another model does not re-include the account while modelLock___all is live", async () => {
    const conn = clobberedConn("th-d");
    setupConns([conn]);

    await markAccountUnavailable(
      "th-d", 429,
      "Rate limit reached. You can send your next request in 60 s.",
      "tokenharbor", "model-x",
    );

    // clearAccountError clears a specific model's lock + expired locks; the
    // still-active modelLock___all keeps the account out.
    await clearAccountError("th-d", { _connection: clobberedConn("th-d") }, "other-model");

    setupConns([clobberedConn("th-d")]);
    const result = await getProviderCredentials("tokenharbor", new Set(), "other-model");
    expect(result === null || result.allRateLimited).toBe(true);
  });

  it("shared-network 429 rotates (no lock) — so no account is excluded, none provider-paused", async () => {
    const conn = clobberedConn("th-e");
    setupConns([conn]);

    // shared-network / IP-scoped 429 now ROTATEs the egress IP instead of locking
    // the account → no DB lock, no cache lock written.
    await markAccountUnavailable(
      "th-e", 429,
      "Rate limit reached: many free accounts are sharing this network address. For a stable, high-volume line, email support@tokenharbor.ai.",
      "tokenharbor", "model-x",
    );

    // Neither account is locked, so the first available one (th-e) is served —
    // proving there is no provider-wide pause and no per-account lock either.
    setupConns([clobberedConn("th-e"), clobberedConn("th-e2")]);
    const result = await getProviderCredentials("tokenharbor", new Set(), "model-x");

    expect(result.connectionId).toBe("th-e");
  });
});

describe("retry-after jitter — spreading out all-rate-limited retries", () => {
  it("spreads retryAfter forward only, bounded by RETRY_AFTER_JITTER_MS", async () => {
    // A DB row that carries an active account-wide lock → getProviderCredentials
    // returns allRateLimited with retryAfter computed from that lock.
    const until = new Date(Date.now() + 46000).toISOString();
    const conn = {
      id: "th-jitter",
      name: "acc-th-jitter-tokenharbor",
      provider: "tokenharbor",
      providerSpecificData: { baseUrl: "https://tokenharbor.ai/v1" },
      backoffLevel: 0,
      modelLock___all: until,
    };
    setupConns([conn]);

    const spy = vi.spyOn(Math, "random");
    spy.mockReturnValue(0); // floor(0 * jitter) = 0 → no spread
    const r0 = await getProviderCredentials("tokenharbor", new Set(), "model-x");
    spy.mockReturnValue(0.999); // floor(0.999 * jitter) → near-full spread
    const r1 = await getProviderCredentials("tokenharbor", new Set(), "model-x");
    spy.mockRestore();

    expect(r0.allRateLimited).toBe(true);
    expect(r1.allRateLimited).toBe(true);
    const t0 = new Date(r0.retryAfter).getTime();
    const t1 = new Date(r1.retryAfter).getTime();
    expect(t1).toBeGreaterThanOrEqual(t0);            // forward-only
    expect(t1 - t0).toBeGreaterThan(0);               // a real spread
    expect(t1 - t0).toBeLessThanOrEqual(RETRY_AFTER_JITTER_MS + 1); // bounded
  });
});

describe("per-connection write chain — a clear cannot clobber a just-set lock", () => {
  it("preserves a still-active modelLock___all that a concurrent mark set, even if the snapshot shows it expired", async () => {
    const id = "th-clobber";
    const future = new Date(Date.now() + 46_000).toISOString(); // a concurrent mark just set this
    const past = new Date(Date.now() - 1000).toISOString(); // the per-model lock expired naturally

    // The live DB row (what clearAccountError re-reads inside its write slot)
    // shows the account-wide lock still active + an expired per-model lock.
    localDbMocks.getProviderConnectionById.mockResolvedValue({
      id,
      testStatus: "unavailable",
      lastError: "rate limit",
      modelLock___all: future, // freshly re-locked by a concurrent mark
      modelLock_gpt: past, // naturally expired → safe to clear
    });

    localDbMocks.updateProviderConnection.mockClear();
    // The caller's snapshot is stale/irrelevant — clear must trust the fresh read.
    await clearAccountError(id, { _connection: { id, modelLock___all: past } }, "m1");

    expect(localDbMocks.updateProviderConnection).toHaveBeenCalledTimes(1);
    const written = localDbMocks.updateProviderConnection.mock.calls[0][1];
    expect(written.modelLock_gpt).toBeNull(); // expired → cleared
    // The still-active account-wide lock must NOT be clobbered by this success.
    expect(written["modelLock___all"]).toBeUndefined();
  });
});

describe("true concurrency — mark + clear on one connection (both orderings)", () => {
  function makeConsistentStore(initial) {
    // An update write is immediately visible to a by-id read, like a real DB — this is
    // what lets the test catch a clobber: a clear that used its stale snapshot instead
    // of re-reading would null a lock mark just set.
    let store = { ...initial };
    localDbMocks.updateProviderConnection.mockImplementation(async (_cid, patch) => {
      store = { ...store, ...patch };
      return { ...store };
    });
    localDbMocks.getProviderConnectionById.mockImplementation(async () => ({ ...store }));
    localDbMocks.getProviderConnections.mockResolvedValue([
      { id: initial.id, displayName: "TokenHarbor", providerSpecificData: { baseUrl: "https://tokenharbor.ai/v1" }, backoffLevel: 0 },
    ]);
    return () => localDbMocks.getProviderConnectionById(initial.id);
  }

  const MARK_ERROR = "Rate limit reached. You can send your next request in 46 s.";
  // A stale success snapshot: it only knows the lock was expired, not that a mark re-set it.
  const staleSuccess = (id, past) => ({
    _connection: { id, testStatus: "unavailable", lastError: "rate limit", modelLock___all: past },
  });

  it("mark then clear (the clobber-prone order) still leaves the fresh lock intact", async () => {
    const id = "th-race-a";
    const past = new Date(Date.now() - 1000).toISOString();
    const readStore = makeConsistentStore({ id, testStatus: "unavailable", lastError: "rate limit", modelLock___all: past });

    // Order that would clobber without a fresh re-read: mark sets a live lock, then a
    // success clears based on a snapshot that only knew it was expired.
    await markAccountUnavailable(id, 429, MARK_ERROR, "tokenharbor", "m1");
    await clearAccountError(id, staleSuccess(id, past), "m2");

    const row = await readStore();
    expect(row.modelLock___all).toBeTruthy();
    expect(new Date(row.modelLock___all).getTime()).toBeGreaterThan(Date.now());
  });

  it("clear then mark also ends with the fresh lock intact", async () => {
    const id = "th-race-b";
    const past = new Date(Date.now() - 1000).toISOString();
    const readStore = makeConsistentStore({ id, testStatus: "unavailable", lastError: "rate limit", modelLock___all: past });

    await clearAccountError(id, staleSuccess(id, past), "m2");
    await markAccountUnavailable(id, 429, MARK_ERROR, "tokenharbor", "m1");

    const row = await readStore();
    expect(new Date(row.modelLock___all).getTime()).toBeGreaterThan(Date.now());
  });
});
