import { getProviderConnections, getProviderConnectionById, validateApiKey, updateProviderConnection, getSettings, getProxyPools } from "@/lib/localDb";
import { resolveConnectionProxyConfig, pickProxyPoolId } from "@/lib/network/connectionProxy";
import { reportEgressFailure } from "@/lib/network/proxyWorkingSet.js";
import { formatRetryAfter, checkFallbackError, isModelLockActive, buildModelLockUpdate, getEarliestModelLockUntil, getModelLockKey } from "open-sse/services/accountFallback.js";
import { MAX_RATE_LIMIT_COOLDOWN_MS, NETWORK_SHARED_COOLDOWN_MS, RETRY_AFTER_JITTER_MS, TOKENHARBOR_GENERIC_429_COOLDOWN_MS } from "open-sse/config/errorConfig.js";
import { resolveProviderId, FREE_PROVIDERS } from "@/shared/constants/providers.js";
import { getAntigravityQuotaCache, getAntigravityModelQuota } from "./antigravityQuota.js";
import { logProxyEvent } from "@/lib/network/proxyEvents.js";
import * as log from "../utils/logger.js";

// Mutex to prevent race conditions during account selection
let selectionMutex = Promise.resolve();

// ─── In-memory lock cache (mirrors DB modelLock_* so readers see writes immediately) ──────
// SQLite WAL + multiple code paths that reset locks via testStatus:"active" can cause
// a locked account to appear available again. This cache guarantees that once
// markAccountUnavailable writes a lock, getProviderCredentials (even in a new request)
// will honor it until the cooldown expires.
const lockCache = new Map(); // connectionId -> { lockKey -> expiryMs }

function cacheLock(connectionId, lockKey, cooldownMs) {
  if (!connectionId || !cooldownMs || cooldownMs <= 0) return;
  const entry = lockCache.get(connectionId) || {};
  const expiry = Date.now() + cooldownMs;
  if (!entry[lockKey] || entry[lockKey] < expiry) {
    entry[lockKey] = expiry;
    lockCache.set(connectionId, entry);
    // Amortized: only pay the O(entries) sweep occasionally, once the cache grows.
    if (lockCache.size > LOCK_CACHE_SWEEP_THRESHOLD) sweepLockCache();
  }
}

function isCachedLockActive(connectionId, lockKey) {
  const entry = lockCache.get(connectionId);
  if (!entry) return false;
  const expiry = entry[lockKey];
  if (!expiry) return false;
  if (expiry <= Date.now()) {
    delete entry[lockKey];
    if (Object.keys(entry).length === 0) lockCache.delete(connectionId);
    return false;
  }
  return true;
}

/** Check DB lock OR in-memory cache (covers WAL read lag & testStatus:"active" clobbers). */
function isLockActive(connection, model) {
  if (isModelLockActive(connection, model)) return true;
  if (model && isCachedLockActive(connection.id, `modelLock_${model}`)) return true;
  // Account-wide lock: isModelLockActive falls back to modelLock___all for the
  // DB side; mirror that fallback in the cache so a wiped DB lock still holds.
  return isCachedLockActive(connection.id, "modelLock___all");
}

function clearCachedLock(connectionId, lockKey) {
  const entry = lockCache.get(connectionId);
  if (!entry) return;
  delete entry[lockKey];
  if (Object.keys(entry).length === 0) lockCache.delete(connectionId);
}

// The cache is pruned lazily on access, so an entry for a connection that is
// locked once and then never touched again (deleted account, unused provider)
// would linger forever. Sweep when the cache grows past this size.
const LOCK_CACHE_SWEEP_THRESHOLD = 512;

function sweepLockCache() {
  const now = Date.now();
  for (const [connectionId, entry] of lockCache) {
    for (const k of Object.keys(entry)) {
      if (entry[k] <= now) delete entry[k];
    }
    if (Object.keys(entry).length === 0) lockCache.delete(connectionId);
  }
}

// ─── Per-connection write chain ──────────────────────────────────────────────
// Serialize DB + cache mutations for one connection so a success's
// clearAccountError can never clobber a lock that a concurrent failure's
// markAccountUnavailable just set (and vice versa). Writes for a given
// connection run strictly in order; the tail reference is dropped once it
// settles so the map stays bounded under churn.
const writeChains = new Map(); // connectionId -> Promise (tail of the chain)

function withConnectionWrite(connectionId, mutate) {
  if (!connectionId || connectionId === "noauth") return Promise.resolve().then(mutate);
  const prev = writeChains.get(connectionId) || Promise.resolve();
  const next = prev.then(mutate, mutate); // isolate: run even if the prior write rejected
  writeChains.set(connectionId, next);
  next.catch(() => {}).then(() => {
    if (writeChains.get(connectionId) === next) writeChains.delete(connectionId);
  });
  return next;
}

// Route a lock write through the per-connection chain and mirror it to the cache.
async function applyMarkWrite(connectionId, fields, cacheLockKey, cooldownMs) {
  await withConnectionWrite(connectionId, async () => {
    await updateProviderConnection(connectionId, fields);
    if (cacheLockKey && cooldownMs > 0) cacheLock(connectionId, cacheLockKey, cooldownMs);
  });
}

const GITHUB_MONTHLY_USAGE_LIMIT = "you've reached your additional usage limit for your plan";

function githubMonthlyResetMs(status, errorText, provider) {
  if (resolveProviderId(provider) !== "github" || Number(status) !== 402) return null;
  if (!String(errorText || "").toLowerCase().includes(GITHUB_MONTHLY_USAGE_LIMIT)) return null;
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
}

/**
 * Get provider credentials from localDb
 * Filters out unavailable accounts and returns the selected account based on strategy
 * @param {string} provider - Provider name
 * @param {Set<string>|string|null} excludeConnectionIds - Connection ID(s) to exclude (for retry with next account)
 * @param {string|null} model - Model name for per-model rate limit filtering
 */
export async function getProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  // Normalize to Set for consistent handling
  const excludeSet = excludeConnectionIds instanceof Set
    ? excludeConnectionIds
    : (excludeConnectionIds ? new Set([excludeConnectionIds]) : new Set());
  const preferredConnectionId = options?.preferredConnectionId || null;
  const requestedModel = options?.requestedModel || model;
  // Acquire mutex to prevent race conditions
  const currentMutex = selectionMutex;
  let resolveMutex;
  selectionMutex = new Promise(resolve => { resolveMutex = resolve; });

  try {
    await currentMutex;

    // Resolve alias to provider ID (e.g., "kc" -> "kilocode")
    const providerId = resolveProviderId(provider);

    // Inject a virtual connection for no-auth free providers (with optional proxy pool from settings)
    if (FREE_PROVIDERS[providerId]?.noAuth) {
      const settings = await getSettings();
      const override = (settings.providerStrategies || {})[providerId] || {};
      const strategy = override.rotateStrategy || "none";
      let pickedId = override.proxyPoolId || null;
      if (strategy !== "none") {
        const allPools = await getProxyPools({ isActive: true });
        const poolIds = allPools.filter(p => p.proxyUrl).map(p => p.id);
        pickedId = pickProxyPoolId(poolIds, strategy, providerId);
      }
      const resolvedProxy = await resolveConnectionProxyConfig({ proxyPoolId: pickedId || "" }, { providerId });

      return {
        id: "noauth",
        connectionName: "Public",
        isActive: true,
        accessToken: "public",
        providerSpecificData: {
          connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
          connectionProxyUrl: resolvedProxy.connectionProxyUrl,
          connectionNoProxy: resolvedProxy.connectionNoProxy,
          connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
          vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
          strictProxy: resolvedProxy.strictProxy === true,
          strictTls: resolvedProxy.strictTls === true,
        },
        // In-flight slot for the picked working-set entry (auto pools only).
        // The chat handler releases it when the request settles; the lease also
        // self-expires, so a lost release can never leak accounting.
        proxyLease: resolvedProxy.proxyLeaseId || null,
        multiLeaseId: resolvedProxy.multiLeaseId || null,
      };
    }

    const connections = await getProviderConnections({ provider: providerId, isActive: true });
    log.debug("AUTH", `${provider} | total connections: ${connections.length}, excludeIds: ${excludeSet.size > 0 ? [...excludeSet].join(",") : "none"}, model: ${model || "any"}`);

    if (connections.length === 0) {
      log.warn("AUTH", `No credentials for ${provider}`);
      return null;
    }

    // Antigravity quota cache is lazy: only populated after that account returns 409/429.
    const isAntigravity = providerId === "antigravity";
    const antigravityQuotaCache = isAntigravity && model ? getAntigravityQuotaCache() : null;

    // Filter out model-locked, excluded, and Antigravity quota-exhausted connections.
    let availableConnections = connections.filter(c => {
      if (excludeSet.has(c.id)) return false;
      if (isLockActive(c, model)) return false;
      const enabled = c.providerSpecificData?.enabledModels;
      if (providerId === "codex" && Array.isArray(enabled) && enabled.length && requestedModel && !enabled.includes(requestedModel)) return false;
      // Antigravity: skip if live quota exhausted for this model
      if (isAntigravity && model && antigravityQuotaCache) {
        const connQuotas = antigravityQuotaCache.get(c.id);
        const quota = getAntigravityModelQuota(connQuotas, model) || connQuotas?.[model];
        if (quota && quota.remainingPercentage <= 0 && quota.resetAt && new Date(quota.resetAt).getTime() > Date.now()) {
          const account = c.id?.slice(0, 8) || "unknown";
          log.info("AG_QUOTA", `${account} | CACHE_BLOCK ${model} — skip upstream until ${quota.resetAt}`);
          return false;
        }
      }
      return true;
    });

    log.debug("AUTH", `${provider} | available: ${availableConnections.length}/${connections.length}`);
    connections.forEach(c => {
      const excluded = excludeSet.has(c.id);
      const locked = isLockActive(c, model);
      if (excluded || locked) {
        const lockUntil = getEarliestModelLockUntil(c);
        log.debug("AUTH", `  → ${c.id?.slice(0, 8)} | ${excluded ? "excluded" : ""} ${locked ? `modelLocked(${model}) until ${lockUntil}` : ""}`);
      }
    });

    if (availableConnections.length === 0) {
      // Find earliest persistent lock or lazy Antigravity quota-cache reset for retry timing.
      const lockedConns = connections.filter(c => isModelLockActive(c, model));
      const expiries = lockedConns.map(c => getEarliestModelLockUntil(c)).filter(Boolean);
      if (isAntigravity && model && antigravityQuotaCache) {
        connections.forEach((c) => {
          const connQuotas = antigravityQuotaCache.get(c.id);
          const quota = getAntigravityModelQuota(connQuotas, model) || connQuotas?.[model];
          const resetAt = quota?.resetAt;
          if (resetAt && new Date(resetAt).getTime() > Date.now()) expiries.push(resetAt);
        });
      }
      const earliest = expiries.sort()[0] || null;
      if (earliest) {
        // Spread the retry so a fleet of clients that all got the same 503 do
        // not re-fire in one burst (thundering herd). The spread is forward-only
        // (retry later, never earlier) and bounded by RETRY_AFTER_JITTER_MS.
        const jitterMs = RETRY_AFTER_JITTER_MS > 0
          ? Math.floor(Math.random() * RETRY_AFTER_JITTER_MS)
          : 0;
        const jittered = new Date(new Date(earliest).getTime() + jitterMs).toISOString();
        const earliestConn = lockedConns[0];
        log.warn("AUTH", `${provider} | all ${connections.length} accounts locked for ${model || "all"} (${formatRetryAfter(jittered)}) | lastError=${earliestConn?.lastError?.slice(0, 50)}`);
        return {
          allRateLimited: true,
          retryAfter: jittered,
          retryAfterHuman: formatRetryAfter(jittered),
          lastError: earliestConn?.lastError || null,
          lastErrorCode: earliestConn?.errorCode || null
        };
      }
      log.warn("AUTH", `${provider} | all ${connections.length} accounts unavailable`);
      return null;
    }

    const settings = await getSettings();
    // Per-provider strategy overrides global setting
    const providerOverride = (settings.providerStrategies || {})[providerId] || {};
    const strategy = providerOverride.fallbackStrategy || settings.fallbackStrategy || "fill-first";

    let connection;
    // Pin to preferred connection if specified and available
    if (preferredConnectionId) {
      connection = availableConnections.find((c) => c.id === preferredConnectionId);
      if (connection) {
        log.info("AUTH", `${provider} | pinned to ${connection.id?.slice(0, 8)} (${connection.name || connection.email || "unnamed"})`);
      }
    }
    if (connection) {
      // skip strategy
    } else if (strategy === "round-robin") {
      const stickyLimit = providerOverride.stickyRoundRobinLimit || settings.stickyRoundRobinLimit || 3;

      // Sort by lastUsed (most recent first) to find current candidate
      const byRecency = [...availableConnections].sort((a, b) => {
        if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
        if (!a.lastUsedAt) return 1;
        if (!b.lastUsedAt) return -1;
        return new Date(b.lastUsedAt) - new Date(a.lastUsedAt);
      });

      const current = byRecency[0];
      const currentCount = current?.consecutiveUseCount || 0;

      if (current && current.lastUsedAt && currentCount < stickyLimit) {
        // Stay with current account
        connection = current;
        // Update lastUsedAt and increment count (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: (connection.consecutiveUseCount || 0) + 1
        });
      } else {
        // Pick the least recently used (excluding current if possible)
        const sortedByOldest = [...availableConnections].sort((a, b) => {
          if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
          if (!a.lastUsedAt) return -1;
          if (!b.lastUsedAt) return 1;
          return new Date(a.lastUsedAt) - new Date(b.lastUsedAt);
        });

        connection = sortedByOldest[0];

        // Update lastUsedAt and reset count to 1 (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: 1
        });
      }
    } else {
      // Default: fill-first (already sorted by priority in getProviderConnections)
      connection = availableConnections[0];
    }

    const resolvedProxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {}, { providerId });

    return {
      authType: connection.authType,
      apiKey: connection.apiKey,
      accessToken: connection.accessToken,
      refreshToken: connection.refreshToken,
      idToken: connection.idToken,
      expiresAt: connection.expiresAt,
      expiresIn: connection.expiresIn,
      lastRefreshAt: connection.lastRefreshAt,
      projectId: connection.projectId,
      connectionName: connection.displayName || connection.name || connection.email || connection.id,
      copilotToken: connection.providerSpecificData?.copilotToken,
      providerSpecificData: {
        ...(connection.providerSpecificData || {}),
        connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
        connectionProxyUrl: resolvedProxy.connectionProxyUrl,
        connectionNoProxy: resolvedProxy.connectionNoProxy,
        connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
        vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
        strictProxy: resolvedProxy.strictProxy === true,
        strictTls: resolvedProxy.strictTls === true,
      },
      connectionId: connection.id,
      // In-flight slot for the picked working-set entry (auto pools only),
      // released by the chat handler when the request settles (and it also
      // self-expires, so a lost release never leaks accounting).
      proxyLease: resolvedProxy.proxyLeaseId || null,
      // Include current status for optimization check
      testStatus: connection.testStatus,
      lastError: connection.lastError,
      // Pass full connection for clearAccountError to read modelLock_* keys
      _connection: connection
    };
  } finally {
    if (resolveMutex) resolveMutex();
  }
}

/**
 * Mark account+model as unavailable — locks modelLock_${model} in DB.
 * All errors (429, 401, 5xx, etc.) lock per model, not per account.
 * @param {string} connectionId
 * @param {number} status - HTTP status code from upstream
 * @param {string} errorText
 * @param {string|null} provider
 * @param {string|null} model - The specific model that triggered the error
 * @returns {{ shouldFallback: boolean, cooldownMs: number }}
 */
export async function markAccountUnavailable(connectionId, status, errorText, provider = null, model = null, resetsAtMs = null) {
  const lowerErrorEarly = errorText ? (typeof errorText === "string" ? errorText : JSON.stringify(errorText)).toLowerCase() : "";
  // Free providers run on the virtual "noauth" connection — there is no account
  // to lock — but the 429 policy still applies. opencode free lane:
  // FreeUsageLimitError is IP-based, so rotate the egress IP instead of
  // surfacing the failure (docs/free-proxy-pool.md §9.2). Budget + stop condition
  // are enforced by the caller's rotate loop (chat.js, MAX_EGRESS_ROTATES).
  if (!connectionId || connectionId === "noauth") {
    if (status === 429 && /opencode/i.test(provider || "") && /freedusagelimiterror|free usage limit/.test(lowerErrorEarly)) {
      logProxyEvent({
        level: "warn",
        code: "ROTATE_EGRESS",
        scope: "opencode",
        message: `FreeUsageLimitError → rotating egress IP`,
      });
      // Cool the burned egress IP so the next pick lands on a different one.
      reportEgressFailure({ providerId: "opencode" });
      log.warn("AUTH", `opencode free lane 429 (FreeUsageLimitError) → rotate egress IP [${status}]`);
      if (status && lowerErrorEarly) console.error(`❌ ${provider} [${status}]: ${errorText ? String(errorText).slice(0, 200) : ""}`);
      return { shouldFallback: false, retryWithRotate: true, cooldownMs: 0 };
    }
    return { shouldFallback: false, cooldownMs: 0 };
  }
  const connections = await getProviderConnections({ provider });
  const conn = connections.find(c => c.id === connectionId);
  const backoffLevel = conn?.backoffLevel || 0;

  const lowerError = errorText ? (typeof errorText === "string" ? errorText : JSON.stringify(errorText)).toLowerCase() : "";
  const providerSpecificData = conn?.providerSpecificData || {};
  const baseUrl = (providerSpecificData?.baseUrl || "").toLowerCase();
  const isTokenharbor = /tokenharbor/i.test((conn?.displayName || conn?.name || "").toString()) || /tokenharbor/i.test(baseUrl) || provider === "tokenharbor";

  // --- tokenharbor-specific rate limit pauses (strict to tokenharbor only) ---
  if (isTokenharbor && lowerError) {
    // "You can send your next request in 1h 30m 18 s." -> exact cooldown
    // Handles all spacing/abbrev variations: 1h30m18s, 30min18s, 99h, 1 hour 30 minutes 18 seconds
    // When no duration is captured (e.g. "in ." with no numbers), falls through to generic 429 5-min.
    const nextReqMatch = lowerError.match(/you can send your next request in\s+(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:in(?:utes?)?)?\s*)?(?:(\d+)\s*s(?:ec(?:ons?|s)?)?)?/i);
    if (nextReqMatch && (nextReqMatch[1] || nextReqMatch[2] || nextReqMatch[3])) {
      const hours = Number(nextReqMatch[1] || 0);
      const minutes = Number(nextReqMatch[2] || 0);
      const seconds = Number(nextReqMatch[3] || 0);
      const cooldownMs = hours * 3600000 + minutes * 60000 + seconds * 1000;
      const reason = (typeof errorText === "string" ? errorText : JSON.stringify(errorText)).slice(0, 200);

      await applyMarkWrite(connectionId, {
        ...buildModelLockUpdate(null, cooldownMs),
        testStatus: "unavailable",
        lastError: reason,
        errorCode: status,
        lastErrorAt: new Date().toISOString(),
        backoffLevel: 0
      }, "modelLock___all", cooldownMs);
      log.warn("AUTH", `${conn?.displayName || conn?.name || conn?.email || connectionId.slice(0, 8)} tokenharbor rate-limit pause for ${Math.round(cooldownMs / 1000)}s (next request in ${hours}h ${minutes}m ${seconds}s) [${status}]`);
      if (status && reason) console.error(`❌ ${provider} [${status}]: ${reason}`);
      return { shouldFallback: true, cooldownMs };
    }

    // "many free accounts are sharing this network address" → IP/subnet flagged
    // Rotate to a different egress IP (don't lock the account — it's healthy).
    if (lowerError.includes("many free accounts are sharing this network")) {
      const reason = (typeof errorText === "string" ? errorText : JSON.stringify(errorText)).slice(0, 200);
      // Log but don't lock — the resolver rotation will pick a fresh egress IP.
      logProxyEvent({
        level: "warn",
        code: "ROTATE_EGRESS",
        scope: "tokenharbor",
        message: `shared-network 429 → rotating egress IP`,
      });
      // This egress IP is burned for the provider: cool the entry down so the
      // next pick lands on a different one (working-set circuit breaker).
      reportEgressFailure({ providerId: resolveProviderId(provider) });
      log.warn("AUTH", `${conn?.displayName || conn?.name || conn?.email || connectionId.slice(0, 8)} tokenharbor shared-network 429 → rotate egress IP [${status}]`);
      if (status && reason) console.error(`❌ ${provider} [${status}]: ${reason}`);
      return { shouldFallback: false, retryWithRotate: true, cooldownMs: 0 };
    }

    // Generic 429 on tokenharbor (no "next request in <dur>" and not the
    // shared-network message): TokenHarbor free keys are rate-limited PER-KEY,
    // so lock the ACCOUNT (per-key, not per-IP) for a bounded window. This keeps
    // a 429ing key out of rotation until the window passes; the shared-network
    // case above is the only one still treated as IP-level (rotates egress).
    if (status === 429) {
      const cooldownMs = TOKENHARBOR_GENERIC_429_COOLDOWN_MS;
      const reason = (typeof errorText === "string" ? errorText : JSON.stringify(errorText)).slice(0, 200);
      await applyMarkWrite(connectionId, {
        ...buildModelLockUpdate(null, cooldownMs),
        testStatus: "unavailable",
        lastError: reason,
        errorCode: status,
        lastErrorAt: new Date().toISOString(),
        backoffLevel: 0
      }, "modelLock___all", cooldownMs);
      log.warn("AUTH", `${conn?.displayName || conn?.name || conn?.email || connectionId.slice(0, 8)} tokenharbor generic 429 (per-key) → account pause for ${Math.round(cooldownMs / 1000)}s [${status}]`);
      if (status && reason) console.error(`❌ ${provider} [${status}]: ${reason}`);
      return { shouldFallback: true, cooldownMs };
    }
  }

  // --- agnesai-specific rate limit pauses (strict to agnes/agnesai only) ---
  const isAgnesai = /agnes/i.test((conn?.displayName || conn?.name || "").toString())
    || /agnes/i.test(baseUrl)
    || provider === "agnes" || provider === "agnesai";

  if (isAgnesai && lowerError) {
    const now = new Date();

    // "Try again after 11:08:14" → exact clock-time cooldown (most precise)
    const tryAfterMatch = lowerError.match(/try again after\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/i);
    if (tryAfterMatch) {
      const h = Number(tryAfterMatch[1] || 0);
      const m = Number(tryAfterMatch[2] || 0);
      const s = Number(tryAfterMatch[3] || 0);

      const target = new Date(now);
      target.setHours(h, m, s, 0);

      // If target is already past (clock crossed midnight or system clock ahead), add 24 h
      let cooldownMs = target.getTime() - now.getTime();
      if (cooldownMs <= 0) cooldownMs += 24 * 60 * 60 * 1000;

      const reason = (typeof errorText === "string" ? errorText : JSON.stringify(errorText)).slice(0, 200);
      await applyMarkWrite(connectionId, {
        ...buildModelLockUpdate(null, cooldownMs),
        testStatus: "unavailable",
        lastError: reason,
        errorCode: status,
        lastErrorAt: new Date().toISOString(),
        backoffLevel: 0
      }, "modelLock___all", cooldownMs);
      log.warn("AUTH", `${conn?.displayName || conn?.name || conn?.email || connectionId.slice(0, 8)} agnesai rate-limit pause for ${Math.round(cooldownMs / 1000)}s (try again after ${tryAfterMatch[1]}:${tryAfterMatch[2]}${tryAfterMatch[3] ? ":" + tryAfterMatch[3] : ""}) [${status}]`);
      if (status && reason) console.error(`❌ ${provider} [${status}]: ${reason}`);
      return { shouldFallback: true, cooldownMs };
    }

    // "limited to 1 request every 3 minutes" → N-minute cooldown
    const everyMinMatch = lowerError.match(/limited to\s+\d+\s+request every\s+(\d+)\s*min/i);
    if (everyMinMatch) {
      const minutes = Number(everyMinMatch[1] || 3);
      const cooldownMs = minutes * 60 * 1000;
      const reason = (typeof errorText === "string" ? errorText : JSON.stringify(errorText)).slice(0, 200);
      await applyMarkWrite(connectionId, {
        ...buildModelLockUpdate(null, cooldownMs),
        testStatus: "unavailable",
        lastError: reason,
        errorCode: status,
        lastErrorAt: new Date().toISOString(),
        backoffLevel: 0
      }, "modelLock___all", cooldownMs);
      log.warn("AUTH", `${conn?.displayName || conn?.name || conn?.email || connectionId.slice(0, 8)} agnesai rate-limit pause for ${minutes}m [${status}]`);
      if (status && reason) console.error(`❌ ${provider} [${status}]: ${reason}`);
      return { shouldFallback: true, cooldownMs };
    }

    // Generic 429 on agnesai: use 1-minute pause (typical default window)
    if (status === 429) {
      const cooldownMs = 60 * 1000;
      const reason = (typeof errorText === "string" ? errorText : JSON.stringify(errorText)).slice(0, 200);
      await applyMarkWrite(connectionId, {
        ...buildModelLockUpdate(null, cooldownMs),
        testStatus: "unavailable",
        lastError: reason,
        errorCode: status,
        lastErrorAt: new Date().toISOString(),
        backoffLevel: 0
      }, "modelLock___all", cooldownMs);
      log.warn("AUTH", `${conn?.displayName || conn?.name || conn?.email || connectionId.slice(0, 8)} agnesai generic 429 pause for 1m [${status}]`);
      if (status && reason) console.error(`❌ ${provider} [${status}]: ${reason}`);
      return { shouldFallback: true, cooldownMs };
    }
  }

  // GitHub premium-request exhaustion is account-wide until the next UTC month.
  const githubResetAtMs = githubMonthlyResetMs(status, errorText, provider);

  // Provider-specific precise cooldown (e.g. codex usage_limit_reached resets_at) overrides backoff
  let shouldFallback, cooldownMs, newBackoffLevel, accountScoped = false;
  if (githubResetAtMs) {
    shouldFallback = true;
    cooldownMs = githubResetAtMs - Date.now();
    newBackoffLevel = 0;
    accountScoped = true;
  } else if (resetsAtMs && resetsAtMs > Date.now()) {
    shouldFallback = true;
    // Antigravity quota API provides exact per-model resetAt. Do not truncate it.
    cooldownMs = resolveProviderId(provider) === "antigravity"
      ? resetsAtMs - Date.now()
      : Math.min(resetsAtMs - Date.now(), MAX_RATE_LIMIT_COOLDOWN_MS);
    newBackoffLevel = 0;
    accountScoped = false;
  } else {
    ({ shouldFallback, cooldownMs, newBackoffLevel, accountScoped } = checkFallbackError(status, errorText, backoffLevel, resolveProviderId(provider)));
  }
  if (!shouldFallback) return { shouldFallback: false, cooldownMs: 0 };

  const reason = typeof errorText === "string" ? errorText.slice(0, 200) : "Provider error";
  // accountScoped=true → lock entire account (modelLock___all); false → per-model (modelLock_<model>)
  const lockModel = accountScoped ? null : model;
  const lockUpdate = buildModelLockUpdate(lockModel, cooldownMs);
  const lockKey = getModelLockKey(lockModel);

  await applyMarkWrite(connectionId, {
    ...lockUpdate,
    testStatus: "unavailable",
    lastError: reason,
    errorCode: status,
    lastErrorAt: new Date().toISOString(),
    backoffLevel: newBackoffLevel ?? backoffLevel
  }, lockKey, cooldownMs);

  const connName = conn?.displayName || conn?.name || conn?.email || connectionId.slice(0, 8);
  log.warn("AUTH", `${connName} locked ${lockKey} for ${Math.round(cooldownMs / 1000)}s [${status}]`);

  if (provider && status && reason) {
    console.error(`❌ ${provider} [${status}]: ${reason}`);
  }

  return { shouldFallback: true, cooldownMs };
}

/**
 * Count how many accounts for a provider are currently locked (DB or cache).
 * Used by the circuit breaker to abort fallback when >50% are locked.
 * @returns {Promise<{ locked: number, total: number }>}
 */
export async function countLockedAccounts(provider, model) {
  const providerId = resolveProviderId(provider);
  const connections = await getProviderConnections({ provider: providerId, isActive: true });
  let locked = 0;
  for (const c of connections) {
    if (isLockActive(c, model)) locked++;
  }
  return { locked, total: connections.length };
}

/**
 * Clear account error status on successful request.
 * - Clears modelLock_${model} (the model that just succeeded)
 * - Lazy-cleans any other expired modelLock_* keys
 * - Resets error state only if no active locks remain
 * @param {string} connectionId
 * @param {object} currentConnection - credentials object (has _connection) or raw connection
 * @param {string|null} model - model that succeeded
 */
export async function clearAccountError(connectionId, currentConnection, model = null) {
  if (!connectionId || connectionId === "noauth") return;
  await withConnectionWrite(connectionId, async () => {
    // Re-read the live row so a lock set by a concurrent mark (which runs in the
    // same per-connection chain, just before us) is honored instead of clobbered
    // by a stale snapshot. Fall back to the caller's snapshot when a fresh read is
    // unavailable (e.g. unit tests that don't mock getProviderConnectionById).
    let fresh = null;
    try {
      fresh = getProviderConnectionById ? await getProviderConnectionById(connectionId) : null;
    } catch {
      fresh = null;
    }
    const conn = fresh || currentConnection._connection || currentConnection;
    const now = Date.now();
    const allLockKeys = Object.keys(conn).filter(k => k.startsWith("modelLock_"));

    if (!conn.testStatus && !conn.lastError && allLockKeys.length === 0) return;

    // Keys to clear: current model's lock + all naturally expired locks.
    // NOTE: modelLock___all is NOT cleared just because a different model succeeded —
    // an account-wide rate-limit pause (e.g. Token Harbor) must expire on its own
    // timestamp. A success on another model does not prove the rate-limit window has
    // passed. Only clear modelLock___all when its expiry timestamp has passed.
    const keysToClear = allLockKeys.filter(k => {
      if (model && k === `modelLock_${model}`) return true; // succeeded model's per-model lock
      // Other locks (including modelLock___all): clear only if naturally expired
      const expiry = conn[k];
      return expiry && new Date(expiry).getTime() <= now;
    });

    if (keysToClear.length === 0 && conn.testStatus !== "unavailable" && !conn.lastError) return;

    // Check if any active locks remain after clearing
    const remainingActiveLocks = allLockKeys.filter(k => {
      if (keysToClear.includes(k)) return false;
      const expiry = conn[k];
      return expiry && new Date(expiry).getTime() > now;
    });

    const clearObj = Object.fromEntries(keysToClear.map(k => [k, null]));

    // Mirror the DB clear in the in-memory cache so a cleared lock is re-routable.
    for (const k of keysToClear) clearCachedLock(connectionId, k);

    // Only reset error state if no active locks remain
    if (remainingActiveLocks.length === 0) {
      Object.assign(clearObj, {
        testStatus: "active",
        lastError: null,
        errorCode: null,
        lastErrorAt: null,
        backoffLevel: 0
      });
    }

    await updateProviderConnection(connectionId, clearObj);
  });
}

/**
 * Extract API key from request headers
 */
export function extractApiKey(request) {
  // Check Authorization header first
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.slice(7);
  }

  // Check Anthropic x-api-key header
  const xApiKey = request.headers.get("x-api-key");
  if (xApiKey) {
    return xApiKey;
  }

  return null;
}

/**
 * Validate API key (optional - for local use can skip)
 */
export async function isValidApiKey(apiKey) {
  if (!apiKey) return false;
  return await validateApiKey(apiKey);
}
