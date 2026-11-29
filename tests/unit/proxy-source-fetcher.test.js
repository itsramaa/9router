import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

vi.mock("@/lib/localDb", () => ({
  getProxySources: vi.fn(async () => []),
  getProxySourceById: vi.fn(async () => null),
  updateProxySource: vi.fn(async (id, data) => ({ id, ...data })),
  getProxyPools: vi.fn(async () => []),
  createProxyPool: vi.fn(async () => ({})),
}));

const workingSetMocks = vi.hoisted(() => ({
  addVerifiedEntry: vi.fn(),
  addCandidate: vi.fn(),
}));
vi.mock("../../src/lib/network/proxyWorkingSet.js", () => ({
  addVerifiedEntry: workingSetMocks.addVerifiedEntry,
  addCandidate: workingSetMocks.addCandidate,
}));

import { processFetchedList, refreshProxySource } from "../../src/lib/network/proxySourceFetcher.js";
import { proxyIdentityKey } from "../../src/lib/network/proxyListParser.js";
import { updateProxySource } from "@/lib/localDb.js";

function sha1(s) {
  return createHash("sha1").update(s).digest("hex");
}

describe("processFetchedList (pure core)", () => {
  it("skips when content is unchanged (hash)", () => {
    const r = processFetchedList({ body: "1.2.3.4:8080", knownHash: sha1("1.2.3.4:8080"), existingKeys: new Set() });
    expect(r.status).toBe("skipped-same");
    expect(r.newCount).toBe(0);
  });

  it("dedups against existing pool keys", () => {
    const body = "1.2.3.4:8080\n5.6.7.8:3128";
    const existingKeys = new Set([proxyIdentityKey("http://1.2.3.4:8080")]);
    const r = processFetchedList({ body, existingKeys });
    expect(r.status).toBe("fetched");
    expect(r.newCount).toBe(1);
    expect(r.newEntries[0].proxyUrl).toBe("http://5.6.7.8:3128");
  });

  it("caps admits at maxAdmit", () => {
    const body = Array.from({ length: 10 }, (_, i) => `10.0.0.${i}:8080`).join("\n");
    const r = processFetchedList({ body, existingKeys: new Set(), maxAdmit: 3 });
    expect(r.newCount).toBe(3);
  });
});

describe("refreshProxySource (injectable I/O wrapper)", () => {
  it("admits only new proxies and records source state", async () => {
    vi.mocked(updateProxySource).mockClear();
    const fetchImpl = async () =>
      new Response("1.2.3.4:8080\n5.6.7.8:3128", { status: 200, headers: { "content-type": "text/plain" } });
    const getExistingKeys = async () => new Set([proxyIdentityKey("http://1.2.3.4:8080")]);
    const admit = vi.fn(async () => ({}));

    const res = await refreshProxySource(
      { id: "s1", url: "https://example.com/list.txt", failStreak: 2 },
      { fetchImpl, getExistingKeys, admit }
    );

    expect(res.status).toBe("fetched");
    expect(res.newCount).toBe(1);
    expect(admit).toHaveBeenCalledTimes(1);
    expect(vi.mocked(updateProxySource)).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ failStreak: 0, state: "active", newCount: 1 })
    );
  });

  it("reports an error state on fetch failure and bumps failStreak", async () => {
    vi.mocked(updateProxySource).mockClear();
    const fetchImpl = async () => {
      throw new Error("ENETUNREACH");
    };
    const res = await refreshProxySource(
      { id: "s2", url: "https://example.com/list.txt", failStreak: 1 },
      { fetchImpl }
    );
    expect(res.status).toBe("error");
    expect(vi.mocked(updateProxySource)).toHaveBeenCalledWith(
      "s2",
      expect.objectContaining({ failStreak: 2, state: "error" })
    );
  });

  it("screen-on-admit: only admits proxies that reach a target", async () => {
    vi.mocked(updateProxySource).mockClear();
    const fetchImpl = async () =>
      new Response("1.2.3.4:8080\n5.6.7.8:3128\n9.9.9.9:8080", { status: 200 });
    const getExistingKeys = async () => new Set();
    const admit = vi.fn(async () => ({}));
    const screen = async (url) =>
      url.includes("1.2.3.4") ? { ok: true, usableFor: ["opencode"], latencyMs: 100 } : { ok: false };

    const res = await refreshProxySource(
      { id: "s3", url: "https://example.com/list.txt", failStreak: 0 },
      { fetchImpl, getExistingKeys, admit, screen },
    );

    expect(res.newCount).toBe(1);
    expect(admit).toHaveBeenCalledTimes(1);
    expect(admit.mock.calls[0][2]).toEqual({ usableFor: ["opencode"], latencyMs: 100 });
  });

  it("unscreened admission stays a candidate, not a verified entry (invariant)", async () => {
    workingSetMocks.addVerifiedEntry.mockClear();
    workingSetMocks.addCandidate.mockClear();
    const fetchImpl = async () => new Response("1.2.3.4:8080", { status: 200 });
    const getExistingKeys = async () => new Set();
    const admit = vi.fn(async () => ({ id: "p1" }));

    await refreshProxySource({ id: "s1", url: "https://example.com/list.txt" }, { fetchImpl, getExistingKeys, admit });

    // No screener was wired → the admitted proxy must NOT be marked verified.
    expect(workingSetMocks.addVerifiedEntry).not.toHaveBeenCalled();
    expect(workingSetMocks.addCandidate).toHaveBeenCalledTimes(1);
    expect(workingSetMocks.addCandidate.mock.calls[0][0]).toMatchObject({ id: "p1" });
  });

  it("screened+ok admission registers as a verified entry, not a candidate", async () => {
    workingSetMocks.addVerifiedEntry.mockClear();
    workingSetMocks.addCandidate.mockClear();
    const fetchImpl = async () => new Response("1.2.3.4:8080", { status: 200 });
    const getExistingKeys = async () => new Set();
    const admit = vi.fn(async () => ({ id: "p1" }));
    const screen = async () => ({ ok: true, usableFor: ["opencode"], latencyMs: 90 });

    await refreshProxySource(
      { id: "s1", url: "https://example.com/list.txt" },
      { fetchImpl, getExistingKeys, admit, screen },
    );

    expect(workingSetMocks.addVerifiedEntry).toHaveBeenCalledTimes(1);
    expect(workingSetMocks.addVerifiedEntry.mock.calls[0][0]).toMatchObject({ id: "p1", usableFor: ["opencode"] });
    expect(workingSetMocks.addCandidate).not.toHaveBeenCalled();
  });
});
