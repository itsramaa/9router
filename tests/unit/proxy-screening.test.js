import { describe, expect, it } from "vitest";

import { evaluateScreen, screenProxy, SCREEN_TARGETS } from "../../src/lib/network/proxyScreening.js";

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
