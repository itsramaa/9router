// Server-side proxy-list parsing for auto-sourcing (docs/free-proxy-pool.md P1).
// Pure + dependency-free so it is trivially testable.
//
// Accepted shapes:
//   - one proxy per line: `host:port`, `host:port:user:pass`, or full `scheme://...`
//   - JSON array of the above strings, or objects `{ host, port, user?, pass? }` / `{ proxy }`
//
// A bare `host:port` becomes `http://host:port` — the most common free-proxy shape.

function normalizeProxyLine(line) {
  const trimmed = String(line).trim();
  if (!trimmed) return null;

  if (trimmed.includes("://")) {
    const u = new URL(trimmed); // validate
    let s = u.toString();
    // Drop the trailing slash that URL() adds when there is no path, so a bare
    // host:port stays canonical. Real relay paths are preserved.
    if (u.pathname === "/" && !u.search) s = s.slice(0, -1);
    return { proxyUrl: s };
  }

  const parts = trimmed.split(":");
  if (parts.length === 4) {
    const [host, port, username, password] = parts;
    if (!host || !port || !username || !password) throw new Error("Invalid host:port:user:pass format");
    return { proxyUrl: `http://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${host}:${port}` };
  }

  if (parts.length === 2) {
    const [host, port] = parts;
    if (!host || !/^\d{1,5}$/.test(port)) throw new Error("Invalid host:port format");
    return { proxyUrl: `http://${host}:${port}` };
  }

  throw new Error("Unsupported proxy list format");
}

function fromJsonObject(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (typeof obj.proxy === "string") return normalizeProxyLine(obj.proxy);
  const host = obj.host ?? obj.ip;
  if (!host) return null;
  const port = String(obj.port ?? "");
  if (obj.user || obj.pass || obj.password) {
    return normalizeProxyLine(`${host}:${port}:${obj.user ?? ""}:${obj.pass ?? obj.password ?? ""}`);
  }
  if (port) return normalizeProxyLine(`${host}:${port}`);
  return null;
}

/**
 * Parse a proxy list body (text or JSON) into normalized entries.
 *
 * @returns {{ entries: Array<{proxyUrl: string, name: string}>, invalid: string[] }}
 */
export function parseProxyList(text, { namePrefix = "Imported" } = {}) {
  const body = String(text ?? "").trim();
  const entries = [];
  const invalid = [];
  if (!body) return { entries, invalid };

  const hostLabel = (proxyUrl) => {
    try {
      const u = new URL(proxyUrl);
      return u.port ? `${u.hostname}:${u.port}` : u.hostname;
    } catch {
      return proxyUrl;
    }
  };
  const push = (e) => entries.push({ proxyUrl: e.proxyUrl, name: `${namePrefix} ${hostLabel(e.proxyUrl)}` });

  // JSON source: an array of strings or objects.
  if (body[0] === "[" || body[0] === "{") {
    let json;
    try { json = JSON.parse(body); } catch { json = null; }
    if (json !== null) {
      const arr = Array.isArray(json) ? json : [json];
      for (const item of arr) {
        try {
          const e = typeof item === "string" ? normalizeProxyLine(item) : fromJsonObject(item);
          if (e) push(e); else invalid.push(typeof item === "string" ? item : JSON.stringify(item));
        } catch { invalid.push(typeof item === "string" ? item : JSON.stringify(item)); }
      }
      return { entries, invalid };
    }
  }

  // Fallback / plain text: one proxy per line.
  for (const rawLine of body.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    try {
      const e = normalizeProxyLine(rawLine);
      if (e) push(e); else invalid.push(rawLine.trim());
    } catch {
      invalid.push(rawLine.trim());
    }
  }
  return { entries, invalid };
}

/**
 * Stable identity key for dedup across sources: canonical `scheme://user:pass@host:port`
 * (lowercased, default port filled in). Two entries with the same host:port + creds dedup.
 */
export function proxyIdentityKey(proxyUrl) {
  try {
    const u = new URL(proxyUrl);
    const scheme = u.protocol.replace(":", "");
    const host = u.hostname.toLowerCase();
    const port = u.port || (u.protocol === "https:" ? "443" : "80");
    const creds = u.username || u.password ? `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}@` : "";
    return `${scheme}://${creds}${host}:${port}`;
  } catch {
    return String(proxyUrl).trim().toLowerCase();
  }
}
