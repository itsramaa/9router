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

  it("logs ROTATE_EGRESS on a generic tokenharbor 429", async () => {
    await markAccountUnavailable("th", 429, "rate limit exceeded", "tokenharbor", "model-x");
    const events = getProxyEvents();
    expect(events.some((e) => e.code === "ROTATE_EGRESS")).toBe(true);
  });
});
