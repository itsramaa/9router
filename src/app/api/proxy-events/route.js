import { NextResponse } from "next/server";
import { getProxyEvents } from "@/lib/network/proxyEvents.js";

// GET /api/proxy-events?level=warn&limit=100 — curated proxy log (docs/free-proxy-pool.md §12.1)
export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const levelRaw = searchParams.get("level");
    const level = ["info", "warn", "error"].includes(levelRaw) ? levelRaw : null;
    const limitRaw = Number(searchParams.get("limit"));
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 300) : 100;

    return NextResponse.json({ events: getProxyEvents({ level, limit }) });
  } catch (error) {
    console.log("Error fetching proxy events:", error);
    return NextResponse.json({ error: "Failed to fetch proxy events" }, { status: 500 });
  }
}
