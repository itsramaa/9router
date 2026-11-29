import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Self-isolating: DATA_DIR points at a temp dir and the DB singleton is reset
// BEFORE the db chain is first imported, so this test never touches ~/.9router.
const originalDataDir = process.env.DATA_DIR;
let tempDir;
let repo;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-proxy-sources-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
  const db = await import("@/lib/db/index.js");
  await db.initDb();
  repo = await import("@/lib/db/repos/proxySourcesRepo.js");
});

afterAll(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch { /* ignore */ }
  delete global._dbAdapter;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("proxySources repo (docs/free-proxy-pool.md P1)", () => {
  it("creates a source with defaults", async () => {
    const created = await repo.createProxySource({ url: "https://example.com/list.txt" });
    expect(created.url).toBe("https://example.com/list.txt");
    expect(created.isActive).toBe(true);
    expect(created.state).toBe("active");
    expect(created.failStreak).toBe(0);
    expect((await repo.getProxySourceById(created.id)).url).toBe(created.url);
  });

  it("stores optional scheduling fields", async () => {
    const created = await repo.createProxySource({
      url: "https://example.com/list.json",
      intervalMs: 600000,
      headers: { "x-api-key": "abc" },
      name: "my list",
    });
    const byId = await repo.getProxySourceById(created.id);
    expect(byId.intervalMs).toBe(600000);
    expect(byId.headers).toEqual({ "x-api-key": "abc" });
    expect(byId.name).toBe("my list");
  });

  it("updates source state (scheduler health)", async () => {
    const created = await repo.createProxySource({ url: "https://example.com/a" });
    await repo.updateProxySource(created.id, { state: "error", failStreak: 3, newCount: 12, contentHash: "abc123" });
    const byId = await repo.getProxySourceById(created.id);
    expect(byId.state).toBe("error");
    expect(byId.failStreak).toBe(3);
    expect(byId.newCount).toBe(12);
    expect(byId.contentHash).toBe("abc123");
  });

  it("deletes a source", async () => {
    const created = await repo.createProxySource({ url: "https://example.com/zzz" });
    const removed = await repo.deleteProxySource(created.id);
    expect(removed.url).toBe("https://example.com/zzz");
    expect(await repo.getProxySourceById(created.id)).toBeNull();
  });

  it("filters by isActive", async () => {
    const on = await repo.createProxySource({ url: "https://example.com/on", isActive: true });
    const off = await repo.createProxySource({ url: "https://example.com/off", isActive: false });
    const active = await repo.getProxySources({ isActive: true });
    expect(active.map((s) => s.id)).toContain(on.id);
    expect(active.map((s) => s.id)).not.toContain(off.id);
  });
});
