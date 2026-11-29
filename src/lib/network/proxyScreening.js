// Per-provider screening (docs/free-proxy-pool.md §2.3, §7): verify a candidate
// proxy can actually reach the real targets (CONNECT + full TLS) before it is
// admitted into the auto pool, so the working set only ever contains proxies
// that can serve a provider.
//
// The pure core (`evaluateScreen`) is dependency-free and unit-testable; the
// default probe uses an undici ProxyAgent and is injectable so tests never hit
// the network.

// host the screen connects to, per provider in scope.
import { getProbeDispatcher, getUndiciFetch } from "open-sse/utils/proxyFetch.js";

export const SCREEN_TARGETS = {
  opencode: "https://opencode.ai",
  tokenharbor: "https://tokenharbor.ai",
};

export const DEFAULT_MAX_LATENCY_MS = 5000;

/**
 * Fold per-target probe results into a verdict.
 * @param {{ targets: Record<string,{ok:boolean,status?:number,latencyMs?:number,reason?:string}>, maxLatencyMs?: number }} p
 * @returns {{ ok: boolean, usableFor: string[], latencyMs: number|null, failures: Array<{provider:string,reason:string,latencyMs?:number}> }}
 */
export function evaluateScreen({ targets, maxLatencyMs = DEFAULT_MAX_LATENCY_MS } = {}) {
  const usableFor = [];
  const failures = [];
  const latencies = [];
  for (const [provider, r] of Object.entries(targets || {})) {
    const tooSlow = Number.isFinite(r?.latencyMs) && r.latencyMs > maxLatencyMs;
    if (r?.ok && !tooSlow) {
      usableFor.push(provider);
      latencies.push(r.latencyMs ?? 0);
    } else {
      failures.push({
        provider,
        reason: !r?.ok ? (r?.reason || "unreachable") : "too slow",
        latencyMs: r?.latencyMs,
      });
    }
  }
  return {
    ok: usableFor.length > 0,
    usableFor,
    latencyMs: usableFor.length ? Math.min(...latencies) : null,
    failures,
  };
}

/**
 * Default (real) probe: reach each provider target through the proxy and measure
 * latency. Uses a shared probe dispatcher (isolated from request-path cache).
 */
export async function defaultProbeTargets(proxyUrl, providers, { maxLatencyMs = DEFAULT_MAX_LATENCY_MS, fetchImpl = null } = {}) {
  const dispatcher = await getProbeDispatcher(proxyUrl, false);
  // Fetch through the package's own undici instance (dispatcher-compatible), or a
  // test-injected fetch. `fetchImpl` is injectable only for tests — the real path
  // MUST resolve undici's fetch; a bare undefined identifier here silently fails
  // every probe (each candidate looks unreachable → the working set never fills).
  const doFetch = fetchImpl || await getUndiciFetch();
  const list = providers && providers.length ? providers : Object.keys(SCREEN_TARGETS);
  const targets = {};
  for (const provider of list) {
    const base = SCREEN_TARGETS[provider];
    if (!base) continue;
    const url = `${base}/?s=${Math.random().toString(36).slice(2, 10)}`; // cache-bust
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), maxLatencyMs);
    const t0 = Date.now();
    try {
      const res = await doFetch(url, {
        method: "HEAD",
        dispatcher,
        redirect: "manual",
        signal: controller.signal,
        headers: { "User-Agent": "9Router" },
      });
      targets[provider] = { ok: true, status: res.status, latencyMs: Date.now() - t0 };
      res.body?.cancel?.().catch?.(() => {});
    } catch (error) {
      targets[provider] = { ok: false, latencyMs: Date.now() - t0, reason: String(error?.code || error?.message || error) };
    } finally {
      clearTimeout(timer);
    }
  }
  return targets;
}

/**
 * Screen a candidate proxy across the in-scope providers.
 * @param {string} proxyUrl
 * @param {{providers?: string[], maxLatencyMs?: number, probe?: Function}} [opts]
 *   `probe` is injectable: `async (proxyUrl, providers, { maxLatencyMs }) => targets`.
 */
export async function screenProxy(proxyUrl, opts = {}) {
  const providers = opts.providers;
  const maxLatencyMs = opts.maxLatencyMs ?? DEFAULT_MAX_LATENCY_MS;
  const probe = opts.probe || defaultProbeTargets;
  const targets = await probe(proxyUrl, providers, { maxLatencyMs, fetchImpl: opts.fetchImpl });
  return evaluateScreen({ targets, maxLatencyMs });
}
