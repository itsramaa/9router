export function getStatusVariant(isActive, effectiveStatus) {
  if (isActive === false) return "default";
  if (effectiveStatus === "active" || effectiveStatus === "success") return "success";
  if (effectiveStatus === "error" || effectiveStatus === "expired" || effectiveStatus === "unavailable") return "error";
  return "default";
}

/**
 * Inspect a connection for an active tokenharbor rate-limit account lock
 * (any future-dated modelLock_* field) and classify the pause type from
 * lastError. Returns { paused, pauseRemainingMs, pauseType }.
 * pauseType is "next_request" (exact-duration pause) or "shared_network" (1h pause).
 */
export function getPauseInfo(connection) {
  if (!connection) return { paused: false, pauseRemainingMs: 0, pauseType: null };

  const now = Date.now();
  const activeExpiries = [];
  for (const [k, v] of Object.entries(connection)) {
    if (!k.startsWith("modelLock_") || !v) continue;
    const expiry = new Date(v).getTime();
    if (expiry > now) activeExpiries.push(expiry);
  }
  if (activeExpiries.length === 0) return { paused: false, pauseRemainingMs: 0, pauseType: null };

  const lastErrorMsg = (connection.lastError || "").toLowerCase();
  let pauseType = null;
  if (lastErrorMsg.includes("many free accounts are sharing this network")) {
    pauseType = "shared_network";
  } else if (lastErrorMsg.includes("you can send your next request in")) {
    pauseType = "next_request";
  } else {
    return { paused: false, pauseRemainingMs: 0, pauseType: null };
  }

  const pauseRemainingMs = Math.max(0, Math.min(...activeExpiries) - now);
  return { paused: true, pauseRemainingMs, pauseType };
}

/**
 * Identify providers that have connections configured, but ALL of them are deactivated (isActive === false).
 * Providers with 0 connections (e.g. keyless local nodes) are NOT considered deactivated.
 * @param {Array<{provider: string, isActive?: boolean}>} connections
 * @returns {Set<string>} Set of deactivated provider IDs
 */
export function getDeactivatedProviderIds(connections) {
  const byProvider = {};
  for (const c of connections || []) {
    if (!c?.provider) continue;
    if (!byProvider[c.provider]) byProvider[c.provider] = { total: 0, active: 0 };
    byProvider[c.provider].total += 1;
    if (c.isActive !== false) byProvider[c.provider].active += 1;
  }
  const deactivated = new Set();
  for (const [provider, stats] of Object.entries(byProvider)) {
    if (stats.total > 0 && stats.active === 0) {
      deactivated.add(provider);
    }
  }
  return deactivated;
}
