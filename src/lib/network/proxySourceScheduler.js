// Budgeted background loop that refreshes proxy sources on schedule.
// (docs/free-proxy-pool.md §8: one loop, per-tick budget, off the request path.)
//
// - single self-scheduling timer (NOT one timer per source — timer-leak free)
// - at most MAX_FETCH_PER_TICK sources per tick, so a burst can't hog the event loop
// - per-source backoff: interval × 2^failStreak (cap 6h) after errors
// - one source failing never sinks the tick

import { getProxySources } from "@/lib/localDb.js";
import { refreshProxySource } from "./proxySourceFetcher.js";
import { screenProxy, SCREEN_TARGETS } from "./proxyScreening.js";

const DEFAULT_INTERVAL_MS = 30 * 60 * 1000;
const MAX_INTERVAL_MS = 6 * 60 * 60 * 1000;
const TICK_MS = 15_000;
const MAX_FETCH_PER_TICK = 2;

let timer = null;
let running = false;

function effectiveInterval(source) {
  const base = Number(source.intervalMs) > 0 ? Number(source.intervalMs) : DEFAULT_INTERVAL_MS;
  const backoff = Math.min(MAX_INTERVAL_MS, base * 2 ** (source.failStreak || 0));
  return backoff;
}

function isDue(source, now) {
  if (!source.lastFetchedAt) return true;
  const last = Date.parse(source.lastFetchedAt);
  if (Number.isNaN(last)) return true;
  return now - last >= effectiveInterval(source);
}

/**
 * One scheduler tick: scan active sources, refresh the ones that are due.
 * @param {{now?: number, fetchOne?: Function}} [opts] — `fetchOne` injected for tests.
 */
export async function runSchedulerTick(opts = {}) {
  const now = typeof opts.now === "number" ? opts.now : Date.now();
  // Screen-on-admit: only admit proxies that can actually reach an in-scope
  // provider, so the auto pool holds servable proxies (not dead ones).
  const fetchOne = opts.fetchOne || ((s) => refreshProxySource(s, { screen: screenProxy, screenProviders: Object.keys(SCREEN_TARGETS) }));

  const sources = await getProxySources({ isActive: true });
  const due = sources.filter((s) => isDue(s, now));

  let fetched = 0;
  for (const s of due) {
    if (fetched >= MAX_FETCH_PER_TICK) break;
    fetched += 1;
    try {
      await fetchOne(s);
    } catch {
      // a single source error is already handled inside refreshProxySource;
      // a throw here (unexpected) must not stop the loop from scanning the rest.
    }
  }
  return { scanned: sources.length, due: due.length, fetched };
}

export function startProxySourceScheduler() {
  if (running) return;
  running = true;
  const loop = async () => {
    if (!running) return;
    try {
      await runSchedulerTick();
    } catch {
      // keep the loop alive even if a tick throws unexpectedly
    }
    if (running) timer = setTimeout(loop, TICK_MS);
  };
  setImmediate(loop);
}

export function stopProxySourceScheduler() {
  running = false;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

export const isSchedulerRunning = () => running;
export const __config__ = { DEFAULT_INTERVAL_MS, MAX_INTERVAL_MS, TICK_MS, MAX_FETCH_PER_TICK };
