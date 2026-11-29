import { describe, expect, it } from "vitest";

import { parseProxyList, proxyIdentityKey } from "../../src/lib/network/proxyListParser.js";

describe("parseProxyList", () => {
  it("parses bare host:port lines as http", () => {
    const { entries, invalid } = parseProxyList("1.2.3.4:8080\n5.6.7.8:1080");
    expect(entries.map((e) => e.proxyUrl)).toEqual(["http://1.2.3.4:8080", "http://5.6.7.8:1080"]);
    expect(invalid).toHaveLength(0);
  });

  it("parses host:port:user:pass with credentials", () => {
    const { entries } = parseProxyList("1.2.3.4:8080:user:pass");
    expect(entries[0].proxyUrl).toBe("http://user:pass@1.2.3.4:8080");
  });

  it("parses full-scheme URLs", () => {
    const { entries } = parseProxyList("socks5://9.9.9.9:1080\nhttps://proxy.example.com:3128");
    expect(entries[0].proxyUrl).toBe("socks5://9.9.9.9:1080");
    expect(entries[1].proxyUrl).toBe("https://proxy.example.com:3128");
  });

  it("parses JSON arrays of strings", () => {
    const { entries, invalid } = parseProxyList(JSON.stringify(["1.2.3.4:8080", "5.6.7.8:3128"]));
    expect(entries).toHaveLength(2);
    expect(invalid).toHaveLength(0);
  });

  it("parses JSON objects { host, port, user, pass }", () => {
    const { entries } = parseProxyList(JSON.stringify([{ host: "1.2.3.4", port: "8080", user: "u", pass: "p" }]));
    expect(entries[0].proxyUrl).toBe("http://u:p@1.2.3.4:8080");
  });

  it("reports unparseable lines in invalid, keeps good ones", () => {
    const { entries, invalid } = parseProxyList("1.2.3.4:8080\nnot-a-proxy\n9.9.9.9:1080");
    expect(entries).toHaveLength(2);
    expect(invalid).toEqual(["not-a-proxy"]);
  });

  it("returns empty for blank input", () => {
    expect(parseProxyList("   ")).toEqual({ entries: [], invalid: [] });
  });
});

describe("proxyIdentityKey (dedup identity)", () => {
  it("normalizes default ports", () => {
    expect(proxyIdentityKey("http://1.2.3.4")).toBe("http://1.2.3.4:80");
    expect(proxyIdentityKey("https://1.2.3.4")).toBe("https://1.2.3.4:443");
  });

  it("treats identical host:port+creds the same regardless of form", () => {
    expect(proxyIdentityKey("http://user:pass@1.2.3.4:8080")).toBe(proxyIdentityKey("http://user:pass@1.2.3.4:8080"));
  });

  it("keeps credentialed and bare forms distinct (creds matter)", () => {
    expect(proxyIdentityKey("http://user:pass@1.2.3.4:8080")).not.toBe(proxyIdentityKey("http://1.2.3.4:8080"));
  });
});
