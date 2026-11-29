import { NextResponse } from "next/server";
import {
  getProxySources,
  createProxySource,
} from "@/models";
import { assertPublicUrlResolved } from "@/shared/utils/ssrfGuard.js";
import { refreshProxySource } from "@/lib/network/proxySourceFetcher.js";
import { startProxySourceScheduler } from "@/lib/network/proxySourceScheduler.js";
import { getAutoSourcingMode, startWorkingSet } from "@/lib/network/proxyWorkingSet.js";

// GET /api/proxy-sources - list sources (+ scheduling state)
export async function GET() {
  try {
    const proxySources = await getProxySources();
    return NextResponse.json({ proxySources });
  } catch (error) {
    console.log("Error fetching proxy sources:", error);
    return NextResponse.json({ error: "Failed to fetch proxy sources" }, { status: 500 });
  }
}

// POST /api/proxy-sources - add a source URL
export async function POST(request) {
  try {
    const body = await request.json();
    const url = typeof body?.url === "string" ? body.url.trim() : "";
    if (!url) return NextResponse.json({ error: "url is required" }, { status: 400 });
    try {
      // Accept host:port or scheme://... (mirrors the batch-import shape).
      const normalized = url.includes("://") ? url : `http://${url}`;
      new URL(normalized);
    } catch {
      return NextResponse.json({ error: "url must be a valid URL" }, { status: 400 });
    }

    // SSRF: the source must resolve to a public host. Reuse the shared guard.
    try {
      await assertPublicUrlResolved(url.includes("://") ? url : `http://${url}`);
    } catch (e) {
      return NextResponse.json({ error: `Blocked URL: ${e.message || "internal target"}` }, { status: 400 });
    }

    const existing = await getProxySources();
    const dup = existing.find((s) => s.url === url);
    if (dup) return NextResponse.json({ error: "Source already exists", source: dup }, { status: 409 });

    const source = await createProxySource({
      url,
      name: typeof body?.name === "string" ? body.name.trim() : "",
      headers: body?.headers && typeof body.headers === "object" ? body.headers : null,
      intervalMs: body?.intervalMs ? Number(body.intervalMs) : null,
      isActive: body?.isActive !== undefined ? body.isActive === true : true,
    });

    // Start sourcing BEFORE the priority fetch: addVerifiedEntry is a no-op until
    // the working set is enabled, so a cold-start refresh would otherwise admit
    // rows that never enter the working set. Only skip when the kill switch is OFF.
    if (getAutoSourcingMode() !== false) {
      startProxySourceScheduler();
      startWorkingSet();
    }

    // Priority-fetch once (bounded by the fetcher's timeout) so the UI shows a
    // real "new count / admit%" immediately.
    let refresh = null;
    try {
      refresh = await refreshProxySource(source);
    } catch {
      refresh = null;
    }

    return NextResponse.json(
      { proxySource: source, refresh: refresh ? { status: refresh.status, newCount: refresh.newCount } : null },
      { status: 201 }
    );
  } catch (error) {
    console.log("Error creating proxy source:", error);
    return NextResponse.json({ error: "Failed to create proxy source" }, { status: 500 });
  }
}
