import { NextResponse } from "next/server";
import { updateSettings } from "@/lib/localDb.js";
import { getProxySources } from "@/lib/localDb.js";
import { startProxySourceScheduler, stopProxySourceScheduler, isSchedulerRunning } from "@/lib/network/proxySourceScheduler.js";
import { startWorkingSet, stopWorkingSet, warmupFromReservoir, getWorkingSetSnapshot, setAutoSourcingMode } from "@/lib/network/proxyWorkingSet.js";

// POST /api/proxy-sources/toggle — kill switch
export async function POST(request) {
  try {
    const body = await request.json();
    const enabled = body?.enabled === true;

    // Persist tri-state in settings.
    const nextMode = enabled ? true : false;
    await updateSettings({ proxyAutoSourcing: nextMode });
    setAutoSourcingMode(nextMode);

    // Declared outside the branch below so it stays in scope for the response.
    let sourceCount = 0;

    if (enabled) {
      // ON: start scheduler + working set + warmup if sources exist.
      const sources = await getProxySources({ isActive: true });
      sourceCount = sources.length;
      if (sources.length > 0) {
        startProxySourceScheduler();
        startWorkingSet();
        await warmupFromReservoir();
      }
    } else {
      // OFF: stop scheduler + clear working set.
      stopProxySourceScheduler();
      stopWorkingSet();
    }

    return NextResponse.json({
      mode: nextMode,
      schedulerRunning: isSchedulerRunning(),
      workingSet: getWorkingSetSnapshot(),
      // Deliberately NOT named `sources`: the status route returns an array under
      // that key, and a number here would let a client render the wrong shape.
      sourceCount,
    });
  } catch (error) {
    console.log("Error toggling proxy auto-sourcing:", error);
    return NextResponse.json({ error: "Failed to toggle auto-sourcing" }, { status: 500 });
  }
}