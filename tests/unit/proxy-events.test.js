import { beforeEach, describe, expect, it } from "vitest";

import {
  logProxyEvent,
  getProxyEvents,
  resetProxyEventsForTests,
  __test__,
} from "../../src/lib/network/proxyEvents.js";

describe("proxy event log (docs/free-proxy-pool.md §12.1)", () => {
  beforeEach(() => resetProxyEventsForTests());

  it("returns events newest-first", () => {
    logProxyEvent({ code: "A", now: 1000 });
    logProxyEvent({ code: "B", now: 2000 });
    expect(getProxyEvents().map((e) => e.code)).toEqual(["B", "A"]);
  });

  it("collapses the same code+scope within the dedup window (×N)", () => {
    logProxyEvent({ code: "ROTATE", scope: "opencode", now: 1000 });
    logProxyEvent({ code: "ROTATE", scope: "opencode", now: 2000 });
    logProxyEvent({ code: "ROTATE", scope: "opencode", now: 3000 });
    const events = getProxyEvents();
    expect(events).toHaveLength(1);
    expect(events[0].count).toBe(3);
  });

  it("does NOT collapse different scopes", () => {
    logProxyEvent({ code: "ROTATE", scope: "opencode", now: 1000 });
    logProxyEvent({ code: "ROTATE", scope: "tokenharbor", now: 1000 });
    expect(getProxyEvents()).toHaveLength(2);
  });

  it("does not collapse the same code after the window elapses", () => {
    logProxyEvent({ code: "ROTATE", scope: "opencode", now: 0 });
    logProxyEvent({ code: "ROTATE", scope: "opencode", now: __test__.DEDUP_WINDOW_MS + 1 });
    expect(getProxyEvents()).toHaveLength(2);
  });

  it("filters by minimum level", () => {
    logProxyEvent({ code: "I", level: "info", scope: "x", now: 1000 });
    logProxyEvent({ code: "W", level: "warn", scope: "y", now: 1001 });
    logProxyEvent({ code: "E", level: "error", scope: "z", now: 1002 });
    expect(getProxyEvents({ level: "warn" }).map((e) => e.code)).toEqual(["E", "W"]);
    expect(getProxyEvents({ level: "error" }).map((e) => e.code)).toEqual(["E"]);
  });

  it("is bounded to MAX_EVENTS (no unbounded growth)", () => {
    for (let i = 0; i < __test__.MAX_EVENTS + 50; i += 1) {
      logProxyEvent({ code: "C", scope: `s${i}`, now: i });
    }
    expect(getProxyEvents({ limit: 1000 })).toHaveLength(__test__.MAX_EVENTS);
  });

  it("ignores events without a code", () => {
    expect(logProxyEvent({})).toBeNull();
    expect(getProxyEvents()).toHaveLength(0);
  });
});
