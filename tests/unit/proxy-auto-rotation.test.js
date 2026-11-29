import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/models", () => ({
  getProxyPoolById: vi.fn(),
  getProxyPools: vi.fn(),
}));

import { getProxyPoolById, getProxyPools } from "@/models";
import { resolveConnectionProxyConfig } from "../../src/lib/network/connectionProxy.js";

const poolA = { id: "A", origin: "auto", type: "http", proxyUrl: "http://a.example:8080", noProxy: "", isActive: true, strictProxy: false };
const poolB = { id: "B", origin: "auto", type: "http", proxyUrl: "http://b.example:8080", noProxy: "", isActive: true, strictProxy: false };
const manualPool = { id: "M", origin: "manual", type: "http", proxyUrl: "http://m.example:8080", noProxy: "", isActive: true, strictProxy: false };

beforeEach(() => {
  getProxyPoolById.mockImplementation(async (id) =>
    [poolA, poolB, manualPool].find((p) => p.id === id) || null
  );
  getProxyPools.mockImplementation(async (filter = {}) => {
    let all = [poolA, poolB, manualPool];
    if (filter.origin) all = all.filter((p) => p.origin === filter.origin);
    if (filter.isActive !== undefined) all = all.filter((p) => (filter.isActive ? p.isActive : !p.isActive));
    return all;
  });
});

describe("resolveConnectionProxyConfig — auto-pool rotation (docs/free-proxy-pool.md P2)", () => {
  it("rotates an auto pool across the active auto set (different egress IP per call)", async () => {
    const r1 = await resolveConnectionProxyConfig({ proxyPoolId: "A" });
    const r2 = await resolveConnectionProxyConfig({ proxyPoolId: "A" });
    const urls = [r1.connectionProxyUrl, r2.connectionProxyUrl];
    expect(new Set(urls).size).toBe(2);
    expect(urls).toEqual(expect.arrayContaining(["http://a.example:8080", "http://b.example:8080"]));
    expect(r1.strictTls).toBe(true); // auto pool forces strict TLS
  });

  it("keeps a manual pool fixed (no rotation)", async () => {
    const r1 = await resolveConnectionProxyConfig({ proxyPoolId: "M" });
    const r2 = await resolveConnectionProxyConfig({ proxyPoolId: "M" });
    expect(r1.connectionProxyUrl).toBe("http://m.example:8080");
    expect(r2.connectionProxyUrl).toBe("http://m.example:8080");
    expect(r1.strictTls).toBe(false);
  });

  it("does not rotate when only one active auto entry exists", async () => {
    getProxyPools.mockResolvedValue([poolA]); // only one auto entry
    const r = await resolveConnectionProxyConfig({ proxyPoolId: "A" });
    expect(r.connectionProxyUrl).toBe("http://a.example:8080");
  });

  it("returns no proxy when the bound pool id is unknown", async () => {
    getProxyPoolById.mockResolvedValue(null);
    const r = await resolveConnectionProxyConfig({ proxyPoolId: "missing" });
    expect(r.source).toBe("none");
    expect(r.connectionProxyUrl).toBe("");
  });
});
