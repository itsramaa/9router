import { describe, expect, it, vi } from "vitest";

const localDbMocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
}));

const accountFallbackMocks = vi.hoisted(() => ({
  checkFallbackError: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: localDbMocks.getProviderConnections,
  updateProviderConnection: localDbMocks.updateProviderConnection,
}));

vi.mock("open-sse/services/accountFallback.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    checkFallbackError: accountFallbackMocks.checkFallbackError,
  };
});

vi.mock("@/sse/utils/logger.js", () => ({
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
}));

import { markAccountUnavailable, clearAccountError } from "@/sse/services/auth.js";
import { TOKENHARBOR_GENERIC_429_COOLDOWN_MS } from "open-sse/config/errorConfig.js";

const baseConn = {
  id: "conn-tokenharbor-1",
  displayName: "TokenHarbor DeepSeek",
  providerSpecificData: { baseUrl: "https://tokenharbor.ai/v1" },
  backoffLevel: 2,
};

function setupTokenharborConn() {
  localDbMocks.getProviderConnections.mockResolvedValue([baseConn]);
  localDbMocks.updateProviderConnection.mockResolvedValue({ ...baseConn });
}

describe("markAccountUnavailable tokenharbor rate-limit pause", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupTokenharborConn();
    accountFallbackMocks.checkFallbackError.mockReturnValue({
      shouldFallback: true,
      cooldownMs: 5000,
      newBackoffLevel: 3,
    });
  });

  it("pauses for exact duration on 'next request in Xm Ys' with account-level lock", async () => {
    const result = await markAccountUnavailable(
      "conn-tokenharbor-1",
      429,
      'Rate limit reached. You can send your next request in 30 min 18 s.',
      "tokenharbor",
      "deepseek-v4-flash",
    );

    expect(result).toEqual({ shouldFallback: true, cooldownMs: 1_818_000 });

    // Account-level lock, backoff reset
    expect(localDbMocks.updateProviderConnection).toHaveBeenCalledWith(
      "conn-tokenharbor-1",
      expect.objectContaining({
        modelLock___all: expect.any(String),
        testStatus: "unavailable",
        errorCode: 429,
        backoffLevel: 0,
        lastError: expect.stringContaining("next request in 30 min 18 s"),
      }),
    );

    // checkFallbackError must NOT be called for tokenharbor matched errors
    expect(accountFallbackMocks.checkFallbackError).not.toHaveBeenCalled();
  });

  it("pauses for hours + minutes + seconds when 'next request in 1h 30m 15s'", async () => {
    const result = await markAccountUnavailable(
      "conn-tokenharbor-1",
      429,
      'Rate limit reached. You can send your next request in 1h 30m 15s.',
      "tokenharbor",
      "gpt-6-astra",
    );

    // 1h 30m 15s = 3600000 + 1800000 + 15000 = 5415000ms
    expect(result).toEqual({ shouldFallback: true, cooldownMs: 5_415_000 });

    expect(localDbMocks.updateProviderConnection).toHaveBeenCalledWith(
      "conn-tokenharbor-1",
      expect.objectContaining({ modelLock___all: expect.any(String), backoffLevel: 0 }),
    );
    expect(accountFallbackMocks.checkFallbackError).not.toHaveBeenCalled();
  });

  it("handles compact '1h30m18s' format without spaces between units", async () => {
    const result = await markAccountUnavailable(
      "conn-tokenharbor-1",
      429,
      'Rate limit reached. You can send your next request in 1h30m18s.',
      "tokenharbor",
      "claude-opus-5.5",
    );

    // 1h 30m 18s = 3600000 + 1800000 + 18000 = 5418000ms
    expect(result).toEqual({ shouldFallback: true, cooldownMs: 5_418_000 });
  });

  it("handles '30min18s' without space between minute number and 'min'", async () => {
    const result = await markAccountUnavailable(
      "conn-tokenharbor-1",
      429,
      'Rate limit reached. You can send your next request in 30min18s.',
      "tokenharbor",
      "deepseek-v4-flash",
    );

    // 30m 18s = 1800000 + 18000 = 1818000ms
    expect(result).toEqual({ shouldFallback: true, cooldownMs: 1_818_000 });
  });

  it("handles standalone hours 'in 99h' → 99 hour pause", async () => {
    const result = await markAccountUnavailable(
      "conn-tokenharbor-1",
      429,
      'Rate limit reached. You can send your next request in 99h.',
      "tokenharbor",
      "gpt-6-sol",
    );

    // 99h = 99 * 3600000 = 356400000ms
    expect(result).toEqual({ shouldFallback: true, cooldownMs: 356_400_000 });
  });

  it("handles full-word units '1 hour 30 minutes 18 seconds'", async () => {
    const result = await markAccountUnavailable(
      "conn-tokenharbor-1",
      429,
      'Rate limit reached. You can send your next request in 1 hour 30 minutes 18 seconds.',
      "tokenharbor",
      "claude-sonnet-5",
    );

    // 1h 30m 18s = 5418000ms
    expect(result).toEqual({ shouldFallback: true, cooldownMs: 5_418_000 });
  });

  it("locks the key (per-key) when 'next request in' has no duration numbers", async () => {
    // "in ." — the prefix matches but no h/m/s groups → falls to the generic
    // 429 branch. Per-key: lock the account for a bounded window (no rotation).
    const result = await markAccountUnavailable(
      "conn-tokenharbor-1",
      429,
      'Rate limit reached. You can send your next request in .',
      "tokenharbor",
      "deepseek-v4-flash",
    );

    expect(result).toEqual({ shouldFallback: true, cooldownMs: TOKENHARBOR_GENERIC_429_COOLDOWN_MS });
    expect(localDbMocks.updateProviderConnection).toHaveBeenCalledWith(
      "conn-tokenharbor-1",
      expect.objectContaining({
        modelLock___all: expect.any(String),
        backoffLevel: 0,
        testStatus: "unavailable",
      }),
    );
    expect(accountFallbackMocks.checkFallbackError).not.toHaveBeenCalled();
  });

  it("rotates egress on 'many free accounts sharing network' (IP-scoped, not account)", async () => {
    const result = await markAccountUnavailable(
      "conn-tokenharbor-1",
      429,
      'Rate limit reached: many free accounts are sharing this network address. For a stable, high-volume line, email support@tokenharbor.ai.',
      "tokenharbor",
      "deepseek-v4-flash",
    );

    expect(result).toEqual({ shouldFallback: false, retryWithRotate: true, cooldownMs: 0 });
    expect(localDbMocks.updateProviderConnection).not.toHaveBeenCalled();
    expect(accountFallbackMocks.checkFallbackError).not.toHaveBeenCalled();
  });

  it("locks the key (per-key) on generic tokenharbor 429 that matches neither pattern", async () => {
    // Generic 429 (e.g. "rate limit exceeded" with no "next request in" text):
    // TokenHarbor free keys are rate-limited PER-KEY → lock the account for a
    // bounded window so rotation moves on. (Only the shared-network message
    // above still rotates the egress IP instead.)
    const result = await markAccountUnavailable(
      "conn-tokenharbor-1",
      429,
      "rate limit exceeded",
      "tokenharbor",
      "deepseek-v4-flash",
    );

    expect(result).toEqual({ shouldFallback: true, cooldownMs: TOKENHARBOR_GENERIC_429_COOLDOWN_MS });
    expect(localDbMocks.updateProviderConnection).toHaveBeenCalledWith(
      "conn-tokenharbor-1",
      expect.objectContaining({
        modelLock___all: expect.any(String),
        backoffLevel: 0,
        testStatus: "unavailable",
        lastError: expect.stringContaining("rate limit exceeded"),
      }),
    );
    expect(accountFallbackMocks.checkFallbackError).not.toHaveBeenCalled();
  });

  it("detects tokenharbor via provider name even without baseUrl", async () => {
    localDbMocks.getProviderConnections.mockResolvedValue([
      { ...baseConn, providerSpecificData: {}, name: "tokenharbor-provider" },
    ]);

    // provider = "tokenharbor" exercises the `provider === "tokenharbor"` branch directly
    const result = await markAccountUnavailable(
      "conn-tokenharbor-1",
      429,
      'You can send your next request in 5 min 0 s.',
      "tokenharbor",
      "deepseek-v4-flash",
    );

    expect(result).toEqual({ shouldFallback: true, cooldownMs: 300_000 });

    expect(localDbMocks.updateProviderConnection).toHaveBeenCalledWith(
      "conn-tokenharbor-1",
      expect.objectContaining({ modelLock___all: expect.any(String), backoffLevel: 0 }),
    );
  });

  it("falls through to checkFallbackError for non-tokenharbor provider", async () => {
    localDbMocks.getProviderConnections.mockResolvedValue([
      {
        id: "conn-other",
        displayName: "Other Provider",
        providerSpecificData: { baseUrl: "https://api.other.com" },
        backoffLevel: 1,
      },
    ]);

    await markAccountUnavailable("conn-other", 429, "rate limit exceeded", "other", "model-x");

    expect(accountFallbackMocks.checkFallbackError).toHaveBeenCalledWith(429, "rate limit exceeded", 1, "other");
    // Per-model lock (model undefined -> null key) not account-level for non-tokenharbor
    expect(localDbMocks.updateProviderConnection).toHaveBeenCalledWith(
      "conn-other",
      expect.objectContaining({ backoffLevel: 3 }),
    );
  });

  it("falls through to checkFallbackError for tokenharbor with non-429 error", async () => {
    // 500 is NOT a rate-limit; even for tokenharbor it falls through to checkFallbackError
    const result = await markAccountUnavailable(
      "conn-tokenharbor-1",
      500,
      "internal server error",
      "tokenharbor",
      "deepseek-v4-flash",
    );

    expect(accountFallbackMocks.checkFallbackError).toHaveBeenCalledWith(500, "internal server error", 2, "tokenharbor");
    expect(localDbMocks.updateProviderConnection).toHaveBeenCalledWith(
      "conn-tokenharbor-1",
      expect.objectContaining({ backoffLevel: 3 }),
    );
  });
});

describe("markAccountUnavailable opencode free-lane 429 (P0, docs/free-proxy-pool.md §9.2)", () => {
  // Free providers use the virtual "noauth" connection. There is no account to
  // lock, but FreeUsageLimitError is IP-scoped → rotate the egress IP.
  beforeEach(() => {
    vi.clearAllMocks();
    // No DB connection exists for noauth; the early-return path must not call these.
    localDbMocks.getProviderConnections.mockResolvedValue([]);
    localDbMocks.updateProviderConnection.mockResolvedValue({});
  });

  it("FreeUsageLimitError → retryWithRotate, no lock", async () => {
    const result = await markAccountUnavailable(
      "noauth",
      429,
      '{"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage limit reached."}}',
      "opencode",
      "gpt-5.2",
    );
    expect(result).toEqual({ shouldFallback: false, retryWithRotate: true, cooldownMs: 0 });
    expect(localDbMocks.updateProviderConnection).not.toHaveBeenCalled();
    expect(accountFallbackMocks.checkFallbackError).not.toHaveBeenCalled();
  });

  it("matches on the human-readable 'Free usage limit reached' text", async () => {
    const result = await markAccountUnavailable(
      "noauth",
      429,
      "Free usage limit reached. Try again later or upgrade.",
      "opencode",
      "gpt-5.2",
    );
    expect(result).toEqual({ shouldFallback: false, retryWithRotate: true, cooldownMs: 0 });
  });

  it("non-free-usage-limit 429 on opencode does NOT rotate (falls to generic)", async () => {
    const result = await markAccountUnavailable("noauth", 429, "rate limit exceeded", "opencode", "gpt-5.2");
    // No matching opencode text → the noauth early return (no rotate).
    expect(result).toEqual({ shouldFallback: false, cooldownMs: 0 });
  });

  it("opencode 429 on a REAL (non-noauth) connection is NOT the free-lane path", async () => {
    localDbMocks.getProviderConnections.mockResolvedValue([
      {
        id: "conn-opencode-paid",
        displayName: "opencode-paid",
        providerSpecificData: { baseUrl: "https://opencode.ai" },
        backoffLevel: 0,
      },
    ]);
    accountFallbackMocks.checkFallbackError.mockReturnValue({
      shouldFallback: true,
      cooldownMs: 5000,
      newBackoffLevel: 1,
    });
    const result = await markAccountUnavailable(
      "conn-opencode-paid",
      429,
      '{"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage limit reached."}}',
      "opencode",
      "gpt-5.2",
    );
    // A real connection goes through the generic lock path (not the noauth rotate).
    expect(result).toEqual({ shouldFallback: true, cooldownMs: 5000 });
  });

  it("noauth without provider / non-opencode provider → no rotate", async () => {
    const result = await markAccountUnavailable("noauth", 429, "Free usage limit reached.", "other", "model-x");
    expect(result).toEqual({ shouldFallback: false, cooldownMs: 0 });
    expect(localDbMocks.updateProviderConnection).not.toHaveBeenCalled();
  });
});

describe("markAccountUnavailable AgnesAI rate-limit pause", () => {
  const agnesConn = {
    id: "conn-agnes-1",
    displayName: "q2k5mnumgyi6@kawasandigital.store-agnesai",
    name: "agnesai",
    providerSpecificData: { baseUrl: "https://api.agnesai.com/v1" },
    backoffLevel: 7,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    localDbMocks.getProviderConnections.mockResolvedValue([agnesConn]);
    localDbMocks.updateProviderConnection.mockResolvedValue({ ...agnesConn });
  });

  it("pauses with exact clock-time when 'Try again after HH:MM:SS' is present", async () => {
    // Simulate: current time is 11:07:56, "try again after 11:08:14" → 18s cooldown
    // We don't mock Date globally — instead we craft the error message so that
    // the target time is ~18s in the future of real Date.now().
    const realNow = new Date();
    const target = new Date(realNow.getTime() + 18_000);
    const hh = String(target.getHours()).padStart(2, "0");
    const mm = String(target.getMinutes()).padStart(2, "0");
    const ss = String(target.getSeconds()).padStart(2, "0");
    const errMsg = `You have used up today's text quota. Try again after ${hh}:${mm}:${ss}.`;

    const result = await markAccountUnavailable(
      "conn-agnes-1",
      429,
      errMsg,
      "agnes",
      "agnes-2.5-flash",
    );

    // Should be ~18s (within 1s tolerance due to test execution time)
    expect(result).toMatchObject({ shouldFallback: true });
    expect(result.cooldownMs).toBeGreaterThanOrEqual(15_000);
    expect(result.cooldownMs).toBeLessThanOrEqual(20_000);

    expect(localDbMocks.updateProviderConnection).toHaveBeenCalledWith(
      "conn-agnes-1",
      expect.objectContaining({
        modelLock___all: expect.any(String),
        backoffLevel: 0,
        errorCode: 429,
      }),
    );
    expect(accountFallbackMocks.checkFallbackError).not.toHaveBeenCalled();
  });

  it("pauses N minutes when 'limited to 1 request every N minutes' is present (no clock time)", async () => {
    const result = await markAccountUnavailable(
      "conn-agnes-1",
      429,
      "You have used up today's text quota and are now limited to 1 request every 3 minutes.",
      "agnes",
      "agnes-2.5-flash",
    );

    // 3 minutes = 180_000ms
    expect(result).toEqual({ shouldFallback: true, cooldownMs: 180_000 });
    expect(accountFallbackMocks.checkFallbackError).not.toHaveBeenCalled();
  });

  it("clock-time takes priority over 'every N minutes' when both are present", async () => {
    // Craft error with both patterns; clock-time should win
    const realNow = new Date();
    const target = new Date(realNow.getTime() + 18_000);
    const hh = String(target.getHours()).padStart(2, "0");
    const mm = String(target.getMinutes()).padStart(2, "0");
    const ss = String(target.getSeconds()).padStart(2, "0");
    const errMsg = `You have used up today's text quota. Limited to 1 request every 3 minutes. Try again after ${hh}:${mm}:${ss}.`;

    const result = await markAccountUnavailable(
      "conn-agnes-1",
      429,
      errMsg,
      "agnes",
      "agnes-2.5-flash",
    );

    // clock-time wins: ~18s (not 180s from "every 3 minutes")
    expect(result).toMatchObject({ shouldFallback: true });
    expect(result.cooldownMs).toBeLessThan(100_000); // < 3 min = 180s
    expect(result.cooldownMs).toBeGreaterThanOrEqual(15_000);

    expect(accountFallbackMocks.checkFallbackError).not.toHaveBeenCalled();
  });

  it("detects agnesai via provider name even without baseUrl", async () => {
    localDbMocks.getProviderConnections.mockResolvedValue([
      { ...agnesConn, providerSpecificData: {}, name: "agnesai" },
    ]);

    const result = await markAccountUnavailable(
      "conn-agnes-1",
      429,
      "limited to 1 request every 5 minutes.",
      "agnesai",
      "agnes-2.5-flash",
    );

    // 5 minutes = 300_000ms
    expect(result).toEqual({ shouldFallback: true, cooldownMs: 300_000 });
    expect(accountFallbackMocks.checkFallbackError).not.toHaveBeenCalled();
  });

  it("falls through to checkFallbackError for agnesai non-429 error", async () => {
    const result = await markAccountUnavailable(
      "conn-agnes-1",
      500,
      "internal server error",
      "agnes",
      "agnes-2.5-flash",
    );

    expect(accountFallbackMocks.checkFallbackError).toHaveBeenCalledWith(500, "internal server error", 7, "agnes");
    // generic fallback → backoff level 7→8 = 256s cap at 300s → check mock
    expect(localDbMocks.updateProviderConnection).toHaveBeenCalled();
  });

  it("generic 429 on agnesai without specific patterns → 1-minute pause", async () => {
    const result = await markAccountUnavailable(
      "conn-agnes-1",
      429,
      "rate limit exceeded",
      "agnes",
      "agnes-2.5-flash",
    );

    // 1 minute = 60_000ms
    expect(result).toEqual({ shouldFallback: true, cooldownMs: 60_000 });
    expect(accountFallbackMocks.checkFallbackError).not.toHaveBeenCalled();
  });
});

describe("clearAccountError — modelLock___all is NOT cleared early by a different-model success", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps modelLock___all active when a different model succeeds (not yet expired)", async () => {
    const inFuture = new Date(Date.now() + 60 * 60 * 1000).toISOString(); // 1h in the future
    const conn = {
      id: "conn-tokenharbor-1",
      displayName: "TokenHarbor DeepSeek",
      providerSpecificData: { baseUrl: "https://tokenharbor.ai/v1" },
      backoffLevel: 0,
      testStatus: "unavailable",
      lastError: "Rate limit reached. You can send your next request in 30 min 18 s.",
      modelLock___all: inFuture,
      modelLock_gpt_6_astra: null,
    };

    await clearAccountError("conn-tokenharbor-1", { _connection: conn }, "gpt-6-astra");

    // modelLock_gpt_6_astra was null → nothing to clear for that key
    // modelLock___all is still in the future → must NOT be cleared
    const updateArg = localDbMocks.updateProviderConnection.mock.calls[0]?.[1];
    // Either no call was made (no keys to clear), or modelLock___all is absent from the update
    if (updateArg) {
      expect(updateArg["modelLock___all"]).toBeUndefined();
    }
  });

  it("clears modelLock___all only when it has naturally expired", async () => {
    const inPast = new Date(Date.now() - 1000).toISOString(); // already expired
    const conn = {
      id: "conn-tokenharbor-1",
      displayName: "TokenHarbor DeepSeek",
      backoffLevel: 0,
      testStatus: "unavailable",
      lastError: "Rate limit reached. You can send your next request in 1 min 0 s.",
      modelLock___all: inPast,
      modelLock_gpt_6_astra: inPast,
    };

    await clearAccountError("conn-tokenharbor-1", { _connection: conn }, "gpt-6-astra");

    const updateArg = localDbMocks.updateProviderConnection.mock.calls[0]?.[1];
    // Both keys should be cleared (expired naturally)
    expect(updateArg).toMatchObject({
      "modelLock___all": null,
      "modelLock_gpt_6_astra": null,
      testStatus: "active",
      backoffLevel: 0,
    });
  });

  it("clears the succeeded model's per-model lock even when modelLock___all is still active", async () => {
    const inFuture = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const inFuture2 = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const modelKey = "modelLock_deepseek-v4-flash"; // hyphen, matches model name
    const conn = {
      id: "conn-tokenharbor-1",
      backoffLevel: 0,
      testStatus: "unavailable",
      modelLock___all: inFuture,
      [modelKey]: inFuture2,
    };

    await clearAccountError("conn-tokenharbor-1", { _connection: conn }, "deepseek-v4-flash");

    const updateArg = localDbMocks.updateProviderConnection.mock.calls[0]?.[1];
    // Per-model lock for the succeeded model IS cleared
    expect(updateArg?.[modelKey]).toBeNull();
    // modelLock___all is still active → NOT cleared (absent from update)
    expect(updateArg?.["modelLock___all"]).toBeUndefined();
  });
});

