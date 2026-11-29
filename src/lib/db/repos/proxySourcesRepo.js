import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

function rowToSource(row) {
  if (!row) return null;
  const extra = parseJson(row.data, {});
  return {
    ...extra,
    id: row.id,
    isActive: row.isActive === 1 || row.isActive === true,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function sourceToRow(s) {
  const { id, isActive, createdAt, updatedAt, ...rest } = s;
  return {
    id,
    isActive: isActive === false ? 0 : 1,
    data: stringifyJson(rest),
    createdAt,
    updatedAt,
  };
}

function upsert(db, s) {
  const r = sourceToRow(s);
  db.run(
    `INSERT INTO proxySources(id, isActive, data, createdAt, updatedAt)
     VALUES(?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       isActive=excluded.isActive, data=excluded.data, updatedAt=excluded.updatedAt`,
    [r.id, r.isActive, r.data, r.createdAt, r.updatedAt]
  );
}

export async function getProxySources(filter = {}) {
  const db = await getAdapter();
  const where = [];
  const params = [];
  if (filter.isActive !== undefined) { where.push("isActive = ?"); params.push(filter.isActive ? 1 : 0); }
  const sql = `SELECT * FROM proxySources${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`;
  const list = db.all(sql, params).map(rowToSource);
  list.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  return list;
}

export async function getProxySourceById(id) {
  const db = await getAdapter();
  return rowToSource(db.get(`SELECT * FROM proxySources WHERE id = ?`, [id]));
}

export async function createProxySource(data) {
  const db = await getAdapter();
  const now = new Date().toISOString();
  const source = {
    id: data.id || uuidv4(),
    url: data.url,
    name: data.name || "",
    headers: data.headers || null,
    intervalMs: data.intervalMs ? Number(data.intervalMs) : null,
    isActive: data.isActive !== undefined ? data.isActive : true,
    // scheduling / health state (all optional; populated by the scheduler)
    state: data.state || "active",
    lastFetchedAt: data.lastFetchedAt || null,
    contentHash: data.contentHash || null,
    etag: data.etag || null,
    newCount: data.newCount || 0,
    admitRate: data.admitRate || null,
    failStreak: data.failStreak || 0,
    createdAt: now,
    updatedAt: now,
  };
  upsert(db, source);
  return source;
}

export async function updateProxySource(id, data) {
  const db = await getAdapter();
  let result = null;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM proxySources WHERE id = ?`, [id]);
    if (!row) return;
    const merged = { ...rowToSource(row), ...data, updatedAt: new Date().toISOString() };
    upsert(db, merged);
    result = merged;
  });
  return result;
}

export async function deleteProxySource(id) {
  const db = await getAdapter();
  let removed = null;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM proxySources WHERE id = ?`, [id]);
    if (!row) return;
    removed = rowToSource(row);
    db.run(`DELETE FROM proxySources WHERE id = ?`, [id]);
  });
  return removed;
}
