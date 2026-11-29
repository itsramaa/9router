import { beforeEach, describe, expect, it, vi } from "vitest";

// Route-level tests for the auto-sourcing API (docs/free-proxy-pool.md P3).
// Regression guard: the toggle route once returned HTTP 500 on every call because
// `sources` was block-scoped inside the `if (enabled)` branch yet read in the
// response — a ReferenceError caught by the handler's own try/catch. Live testing
// found it; these tests keep it fixed.

const localDbMocks = vi.hoisted(() => ({
  getProxySources: vi.fn(async () => []),
  updateSettings: vi.fn(async (u) => ({ proxyAutoSourcing: u.proxyAutoSourcing })),
  getSettings: vi.fn(async () => ({ proxyAutoSourcing: null })),
}));

const workSetMocks = vi.hoisted(() => ({
  setAutoSourcingMode: vi.fn(),
  getAutoSourcingMode: vi.fn(() => null),
  getWorkingSetSnapshot: vi.fn(() => ({ enabled: false, servable: 0, target: 20 })),
  startWorkingSet: vi.fn(),
  stopWorkingSet: vi.fn(),
  warmupFromReservoir: vi.fn(async () => ({})),
}));

const schedMocks = vi.hoisted(() => ({
  startProxySourceScheduler: vi.fn(),
  stopProxySourceScheduler: vi.fn(),
  isSchedulerRunning: vi.fn(() => false),
}));

vi.mock("@/lib/localDb.js", () => ({
  getProxySources: localDbMocks.getProxySources,
  updateSettings: localDbMocks.updateSettings,
  getSettings: localDbMocks.getSettings,
}));

vi.mock("@/lib/network/proxyWorkingSet.js", () => ({
  setAutoSourcingMode: workSetMocks.setAutoSourcingMode,
  getAutoSourcingMode: workSetMocks.getAutoSourcingMode,
  getWorkingSetSnapshot: workSetMocks.getWorkingSetSnapshot,
  startWorkingSet: workSetMocks.startWorkingSet,
  stopWorkingSet: workSetMocks.stopWorkingSet,
  warmupFromReservoir: workSetMocks.warmupFromReservoir,
}));

vi.mock("@/lib/network/proxySourceScheduler.js", () => ({
  startProxySourceScheduler: schedMocks.startProxySourceScheduler,
  stopProxySourceScheduler: schedMocks.stopProxySourceScheduler,
  isSchedulerRunning: schedMocks.isSchedulerRunning,
}));

const { POST: toggle } = await import("../../src/app/api/proxy-sources/toggle/route.js");

function jsonRequest(body) {
  return { json: async () => body };
}

/** Read a NextResponse (or any Response-like) as JSON. */
async function readJson(res) {
  return JSON.parse(await res.text());
}

beforeEach(() => {
  vi.clearAllMocks();
  localDbMocks.getProxySources.mockResolvedValue([]);
  localDbMocks.getSettings.mockResolvedValue({ proxyAutoSourcing: null });
  workSetMocks.getAutoSourcingMode.mockReturnValue(null);
  schedMocks.isSchedulerRunning.mockReturnValue(false);
});

describe("POST /api/proxy-sources/toggle (kill switch)", () => {
  it("enabled:true → HTTP 200 and does NOT throw (regression: block-scoped `sources`)", async () => {
    const res = await toggle(jsonRequest({ enabled: true }));
    expect(res.status).toBe(200);
    const body = await readJson(res);
    expect(body.mode).toBe(true);
    expect(body.sourceCount).toBe(0);
    expect(body.workingSet).toBeDefined();
    // Contract guard: the status route owns `sources` (an array). The toggle
    // response must never reuse that key with a number — that is what let the
    // panel crash with "sources.filter is not a function".
    expect(body.sources).toBeUndefined();
  });

  it("enabled:false → HTTP 200 with sourceCount:0", async () => {
    const res = await toggle(jsonRequest({ enabled: false }));
    expect(res.status).toBe(200);
    const body = await readJson(res);
    expect(body.mode).toBe(false);
    expect(body.sourceCount).toBe(0);
  });

  it("persists the tri-state in settings and mirrors it in memory", async () => {
    await toggle(jsonRequest({ enabled: true }));
    expect(localDbMocks.updateSettings).toHaveBeenCalledWith({ proxyAutoSourcing: true });
    expect(workSetMocks.setAutoSourcingMode).toHaveBeenCalledWith(true);

    vi.clearAllMocks();
    await toggle(jsonRequest({ enabled: false }));
    expect(localDbMocks.updateSettings).toHaveBeenCalledWith({ proxyAutoSourcing: false });
    expect(workSetMocks.setAutoSourcingMode).toHaveBeenCalledWith(false);
  });

  it("ON with sources → starts scheduler + working set + warmup", async () => {
    localDbMocks.getProxySources.mockResolvedValue([{ id: "s1", isActive: true }]);
    const res = await toggle(jsonRequest({ enabled: true }));
    const body = await readJson(res);
    expect(body.sourceCount).toBe(1);
    expect(schedMocks.startProxySourceScheduler).toHaveBeenCalled();
    expect(workSetMocks.startWorkingSet).toHaveBeenCalled();
    expect(workSetMocks.warmupFromReservoir).toHaveBeenCalled();
  });

  it("ON with no sources → does not start the scheduler", async () => {
    await toggle(jsonRequest({ enabled: true }));
    expect(schedMocks.startProxySourceScheduler).not.toHaveBeenCalled();
    expect(workSetMocks.startWorkingSet).not.toHaveBeenCalled();
  });

  it("OFF → stops scheduler + working set, never starts them", async () => {
    await toggle(jsonRequest({ enabled: false }));
    expect(schedMocks.stopProxySourceScheduler).toHaveBeenCalled();
    expect(workSetMocks.stopWorkingSet).toHaveBeenCalled();
    expect(schedMocks.startProxySourceScheduler).not.toHaveBeenCalled();
  });

  it("treats a missing/invalid body as OFF", async () => {
    const res = await toggle(jsonRequest({}));
    const body = await readJson(res);
    expect(res.status).toBe(200);
    expect(body.mode).toBe(false);
  });

  it("returns 500 only when a dependency actually throws", async () => {
    localDbMocks.updateSettings.mockRejectedValueOnce(new Error("db down"));
    const res = await toggle(jsonRequest({ enabled: true }));
    expect(res.status).toBe(500);
  });
});
