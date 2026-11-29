// Auto-sourcing: pull a proxy list from a URL source and admit new proxies.
// (docs/free-proxy-pool.md P1)
//
// Reuse over rebuild:
//   - SSRF-safe fetch  -> fetchPublic (src/shared/utils/ssrfGuard.js), NOT a custom fetch.
//   - pool store      -> createProxyPool with origin:"auto"
//   - dedup           -> proxyIdentityKey (host:port + creds)
//   - log             -> logProxyEvent (curated, not per-line)
//
// The pure core (`processFetchedList`) is dependency-free and unit-testable;
// `refreshProxySource` wraps it with I/O and injectable deps.

import { createHash } from "node:crypto";
import { fetchPublic } from "@/shared/utils/ssrfGuard.js";
import {
  getProxyPools,
  createProxyPool,
  getProxySourceById,
  updateProxySource,
} from "@/lib/localDb.js";
import { parseProxyList, proxyIdentityKey } from "./proxyListParser.js";
import { logProxyEvent } from "./proxyEvents.js";
import { addVerifiedEntry, addCandidate } from "./proxyWorkingSet.js";

const DEFAULT_MAX_ADMIT = 500;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 8000;

function sha1(text) {
  return createHash("sha1").update(String(text ?? "")).digest("hex");
}

/** Default: read the existing pool identity keys so we don't re-admit dupes. */
async function defaultExistingKeys() {
  const pools = await getProxyPools();
  const keys = new Set();
  for (const p of pools) if (p?.proxyUrl) keys.add(proxyIdentityKey(p.proxyUrl));
  return keys;
}

/** Default: admit one auto pool entry. */
async function defaultAdmit(entry, sourceId, opts = {}) {
  return createProxyPool({
    name: entry.name,
    proxyUrl: entry.proxyUrl,
    noProxy: "",
    type: "http",
    origin: "auto",
    sourceId,
    usableFor: opts.usableFor || null,
    latencyMs: opts.latencyMs ?? null,
    isActive: true,
    strictProxy: false,
    testStatus: "unknown",
  });
}

/**
 * Pure: hash-check + parse + dedup + candidate selection. No I/O.
 *
 * @returns {{status, newCount, invalidCount, hash, newEntries}}
 */
export function processFetchedList({ body, knownHash, existingKeys, maxAdmit = DEFAULT_MAX_ADMIT }) {
  const text = String(body ?? "");
  const hash = sha1(text);
  if (knownHash && knownHash === hash) {
    return { status: "skipped-same", newCount: 0, invalidCount: 0, hash, newEntries: [] };
  }

  const { entries, invalid } = parseProxyList(text);
  const seen = new Set(existingKeys || []);
  const newEntries = [];
  for (const e of entries) {
    const key = proxyIdentityKey(e.proxyUrl);
    if (seen.has(key)) continue;
    seen.add(key);
    newEntries.push(e);
    if (newEntries.length >= maxAdmit) break;
  }
  return { status: "fetched", newCount: newEntries.length, invalidCount: invalid.length, hash, newEntries };
}

/**
 * I/O wrapper: fetch a source, admit new proxies, update the source's scheduling state.
 *
 * @param {{id:string, url:string, headers?:object|null, contentHash?:string|null}} source
 * @param {object} [deps]
 * @param {fetchPublic} [deps.fetchImpl]     inject a fetch for tests
 * @param {() => Promise<Set<string>>} [deps.getExistingKeys]
 * @param {(entry, sourceId) => Promise} [deps.admit]
 * @returns {{status, newCount, invalidCount, source?}}
 */
export async function refreshProxySource(source, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetchPublic;
  const getExistingKeys = deps.getExistingKeys || defaultExistingKeys;
  const admit = deps.admit || defaultAdmit;
  const screen = deps.screen || null; // null → no screening (back-compat for tests)

  if (!source?.url) return { status: "error", error: "source.url is required", newCount: 0 };

  let res;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    res = await fetchImpl(source.url, {
      signal: controller.signal,
      headers: source.headers || undefined,
    });
    clearTimeout(timer);
  } catch (error) {
    const updated = await updateProxySource(source.id, { failStreak: (source.failStreak || 0) + 1, state: "error", lastFetchedAt: new Date().toISOString() });
    logProxyEvent({ level: "warn", code: "SOURCE_ERROR", scope: source.id, message: `source error — ${String(error?.message || error).slice(0, 120)}` });
    return { status: "error", error: String(error?.message || error), source: updated, newCount: 0 };
  }

  const contentType = res.headers?.get?.("content-type") || "";
  const etag = res.headers?.get?.("etag") || null;
  const text = await res.text().catch(() => "");
  if (text.length > MAX_BODY_BYTES) {
    return { status: "error", error: `body too large (${text.length} bytes)`, newCount: 0 };
  }

  const existingKeys = await getExistingKeys();
  const result = processFetchedList({
    body: text,
    knownHash: source.contentHash,
    existingKeys,
  });

  let admitted = 0;
  if (result.status === "fetched") {
    for (const entry of result.newEntries) {
      // Screen-on-admit (only when a screener is wired in): a candidate that
      // can't reach any in-scope provider is NOT admitted, so the auto pool
      // never holds a proxy that can't actually serve a request.
      let verdict = null;
      if (screen) {
        try {
          verdict = await screen(entry.proxyUrl, { providers: deps.screenProviders });
        } catch {
          verdict = { ok: false };
        }
      }
      if (verdict && !verdict.ok) continue;

      try {
        const pool = await admit(entry, source.id, {
          usableFor: verdict?.usableFor || null,
          latencyMs: verdict?.latencyMs ?? null,
        });
        admitted += 1;
        if (pool?.id) {
          // Screen-on-admit invariant: only register as VERIFIED when a screener
          // actually confirmed the proxy. An unscreened admission (screen=null)
          // stays a candidate — the working-set tick verifies it before it is
          // ever served ("never serve an unverified proxy", docs §5 hard invariant).
          if (screen && verdict?.ok) {
            addVerifiedEntry({
              id: pool.id,
              proxyUrl: entry.proxyUrl,
              type: pool.type,
              usableFor: verdict?.usableFor || null,
              latencyMs: verdict?.latencyMs ?? null,
              sourceId: source.id,
            });
          } else {
            addCandidate({
              id: pool.id,
              proxyUrl: entry.proxyUrl,
              type: pool.type,
              usableFor: null,
              latencyMs: null,
              sourceId: source.id,
            });
          }
        }
      } catch {
        // A single bad entry must not sink the whole refresh.
      }
    }
  }

  const updated = await updateProxySource(source.id, {
    failStreak: 0,
    state: "active",
    lastFetchedAt: new Date().toISOString(),
    contentHash: result.hash,
    etag,
    newCount: admitted,
    admitRate: result.newCount ? (admitted / result.newCount) : null,
  });

  if (admitted > 0) {
    logProxyEvent({ level: "info", code: "SOURCE_ADDED", scope: source.id, message: `source ${admitted} new proxies` });
  } else if (result.status === "fetched" && result.invalidCount > 0) {
    logProxyEvent({ level: "warn", code: "SOURCE_EMPTY_YIELD", scope: source.id, message: `source ${result.invalidCount} unparseable lines` });
  }

  return { status: result.status, newCount: admitted, invalidCount: result.invalidCount, source: updated };
}

/** Read + refresh one source by id (uses real I/O + store). */
export async function refreshSourceById(id) {
  const source = await getProxySourceById(id);
  if (!source) return null;
  return refreshProxySource(source);
}

export const __defaults__ = { DEFAULT_MAX_ADMIT, MAX_BODY_BYTES, FETCH_TIMEOUT_MS };
