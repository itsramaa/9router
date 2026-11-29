import { NextResponse } from "next/server";
import { getProxySourceById, updateProxySource, deleteProxySource } from "@/models";

// GET /api/proxy-sources/[id]
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const proxySource = await getProxySourceById(id);
    if (!proxySource) return NextResponse.json({ error: "Proxy source not found" }, { status: 404 });
    return NextResponse.json({ proxySource });
  } catch (error) {
    console.log("Error fetching proxy source:", error);
    return NextResponse.json({ error: "Failed to fetch proxy source" }, { status: 500 });
  }
}

// PUT /api/proxy-sources/[id] — update name / headers / interval / isActive
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const existing = await getProxySourceById(id);
    if (!existing) return NextResponse.json({ error: "Proxy source not found" }, { status: 404 });

    const body = await request.json();
    const updates = {};
    if (Object.prototype.hasOwnProperty.call(body, "name")) {
      updates.name = typeof body.name === "string" ? body.name.trim() : "";
    }
    if (Object.prototype.hasOwnProperty.call(body, "headers")) {
      updates.headers = body.headers && typeof body.headers === "object" ? body.headers : null;
    }
    if (Object.prototype.hasOwnProperty.call(body, "intervalMs")) {
      updates.intervalMs = body.intervalMs ? Number(body.intervalMs) : null;
    }
    if (Object.prototype.hasOwnProperty.call(body, "isActive")) {
      updates.isActive = body.isActive === true;
    }

    const updated = await updateProxySource(id, updates);
    return NextResponse.json({ proxySource: updated });
  } catch (error) {
    console.log("Error updating proxy source:", error);
    return NextResponse.json({ error: "Failed to update proxy source" }, { status: 500 });
  }
}

// DELETE /api/proxy-sources/[id]
// Plan §10: delete the source, but do NOT purge the proxies it admitted — they may be
// shared and stay usable until they die / are evicted (orphan handling is P2).
export async function DELETE(request, { params }) {
  try {
    const { id } = await params;
    const removed = await deleteProxySource(id);
    if (!removed) return NextResponse.json({ error: "Proxy source not found" }, { status: 404 });
    return NextResponse.json({ success: true });
  } catch (error) {
    console.log("Error deleting proxy source:", error);
    return NextResponse.json({ error: "Failed to delete proxy source" }, { status: 500 });
  }
}
