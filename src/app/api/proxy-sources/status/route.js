import { NextResponse } from "next/server";
import { getSettings } from "@/lib/localDb.js";
import { getProxySources } from "@/lib/localDb.js";
import { isSchedulerRunning } from "@/lib/network/proxySourceScheduler.js";
import { getWorkingSetSnapshot, getAutoSourcingMode } from "@/lib/network/proxyWorkingSet.js";

// GET /api/proxy-sources/status — numbers for the dashboard panel
export async function GET() {
  try {
    const settings = await getSettings();
    const sources = await getProxySources();

    const sourceStatus = sources.map((s) => ({
      id: s.id,
      url: s.url,
      name: s.name,
      isActive: s.isActive === true,
      state: s.state,
      newCount: s.newCount || 0,
      admitRate: s.admitRate ?? null,
      lastFetchedAt: s.lastFetchedAt || null,
      lastError: s.lastError || null,
      failStreak: s.failStreak || 0,
    }));

    return NextResponse.json({
      mode: getAutoSourcingMode(),
      schedulerRunning: isSchedulerRunning(),
      workingSet: getWorkingSetSnapshot(),
      sources: sourceStatus,
      proxyAutoSourcingSetting: settings.proxyAutoSourcing ?? null,
    });
  } catch (error) {
    console.log("Error fetching proxy sources status:", error);
    return NextResponse.json({ error: "Failed to fetch proxy sources status" }, { status: 500 });
  }
}