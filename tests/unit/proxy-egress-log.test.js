import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: vi.fn(async () => ([
    { id: "th", name: "tokenharbor", provider: "tokenharbor", providerSpecificData: { baseUrl: "https://tokenharbor.ai/v1" }, backoffLevel: 0 },
  ])),
  updateProviderConnection: vi.fn(async () => ({})),
  getSettings: vi.fn(async () => ({})),
  getProxyPools: vi.fn(async () => []),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
  pickProxyPoolId: vi.fn(() => null),
}));
vi.mock("@/sse/utils/logger.js", () => ({
  warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn(), maskKey: (k) => k,
}));

import { markAccountUnavailable } from "@/sse/services/auth.js";
import { updateProviderConnection } from "@/lib/localDb.js";
import { getProxyEvents, resetProxyEventsForTests } from "@/lib/network/proxyEvents.js";

// Verifies the egress-IP proxy log was re-wired into auth.js after the lock-cache
// rewrite removed the earlier provider-pause wiring (docs/free-proxy-pool.md §12.1).
describe("tokenharbor egress-IP rotate emits a proxy log event", () => {
  beforeEach(() => resetProxyEventsForTests());

  it("logs ROTATE_EGRESS on the shared-network 429", async () => {
    await markAccountUnavailable(
      "th", 429,
      "Rate limit reached: many free accounts are sharing this network address. For a stable, high-volume line, email support@tokenharbor.ai.",
      "tokenharbor", "deepseek-v4.1-flash:free",
    );
    const events = getProxyEvents();
    expect(events.some((e) => e.code === "ROTATE_EGRESS" && e.scope === "tokenharbor")).toBe(true);
  });

  it("does NOT rotate the egress on a generic tokenharbor 429 (per-key: locks the account)", async () => {
    vi.mocked(updateProviderConnection).mockClear();
    // Generic 429 (no "next request in" duration) is treated as PER-KEY → the key is
    // locked, not the egress IP. Only the shared-network message rotates.
    await markAccountUnavailable("th", 429, "rate limit exceeded", "tokenharbor", "model-x");
    // New behavior: an account-wide pause is written (modelLock___all set)…
    expect(vi.mocked(updateProviderConnection)).toHaveBeenCalledWith(
      "th",
      expect.objectContaining({ modelLock___all: expect.any(String), testStatus: "unavailable" }),
    );
    // …and NO egress rotation is emitted for it.
    const events = getProxyEvents();
    expect(events.some((e) => e.code === "ROTATE_EGRESS")).toBe(false);
  });
});
