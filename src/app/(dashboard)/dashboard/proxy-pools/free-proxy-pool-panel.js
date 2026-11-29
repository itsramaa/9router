"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Badge,
  Button,
  Card,
  Input,
  Modal,
  Toggle,
  ConfirmModal,
} from "@/shared/components";
import { useNotificationStore } from "@/store/notificationStore";

function formatDateTime(value) {
  if (!value) return "Never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Never";
  return date.toLocaleString();
}

function getModeLabel(mode) {
  if (mode === true) return "ON";
  if (mode === false) return "OFF (Kill Switch)";
  return "Legacy (undetermined)";
}

function getModeVariant(mode) {
  if (mode === true) return "success";
  if (mode === false) return "error";
  return "default";
}

function getStateVariant(state) {
  if (state === "active") return "success";
  if (state === "error") return "error";
  return "default";
}

export default function FreeProxyPoolPanel() {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [addingSource, setAddingSource] = useState(false);
  const [sourceUrl, setSourceUrl] = useState("");
  const [sourceName, setSourceName] = useState("");
  const [logLevel, setLogLevel] = useState("warn");
  const [logs, setLogs] = useState([]);
  const [confirmState, setConfirmState] = useState(null);
  const [showLogModal, setShowLogModal] = useState(false);
  const notify = useNotificationStore();

  const fetchStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/proxy-sources/status", {
        cache: "no-store",
      });
      const data = await res.json();
      if (res.ok) {
        setStatus(data);
      } else {
        notify.error(data.error || "Failed to fetch status");
      }
    } catch (error) {
      console.log("Error fetching proxy sources status:", error);
      notify.error("Failed to fetch status");
    } finally {
      setLoading(false);
    }
  }, [notify]);

  const fetchLogs = useCallback(async (levelOverride) => {
    const level = levelOverride ?? logLevel;
    try {
      const res = await fetch(`/api/proxy-events?level=${level}&limit=100`, {
        cache: "no-store",
      });
      const data = await res.json();
      if (res.ok) {
        setLogs(data.events || []);
      }
    } catch (error) {
      console.log("Error fetching proxy events:", error);
    }
  }, [logLevel]);

  useEffect(() => {
    fetchStatus();
    fetchLogs();
  }, [fetchStatus, fetchLogs]);

  const handleToggle = async () => {
    if (!status) return;
    const nextEnabled = readMode(status) !== true;
    setSaving(true);
    try {
      const res = await fetch("/api/proxy-sources/toggle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      const data = await res.json();
      if (res.ok) {
        // The toggle response carries numbers, not the status snapshot — re-fetch
        // so `status.sources` stays an array (rendering it as a number crashed).
        await fetchStatus();
        notify.success(
          nextEnabled
            ? "Auto proxy sourcing enabled"
            : "Auto proxy sourcing disabled",
        );
      } else {
        notify.error(data.error || "Failed to toggle");
      }
    } catch (error) {
      console.log("Error toggling:", error);
      notify.error("Failed to toggle");
    } finally {
      setSaving(false);
    }
  };

  const handleAddSource = async () => {
    if (!sourceUrl.trim()) return;
    setAddingSource(true);
    try {
      const res = await fetch("/api/proxy-sources", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: sourceUrl.trim(),
          name: sourceName.trim() || "",
        }),
      });
      const data = await res.json();
      if (res.ok) {
        setSourceUrl("");
        setSourceName("");
        await fetchStatus();
        notify.success("Source added");
      } else {
        notify.error(data.error || "Failed to add source");
      }
    } catch (error) {
      console.log("Error adding source:", error);
      notify.error("Failed to add source");
    } finally {
      setAddingSource(false);
    }
  };

  const handleDeleteSource = async (sourceId) => {
    setConfirmState({
      title: "Delete Proxy Source",
      message:
        "Delete this source? Admitted proxies are kept as orphans until they expire.",
      onConfirm: async () => {
        setConfirmState(null);
        try {
          const res = await fetch(`/api/proxy-sources/${sourceId}`, {
            method: "DELETE",
          });
          if (res.ok) {
            await fetchStatus();
            notify.success("Source deleted");
          } else {
            const data = await res.json();
            notify.error(data.error || "Failed to delete source");
          }
        } catch (error) {
          console.log("Error deleting source:", error);
          notify.error("Failed to delete source");
        }
      },
    });
  };

  const handleOpenLogModal = () => {
    setShowLogModal(true);
    fetchLogs();
  };

  const handleLogLevelChange = (level) => {
    setLogLevel(level);
    // Pass the new level explicitly — `fetchLogs` would otherwise read the
    // stale closure value and filter by the previous level.
    fetchLogs(level);
  };

  if (loading) {
    return (
      <Card className="mb-4">
        <div className="flex items-center gap-4 p-4">
          <div className="h-8 w-32 rounded bg-black/5 animate-pulse dark:bg-white/5" />
          <div className="h-8 w-48 rounded bg-black/5 animate-pulse dark:bg-white/5" />
          <div className="h-8 w-24 rounded bg-black/5 animate-pulse dark:bg-white/5" />
        </div>
      </Card>
    );
  }

  if (!status) {
    return (
      <Card className="mb-4">
        <div className="p-4 text-center text-text-muted">
          Failed to load status
        </div>
      </Card>
    );
  }

  const ws = status.workingSet || {};
  const mode = status.mode;
  const sources = status.sources || [];

  return (
    <Card className="mb-4">
      <div className="p-4">
        {/* Header: Toggle + Numbers */}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between mb-4">
          <div className="flex items-center gap-3">
            <h2 className="text-lg font-semibold">Free Proxy Pool</h2>
            <Toggle
              size="sm"
              checked={readMode(status) === true}
              onChange={handleToggle}
              disabled={saving}
              title={
                readMode(status) === true
                  ? "Disable (kill switch)"
                  : "Enable"
              }
            />
            <Badge variant={getModeVariant(mode)} size="sm">
              {getModeLabel(mode)}
            </Badge>
          </div>

          <div className="flex flex-wrap items-center gap-4 text-sm">
            <Badge variant="success">Live: {ws.servable ?? 0}</Badge>
            <Badge variant="default">Reservoir: {ws.reservoir ?? 0}</Badge>
            <Badge variant="default">Target: {ws.target ?? 0}</Badge>
            {Number.isFinite(ws.avgLatencyMs) && (
              <Badge variant="default">Avg: {ws.avgLatencyMs}ms</Badge>
            )}
            <Badge variant="default">
              Sources:{" "}
              {sources.filter((s) => s.isActive && s.state === "active").length}{" "}
              ok / {sources.filter((s) => s.state === "error").length} err
            </Badge>
          </div>
        </div>

        {/* Source CRUD */}
        <div className="mb-4">
          <h3 className="text-sm font-medium text-text-main mb-2">Sources</h3>
          <div className="flex flex-col gap-2">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-4 sm:gap-2">
              <Input
                placeholder="https://example.com/list.txt"
                value={sourceUrl}
                onChange={(e) => setSourceUrl(e.target.value)}
                hint="Source URL (text/JSON/host:port lines)"
              />
              <Input
                placeholder="Optional name"
                value={sourceName}
                onChange={(e) => setSourceName(e.target.value)}
                hint="Display name"
              />
              <Button
                fullWidth
                onClick={handleAddSource}
                disabled={!sourceUrl.trim() || addingSource}
              >
                {addingSource ? "Adding..." : "Add Source"}
              </Button>
              <Button fullWidth variant="ghost" onClick={handleOpenLogModal}>
                View Log
              </Button>
            </div>

            {sources.length === 0 ? (
              <p className="text-xs text-text-muted text-center py-2">
                No sources configured.
              </p>
            ) : (
              <div className="flex flex-col divide-y divide-black/[0.04] dark:divide-white/[0.05]">
                {sources.map((src) => (
                  <div
                    key={src.id}
                    className="flex flex-col gap-2 py-2 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <Badge variant={getStateVariant(src.state)} size="sm">
                        {src.state}
                      </Badge>
                      <p className="min-w-0 max-w-full truncate text-sm font-medium">
                        {src.name || src.url}
                      </p>
                      <p className="text-xs text-text-muted truncate max-w-[300px]">
                        {src.url}
                      </p>
                      {src.newCount > 0 && (
                        <Badge variant="default" size="sm">
                          +{src.newCount} new
                        </Badge>
                      )}
                      {src.admitRate !== null && (
                        <Badge variant="default" size="sm">
                          {Math.round(src.admitRate * 100)}% admit
                        </Badge>
                      )}
                      {src.lastFetchedAt && (
                        <span className="text-[11px] text-text-muted">
                          Fetched: {formatDateTime(src.lastFetchedAt)}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1">
                      <Toggle
                        size="sm"
                        checked={src.isActive}
                        onChange={() => {
                          // Toggle active state via PUT /api/proxy-sources/[id]
                          fetch(`/api/proxy-sources/${src.id}`, {
                            method: "PUT",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ isActive: !src.isActive }),
                          }).then(() => fetchStatus());
                        }}
                        title={src.isActive ? "Deactivate" : "Activate"}
                      />
                      <button
                        onClick={() => handleDeleteSource(src.id)}
                        className="p-2 rounded hover:bg-red-500/10 text-red-500"
                        title="Delete source"
                      >
                        <span className="material-symbols-outlined text-[18px]">
                          delete
                        </span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Provider breakdown */}
        {ws.providers && Object.keys(ws.providers).length > 0 && (
          <div className="mb-4">
            <h3 className="text-sm font-medium text-text-main mb-2">
              Per-Provider Capacity
            </h3>
            <div className="flex flex-wrap gap-2">
              {Object.entries(ws.providers).map(([provider, count]) => (
                <Badge key={provider} variant="default" size="sm">
                  {provider}: {count}
                </Badge>
              ))}
            </div>
          </div>
        )}

        {/* In-flight / leases */}
        <div className="flex flex-wrap gap-2 text-xs text-text-muted">
          <span>In-flight: {ws.inflight ?? 0}</span>
          <span>Leases: {ws.activeLeases ?? 0}</span>
        </div>
      </div>

      {/* Confirm Modal */}
      <ConfirmModal
        isOpen={!!confirmState}
        onClose={() => setConfirmState(null)}
        onConfirm={confirmState?.onConfirm}
        title={confirmState?.title || "Confirm"}
        message={confirmState?.message}
        variant="danger"
      />

      {/* Log Modal */}
      <Modal
        isOpen={showLogModal}
        title="Proxy Events (Curated)"
        onClose={() => setShowLogModal(false)}
        size="full"
      >
        <div className="flex flex-col gap-4">
          <div className="flex items-center gap-2">
            <label className="text-xs text-text-muted">Level:</label>
            <select
              value={logLevel}
              onChange={(e) => handleLogLevelChange(e.target.value)}
              className="rounded-lg border border-black/10 dark:border-white/10 bg-background px-2 py-1.5 text-sm text-text-main"
            >
              <option value="error">Error</option>
              <option value="warn">Warn + Error</option>
              <option value="info">All</option>
            </select>
          </div>
          {logs.length === 0 ? (
            <p className="text-center text-text-muted py-4">No events</p>
          ) : (
            <div className="max-h-[400px] overflow-y-auto flex flex-col divide-y divide-black/[0.04] dark:divide-white/[0.05]">
              {logs.map((ev) => (
                <div
                  key={ev.at + ev.code + ev.count}
                  className="flex flex-col gap-1 px-3 py-2"
                >
                  <div className="flex items-center gap-2 flex-wrap">
                    <Badge
                      variant={
                        ev.level === "error"
                          ? "error"
                          : ev.level === "warn"
                            ? "default"
                            : "default"
                      }
                      size="sm"
                    >
                      {ev.code}
                    </Badge>
                    {ev.scope && (
                      <Badge variant="default" size="sm">
                        {ev.scope}
                      </Badge>
                    )}
                    <span className="text-xs text-text-main">{ev.message}</span>
                    {ev.count > 1 && (
                      <Badge variant="default" size="sm">
                        ×{ev.count}
                      </Badge>
                    )}
                  </div>
                  <div className="text-[11px] text-text-muted">
                    {formatDateTime(new Date(ev.at).getTime())}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </Modal>
    </Card>
  );
}

/**
 * Read the tri-state auto-sourcing mode from a status snapshot.
 * Named distinctly from proxyWorkingSet's `getAutoSourcingMode()` (server-side,
 * reads the in-memory mode) to avoid confusing the two.
 */
function readMode(status) {
  return status?.mode;
}
