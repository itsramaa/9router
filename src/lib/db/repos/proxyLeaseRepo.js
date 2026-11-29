import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";

/**
 * Multi-process lease repo (docs/free-proxy-pool.md P4).
 * Only activates when MULTI_PROCESS_LEASE=1. Acquire is atomic (INSERT IF NOT EXISTS
 * on poolId with a unique index simulation via a check-then-insert in a transaction).
 * The lease automatically expires (TTL) and is swept periodically.
 */
async function getDb() {
  return getAdapter();
}

/**
 * Try to acquire a lease for a proxy pool.
 * Returns { leaseId, acquired: true } on success, { acquired: false } on conflict.
 * Uses a transaction: check no active lease for this poolId, then insert.
 * The unique constraint is on poolId + expiresAt > now (emulated by a check).
 */
export async function tryAcquireLease(poolId, owner, ttlMs) {
  if (process.env.MULTI_PROCESS_LEASE !== "1") return { acquired: false, leaseId: null };
  const db = await getDb();
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  const leaseId = uuidv4();

  let acquired = false;
  db.transaction(() => {
    // Check if an active lease exists for this poolId
    const active = db.get(
      `SELECT 1 FROM proxyLeases WHERE poolId = ? AND expiresAt > ?`,
      [poolId, now]
    );
    if (active) return; // conflict, rollback

    db.run(
      `INSERT INTO proxyLeases(id, poolId, owner, acquiredAt, expiresAt)
       VALUES(?, ?, ?, ?, ?)`,
      [leaseId, poolId, owner, now, expiresAt]
    );
    acquired = true;
  });
  return { acquired, leaseId };
}

/**
 * Release a lease by id. Idempotent.
 */
export async function releaseLease(leaseId) {
  if (process.env.MULTI_PROCESS_LEASE !== "1") return false;
  if (!leaseId) return false;
  const db = await getDb();
  let released = false;
  db.transaction(() => {
    const row = db.get(`SELECT 1 FROM proxyLeases WHERE id = ?`, [leaseId]);
    if (!row) return;
    db.run(`DELETE FROM proxyLeases WHERE id = ?`, [leaseId]);
    released = true;
  });
  return released;
}

/**
 * Sweep expired leases. Returns count of removed rows.
 */
export async function sweepLeases() {
  if (process.env.MULTI_PROCESS_LEASE !== "1") return 0;
  const db = await getDb();
  const now = new Date().toISOString();
  let removed = 0;
  db.transaction(() => {
    const info = db.run(`DELETE FROM proxyLeases WHERE expiresAt <= ?`, [now]);
    removed = info?.changes || 0;
  });
  return removed;
}

/**
 * Count active leases (for diagnostics).
 */
export async function countActiveLeases() {
  if (process.env.MULTI_PROCESS_LEASE !== "1") return 0;
  const db = await getDb();
  const now = new Date().toISOString();
  const row = db.get(`SELECT COUNT(*) as c FROM proxyLeases WHERE expiresAt > ?`, [now]);
  return row?.c || 0;
}