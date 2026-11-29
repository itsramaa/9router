// Deferred boot hook: start the proxy-source scheduler only when sources exist.
// Mirrors src/lib/network/initOutboundProxy.js (defer via setImmediate so the HTTP
// server accepts connections first). The P3 dashboard toggle calls stopProxySourceScheduler.

import { getProxySources } from "@/lib/localDb.js";
import { startProxySourceScheduler } from "./proxySourceScheduler.js";
import { startWorkingSet, warmupFromReservoir, setAutoSourcingMode } from "./proxyWorkingSet.js";
import { getSettings } from "@/lib/localDb.js";

let initialized = false;

export async function initProxySourceScheduler() {
  if (initialized) return;
  try {
    const settings = await getSettings();
    const mode = settings.proxyAutoSourcing ?? null;
    setAutoSourcingMode(mode);

    const sources = await getProxySources({ isActive: true });
    if (sources.length > 0) {
      if (mode === false) {
        // Kill switch is explicitly off: don't start anything.
        console.log("[ProxySources] auto-sourcing disabled (kill switch), scheduler not started");
      } else {
        startProxySourceScheduler();
        startWorkingSet();
        await warmupFromReservoir();
        console.log(`[ProxySources] scheduler started (${sources.length} active source${sources.length === 1 ? "" : "s"}), working set warmed`);
      }
    }
  } catch (error) {
    console.error("[ProxySources] scheduler init failed:", error);
  }
  initialized = true;
}

// Defer init so the HTTP server accepts connections first.
setImmediate(() => {
  initProxySourceScheduler().catch(console.error);
});

export default initProxySourceScheduler;
