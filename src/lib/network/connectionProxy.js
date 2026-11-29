import { getProxyPoolById, getProxyPools } from "@/models";
import { isWorkingSetEnabled, selectEntry, getAutoSourcingMode } from "./proxyWorkingSet.js";
import { logProxyEvent } from "./proxyEvents.js";

// Safely normalize any value into a trimmed string.
function normalizeString(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

// ─── Proxy pool rotation state (in-memory) ─────────────────────────
const rotateState = new Map(); // providerId → { index }

/** Sentinel: auto-sourcing is on but nothing is verified → serve nothing (§5). */
const EMPTY_WORKING_SET = Symbol("working-set-empty");

/**
 * Pick one proxy pool ID from a list based on strategy.
 * round-robin: cycle sequentially (in-memory, resets on restart)
 * random:      uniform random pick
 * none/single: return first entry
 */
export function pickProxyPoolId(poolIds, strategy, providerId) {
  if (!poolIds || poolIds.length === 0) return null;
  if (poolIds.length === 1) return poolIds[0];

  if (strategy === "round-robin") {
    const state = rotateState.get(providerId) || { index: -1 };
    state.index = (state.index + 1) % poolIds.length;
    rotateState.set(providerId, state);
    return poolIds[state.index];
  }

  if (strategy === "random") {
    return poolIds[Math.floor(Math.random() * poolIds.length)];
  }

  return poolIds[0]; // "none" or unknown
}

/**
 * Auto-sourced (origin:"auto") pools are a rotation set, not a fixed proxy.
 * When a connection is bound to one auto entry, each selection lands on a
 * different egress IP — the behaviour that makes a 429 IP-rotation
 * (tokenharbor / opencode) work.
 *
 * Three modes (docs/free-proxy-pool.md §5, §12, §13):
 * - Kill switch OFF (mode false) → serve nothing (§12); the pool is unusable.
 * - Explicit ON (mode true / working set enabled) → serve ONLY a verified entry
 *   inside its TTL, holding a lease. If nothing is verified, return EMPTY rather
 *   than a stale row.
 * - Undetermined (mode null) → legacy rotation across the active auto rows
 *   (auto-sourcing not enabled on this instance). Unchanged behaviour.
 *
 * Fail-open: any unexpected error returns the bound entry unchanged.
 */
async function selectAutoPool(proxyPool, rotationKey, providerId = null) {
  if (proxyPool?.origin !== "auto") return { pool: proxyPool, leaseId: null };

  const mode = getAutoSourcingMode();

  // Kill switch: auto pools are explicitly off → serve nothing (§12).
  if (mode === false) return EMPTY_WORKING_SET;

  // Explicit ON / working-set path: serve only verified, in-TTL entries.
  if (mode === true || isWorkingSetEnabled()) {
    const picked = selectEntry({ providerId, type: proxyPool.type });
    if (!picked) return EMPTY_WORKING_SET;
    return {
      pool: {
        id: picked.id,
        proxyUrl: picked.proxyUrl,
        type: picked.type,
        noProxy: "",
        origin: "auto",
        isActive: true,
        strictProxy: false,
        usableFor: picked.usableFor || null,
        latencyMs: picked.latencyMs ?? null,
      },
      leaseId: picked.leaseId || null,
    };
  }

  try {
    const allAuto = await getProxyPools({ isActive: true, origin: "auto" });
    const candidates = allAuto.filter((p) => p.proxyUrl && p.type === proxyPool.type);
    if (candidates.length <= 1) return { pool: proxyPool, leaseId: null };
    const pickedId = pickProxyPoolId(candidates.map((p) => p.id), "round-robin", rotationKey);
    const picked = await getProxyPoolById(pickedId);
    if (picked && picked.isActive === true && picked.proxyUrl) return { pool: picked, leaseId: null };
    return { pool: proxyPool, leaseId: null };
  } catch {
    return { pool: proxyPool, leaseId: null };
  }
}

/**
 * Normalize legacy proxy configuration.
 */
function normalizeLegacyProxy(providerSpecificData = {}) {
  const connectionProxyEnabled =
    providerSpecificData?.connectionProxyEnabled === true;

  const connectionProxyUrl = normalizeString(
    providerSpecificData?.connectionProxyUrl
  );

  const connectionNoProxy = normalizeString(
    providerSpecificData?.connectionNoProxy
  );

  return {
    connectionProxyEnabled,
    connectionProxyUrl,
    connectionNoProxy,
  };
}

/**
 * Resolve final proxy configuration.
 *
 * Priority:
 * 1. Proxy Pool
 * 2. Legacy Proxy
 * 3. No Proxy
 */
export async function resolveConnectionProxyConfig(
  providerSpecificData = {},
  options = {}
) {
  try {
    const proxyPoolIdRaw = normalizeString(
      providerSpecificData?.proxyPoolId
    );

    // "__none__" means explicitly disabled
    const proxyPoolId =
      proxyPoolIdRaw === "__none__" ? "" : proxyPoolIdRaw;

    const legacy = normalizeLegacyProxy(providerSpecificData);

    // A strict pool must keep its guarantee even when the pool itself is not
    // usable (inactive, or saved without a url). Otherwise the unusable-pool
    // path below reports strictProxy:false and the request silently leaves
    // over the direct IP — the leak strict mode exists to prevent (#4333).
    let poolStrictProxy = false;

    /**
     * -----------------------------
     * Proxy Pool Resolution
     * -----------------------------
     */
    if (proxyPoolId) {
      const proxyPool = await getProxyPoolById(proxyPoolId);

      const proxyUrl = normalizeString(proxyPool?.proxyUrl);
      const noProxy = normalizeString(proxyPool?.noProxy);

      const isValidPool =
        proxyPool &&
        proxyPool.isActive === true &&
        proxyUrl;

      poolStrictProxy = proxyPool?.strictProxy === true;

      if (isValidPool) {
        /**
         * Vercel/Cloudflare/Deno/Netlify relay proxies use base URL rewriting
         * instead of HTTP_PROXY environment variables.
         */
        if (proxyPool.type === "vercel" || proxyPool.type === "cloudflare" || proxyPool.type === "deno" || proxyPool.type === "netlify") {
          return {
            source: proxyPool.type,

            proxyPoolId,
            proxyPool,

            connectionProxyEnabled: false,
            connectionProxyUrl: "",
            connectionNoProxy: noProxy,

            strictProxy: proxyPool.strictProxy === true,

            strictTls: proxyPool.origin === "auto",
            vercelRelayUrl: proxyUrl, // Still mapped to vercelRelayUrl in the unified payload since they use the exact same header spec
          };
        }

        /**
         * Standard proxy pool
         */
        // Auto-sourced pools are served from the verified working set (TTL-gated)
        // when auto-sourcing is on; manual pools stay fixed to the bound entry.
        const selection = await selectAutoPool(proxyPool, `auto:${proxyPoolId}`, options?.providerId || null);

        if (selection === EMPTY_WORKING_SET) {
          // Never serve an unverified/stale proxy (§5): fall back to direct, or fail
          // when the pool is strict (proxyFetch enforces strictProxy).
          const mode = getAutoSourcingMode();
          const killSwitch = mode === false;
          logProxyEvent({
            level: "warn",
            code: killSwitch ? "POOL_INACTIVE" : "SUPPLY_EMPTY",
            scope: options?.providerId || "auto-pool",
            message: killSwitch
              ? "auto proxy pool off (kill switch) — direct/fail"
              : "no verified proxy in the working set — direct/fail instead of a stale proxy",
          });
          return {
            source: "none",

            // Keep the bound pool id so a strict pool still hard-fails in
            // proxyFetch instead of silently leaking over the direct IP.
            proxyPoolId,
            proxyPool: null,

            connectionProxyEnabled: false,
            connectionProxyUrl: "",
            connectionNoProxy: normalizeString(proxyPool.noProxy),

            strictProxy: poolStrictProxy,
            strictTls: true,
            workingSetEmpty: true,
          };
        }

        const effectivePool = selection.pool;
        const effectiveUrl = normalizeString(effectivePool?.proxyUrl);
        const effectiveNoProxy = normalizeString(effectivePool?.noProxy);
        return {
          source: "pool",

          proxyPoolId: effectivePool?.id || proxyPoolId,
          proxyPool: effectivePool,
          // In-flight slot for the picked entry; the caller releases it when the
          // request settles (see src/sse/handlers/chat.js). Self-expires otherwise.
          proxyLeaseId: selection.leaseId || null,
          multiLeaseId: selection.multiLeaseId || null,

          connectionProxyEnabled: true,
          connectionProxyUrl: effectiveUrl,
          connectionNoProxy: effectiveNoProxy,

          strictProxy: effectivePool.strictProxy === true,
          // Auto-sourced (untrusted) pools must never fall back to insecure TLS —
          // a MITM proxy would otherwise read the API key (see proxyFetch.js).
          strictTls: effectivePool.origin === "auto",
        };
      }
    }

    /**
     * -----------------------------
     * Legacy Proxy Fallback
     * -----------------------------
     */
    if (
      legacy.connectionProxyEnabled &&
      legacy.connectionProxyUrl
    ) {
      return {
        source: "legacy",

        proxyPoolId: proxyPoolId || null,
        proxyPool: null,

        strictProxy: poolStrictProxy,

        ...legacy,
      };
    }

    /**
     * -----------------------------
     * No Proxy Config
     * -----------------------------
     */
    return {
      source: "none",

      proxyPoolId: proxyPoolId || null,
      proxyPool: null,

      strictProxy: poolStrictProxy,

      ...legacy,
    };
  } catch (error) {
    console.error(
      "[resolveConnectionProxyConfig] Failed to resolve proxy config:",
      error
    );

    return {
      source: "error",

      proxyPoolId: null,
      proxyPool: null,

      connectionProxyEnabled: false,
      connectionProxyUrl: "",
      connectionNoProxy: "",

      strictProxy: false,
    };
  }
}
