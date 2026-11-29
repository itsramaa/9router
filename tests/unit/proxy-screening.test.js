import { describe, expect, it } from "vitest";

import { evaluateScreen, screenProxy, defaultProbeTargets, SCREEN_TARGETS } from "../../src/lib/network/proxyScreening.js";
import { getUndiciFetch } from "../../open-sse/utils/proxyFetch.js";

describe("evaluateScreen (pure)", () => {
  it("passes when all targets are reachable within latency", () => {
    const r = evaluateScreen({
      targets: { opencode: { ok: true, latencyMs: 300 }, tokenharbor: { ok: true, latencyMs: 900 } },
      maxLatencyMs: 5000,
    });
    expect(r.ok).toBe(true);
    expect(r.usableFor.sort()).toEqual(["opencode", "tokenharbor"]);
    expect(r.latencyMs).toBe(300);
  });

  it("excludes a target that is too slow", () => {
    const r = evaluateScreen({
      targets: { opencode: { ok: true, latencyMs: 300 }, tokenharbor: { ok: true, latencyMs: 9000 } },
      maxLatencyMs: 5000,
    });
    expect(r.usableFor).toEqual(["opencode"]);
    expect(r.failures).toEqual(expect.arrayContaining([expect.objectContaining({ provider: "tokenharbor", reason: "too slow" })]));
  });

  it("fails when every target is unreachable", () => {
    const r = evaluateScreen({ targets: { opencode: { ok: false, reason: "ECONNREFUSED" } } });
    expect(r.ok).toBe(false);
    expect(r.usableFor).toHaveLength(0);
    expect(r.failures[0]).toMatchObject({ provider: "opencode", reason: "ECONNREFUSED" });
  });
});

describe("screenProxy (injected probe — no network)", () => {
  it("returns a verdict from the probe result", async () => {
    const probe = async () => ({ opencode: { ok: true, latencyMs: 200 } });
    const r = await screenProxy("http://1.2.3.4:8080", { probe });
    expect(r.ok).toBe(true);
    expect(r.usableFor).toEqual(["opencode"]);
    expect(r.latencyMs).toBe(200);
  });

  it("in-scope targets are the documented providers", () => {
    expect(Object.keys(SCREEN_TARGETS).sort()).toEqual(["opencode", "tokenharbor"]);
  });
});

describe("screening real-probe path (regression guards)", () => {
  it("resolves a real undici fetch — guards the 'undiciFetch is not defined' regression", async () => {
    const f = await getUndiciFetch();
    expect(typeof f).toBe("function");
  });

  it("defaultProbeTargets issues a HEAD via the injected fetch and reports ok", async () => {
    const calls = [];
    const fetchImpl = async (url, options) => {
      calls.push({ url, method: options?.method, hasDispatcher: !!options?.dispatcher });
      return { status: 204, body: { cancel: async () => {} } };
    };
    const targets = await defaultProbeTargets("http://10.0.0.1:8080", ["tokenharbor"], { maxLatencyMs: 1000, fetchImpl });
    expect(targets.tokenharbor).toMatchObject({ ok: true, status: 204 });
    expect(calls[0].method).toBe("HEAD");
    expect(calls[0].hasDispatcher).toBe(true);
    expect(calls[0].url).toContain("tokenharbor.ai");
  });

  it("screenProxy with no injected probe uses the default probe and yields ok for a reachable target", async () => {
    const fetchImpl = async () => ({ status: 200, body: { cancel: async () => {} } });
    const r = await screenProxy("http://10.0.0.1:8080", { providers: ["tokenharbor"], fetchImpl });
    expect(r.ok).toBe(true);
    expect(r.usableFor).toEqual(["tokenharbor"]);
  });

  it("the default probe (no injected fetch) never reports an undefined-identifier reason", async () => {
    // Points the probe dispatcher at a closed local port → connection refused, no
    // egress. The reason must be a real NETWORK error, never a JS programming error
    // (a bare `undiciFetch`/undefined fetch produced "undiciFetch is not defined"
    // or "not a function" — both mean the probe never actually tried).
    const targets = await defaultProbeTargets("http://127.0.0.1:9", ["tokenharbor"], { maxLatencyMs: 400 });
    const reason = String(targets?.tokenharbor?.reason || "");
    expect(reason).toMatch(/ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|fetch|socket|connect|abort|UND_ERR|closed/i);
  });
});
