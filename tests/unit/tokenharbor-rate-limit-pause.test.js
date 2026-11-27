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

import { markAccountUnavailable } from "@/sse/services/auth.js";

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
      "deepseek",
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

  it("pauses 1 hour on 'many free accounts sharing network' with account-level lock", async () => {
    const result = await markAccountUnavailable(
      "conn-tokenharbor-1",
      429,
      'Rate limit reached: many free accounts are sharing this network address. For a stable, high-volume line, email support@tokenharbor.ai.',
      "deepseek",
      "deepseek-v4-flash",
    );

    expect(result).toEqual({ shouldFallback: true, cooldownMs: 3_600_000 });

    expect(localDbMocks.updateProviderConnection).toHaveBeenCalledWith(
      "conn-tokenharbor-1",
      expect.objectContaining({
        modelLock___all: expect.any(String),
        backoffLevel: 0,
        errorCode: 429,
      }),
    );
    expect(accountFallbackMocks.checkFallbackError).not.toHaveBeenCalled();
  });

  it("detects tokenharbor via provider name even without baseUrl", async () => {
    localDbMocks.getProviderConnections.mockResolvedValue([
      { ...baseConn, providerSpecificData: {}, name: "tokenharbor-provider" },
    ]);

    await markAccountUnavailable(
      "conn-tokenharbor-1",
      429,
      'You can send your next request in 5 min 0 s.',
      "deepseek",
      "deepseek-v4-flash",
    );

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

  it("falls through to checkFallbackError for tokenharbor with unrelated error", async () => {
    await markAccountUnavailable(
      "conn-tokenharbor-1",
      500,
      "internal server error",
      "deepseek",
      "deepseek-v4-flash",
    );

    expect(accountFallbackMocks.checkFallbackError).toHaveBeenCalledWith(500, "internal server error", 2, "deepseek");
    expect(localDbMocks.updateProviderConnection).toHaveBeenCalledWith(
      "conn-tokenharbor-1",
      expect.objectContaining({ backoffLevel: 3 }),
    );
  });
});
