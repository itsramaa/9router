// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";

// Mock @/shared/components — stub only the 6 components the panel uses
vi.mock("@/shared/components", () => {
  const Badge = ({ variant = "default", size = "default", children, ...props }) => (
    <span data-testid="badge" data-variant={variant} data-size={size} {...props}>
      {children}
    </span>
  );
  const Button = ({ fullWidth, variant = "default", disabled, onClick, children, ...props }) => (
    <button
      data-testid="button"
      data-variant={variant}
      disabled={disabled}
      style={{ width: fullWidth ? "100%" : "auto" }}
      onClick={onClick}
      {...props}
    >
      {children}
    </button>
  );
  const Card = ({ children, className, ...props }) => (
    <div data-testid="card" className={className} {...props}>
      {children}
    </div>
  );
  const Input = ({ value, onChange, placeholder, hint, ...props }) => (
    <div data-testid="input-wrapper">
      <input
        data-testid="input"
        value={value}
        onChange={(e) => onChange(e)}
        placeholder={placeholder}
        {...props}
      />
      {hint && <span data-testid="input-hint" style={{ fontSize: "12px", color: "#666" }}>{hint}</span>}
    </div>
  );
  const Modal = ({ isOpen, title, onClose, size, children }) => {
    if (!isOpen) return null;
    return (
      <div data-testid="modal" role="dialog" aria-modal="true" data-size={size}>
        <div data-testid="modal-header">
          <h3 data-testid="modal-title">{title}</h3>
          <button data-testid="modal-close" onClick={onClose}>×</button>
        </div>
        <div data-testid="modal-content">{children}</div>
      </div>
    );
  };
  const ConfirmModal = ({ isOpen, onClose, onConfirm, title, message, variant }) => {
    if (!isOpen) return null;
    return (
      <div data-testid="confirm-modal" role="dialog" aria-modal="true" data-variant={variant}>
        <h3 data-testid="confirm-title">{title}</h3>
        <p data-testid="confirm-message">{message}</p>
        <div data-testid="confirm-actions">
          <button data-testid="confirm-cancel" onClick={onClose}>Cancel</button>
          <button data-testid="confirm-ok" onClick={onConfirm}>Confirm</button>
        </div>
      </div>
    );
  };
  const Toggle = ({ checked, onChange, disabled, size, title }) => (
    <button
      role="switch"
      aria-checked={checked}
      aria-label={title || "toggle"}
      disabled={disabled}
      data-testid="toggle"
      data-size={size}
      title={title}
      onClick={() => onChange(!checked)}
    />
  );
  return { Badge, Button, Card, Input, Modal, Toggle, ConfirmModal };
});

// Mock @/store/notificationStore
const mockNotify = {
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
  addNotification: vi.fn(),
  removeNotification: vi.fn(),
  clearAll: vi.fn(),
};
vi.mock("@/store/notificationStore", () => ({
  useNotificationStore: () => mockNotify,
}));

// Mock fetch globally
const fetchMock = vi.fn();
beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  vi.clearAllMocks();
  mockNotify.success.mockClear();
  mockNotify.error.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// Helper: a minimal valid status payload that satisfies the panel's rendering
function makeStatus(overrides = {}) {
  return {
    mode: false,
    schedulerRunning: false,
    workingSet: {
      enabled: false,
      servable: 0,
      candidates: 0,
      reservoir: 0,
      inflight: 0,
      activeLeases: 0,
      target: 0,
      avgLatencyMs: null,
      providers: {},
    },
    sources: [],
    proxyAutoSourcingSetting: null,
    ...overrides,
  };
}

function makeEvents(overrides = []) {
  return {
    events: overrides.map((e, i) => ({
      at: new Date(Date.now() - i * 1000).toISOString(),
      level: "info",
      code: "TEST_EVENT",
      scope: "test",
      message: "test event",
      count: 1,
      ...e,
    })),
  };
}

// The panel exposes only a DEFAULT export; grab it explicitly.
async function loadPanel() {
  const mod = await import("@/app/(dashboard)/dashboard/proxy-pools/free-proxy-pool-panel.js");
  return mod.default;
}

describe("FreeProxyPoolPanel", () => {
  it("renders without crashing and shows skeleton while loading", async () => {
    fetchMock.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ ok: true, json: () => Promise.resolve(makeStatus()) }), 100)
        )
    );

    const FreeProxyPoolPanel = await loadPanel();
    const TestWrapper = () => <FreeProxyPoolPanel />;

    render(<TestWrapper />);

    // Skeleton visible during loading
    expect(screen.getByTestId("card")).toBeInTheDocument();
    // The skeleton uses an animated pulse div with class containing "animate-pulse"
    const pulseDiv = screen.getByTestId("card").querySelector(".animate-pulse");
    expect(pulseDiv).toBeInTheDocument();

    // After fetch resolves, skeleton replaced by content
    await waitFor(() => {
      expect(screen.getByText("Free Proxy Pool")).toBeInTheDocument();
    });
    expect(screen.getByText("Free Proxy Pool")).toBeInTheDocument();
    expect(screen.getByRole("switch")).toBeInTheDocument(); // Toggle
    expect(screen.getByText("OFF (Kill Switch)")).toBeInTheDocument(); // mode badge
    expect(screen.getByText("Sources")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("https://example.com/list.txt")).toBeInTheDocument();
  });

  it("shows error state when status fetch fails", async () => {
    fetchMock.mockResolvedValue({ ok: false, json: () => Promise.resolve({ error: "boom" }) });

    const FreeProxyPoolPanel = await loadPanel();
    const TestWrapper = () => <FreeProxyPoolPanel />;

    render(<TestWrapper />);

    await waitFor(() => {
      expect(screen.getByText("Failed to load status")).toBeInTheDocument();
    });
    // The panel surfaces the API's own error string when present (falls back to a
    // generic message only when there is none), so "boom" is what it reports here.
    expect(mockNotify.error).toHaveBeenCalledWith("boom");
  });

  it("toggles auto-sourcing mode via POST /api/proxy-sources/toggle", async () => {
    // Mount fires fetchStatus() then fetchLogs() (2 calls). Then the toggle click
    // fires POST /toggle (call 3) and a refetch of status (call 4).
    fetchMock
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(makeStatus({ mode: false })) }) // 1: status (mount)
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(makeEvents()) })                   // 2: events (mount)
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ mode: true, sources: 0 }) })     // 3: POST /toggle
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(makeStatus({ mode: true })) });    // 4: refetch status

    const FreeProxyPoolPanel = await loadPanel();
    const TestWrapper = () => <FreeProxyPoolPanel />;

    render(<TestWrapper />);

    await waitFor(() => expect(screen.getByText("Free Proxy Pool")).toBeInTheDocument());

    const toggle = screen.getByRole("switch");
    expect(toggle).not.toBeChecked();
    expect(screen.getByText("OFF (Kill Switch)")).toBeInTheDocument();

    // Click toggle
    await act(async () => {
      fireEvent.click(toggle);
    });

    // POST /api/proxy-sources/toggle called with enabled: true
    await waitFor(() => {
      const calls = fetchMock.mock.calls.filter((c) => c[0].includes("/api/proxy-sources/toggle"));
      expect(calls).toHaveLength(1);
      const [, init] = calls[0];
      expect(JSON.parse(init.body)).toEqual({ enabled: true });
    });

    // Re-fetch status — panel should show ON
    await waitFor(() => {
      expect(screen.getByText("ON")).toBeInTheDocument();
    });
    expect(mockNotify.success).toHaveBeenCalledWith("Auto proxy sourcing enabled");
  });

  it("adds a source via POST /api/proxy-sources", async () => {
    // Initial load
    fetchMock
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(makeStatus()) })
      // POST source
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ proxySource: { id: "src-1" } }) })
      // Re-fetch status after add
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(makeStatus()) });

    const FreeProxyPoolPanel = await loadPanel();
    const TestWrapper = () => <FreeProxyPoolPanel />;

    render(<TestWrapper />);

    await waitFor(() => expect(screen.getByText("Free Proxy Pool")).toBeInTheDocument());

    // Fill URL input
    const urlInput = screen.getByPlaceholderText("https://example.com/list.txt");
    await act(async () => {
      fireEvent.change(urlInput, { target: { value: "https://example.com/proxies.txt" } });
    });

    // Click Add Source
    const addBtn = screen.getByRole("button", { name: /Add Source/i });
    await act(async () => {
      fireEvent.click(addBtn);
    });

    await waitFor(() => {
      const calls = fetchMock.mock.calls.filter((c) => c[0] === "/api/proxy-sources" && c[1].method === "POST");
      expect(calls).toHaveLength(1);
      const [, init] = calls[0];
      const body = JSON.parse(init.body);
      expect(body.url).toBe("https://example.com/proxies.txt");
      expect(body.name).toBe("");
    });

    expect(mockNotify.success).toHaveBeenCalledWith("Source added");
  });

  it("deletes a source via DELETE /api/proxy-sources/[id] after confirmation", async () => {
    const source = {
      id: "src-1",
      url: "https://example.com/list.txt",
      name: "Test Source",
      isActive: true,
      state: "active",
      newCount: 0,
      admitRate: null,
      lastFetchedAt: null,
      lastError: null,
      failStreak: 0,
    };

    fetchMock
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(makeStatus({ sources: [source] })) })
      // DELETE
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ success: true }) })
      // Re-fetch status
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(makeStatus()) });

    const FreeProxyPoolPanel = await loadPanel();
    const TestWrapper = () => <FreeProxyPoolPanel />;

    render(<TestWrapper />);

    await waitFor(() => expect(screen.getByText("Test Source")).toBeInTheDocument());

    // Click delete button (has material-symbols-outlined "delete" span; find by proximity to source)
    const deleteBtn = screen.getByTestId("card").querySelector('button[title="Delete source"]');
    expect(deleteBtn).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(deleteBtn);
    });

    // ConfirmModal should be open
    await waitFor(() => expect(screen.getByTestId("confirm-modal")).toBeInTheDocument());
    expect(screen.getByText("Delete Proxy Source")).toBeInTheDocument();

    // Click Confirm
    await act(async () => {
      fireEvent.click(screen.getByTestId("confirm-ok"));
    });

    await waitFor(() => {
      const calls = fetchMock.mock.calls.filter((c) => c[0].includes("/api/proxy-sources/src-1") && c[1].method === "DELETE");
      expect(calls).toHaveLength(1);
    });

    expect(mockNotify.success).toHaveBeenCalledWith("Source deleted");
  });

  it("opens log modal and fetches events", async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(makeStatus()) })
      // Log modal open -> fetch events
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(makeEvents()) });

    const FreeProxyPoolPanel = await loadPanel();
    const TestWrapper = () => <FreeProxyPoolPanel />;

    render(<TestWrapper />);

    await waitFor(() => expect(screen.getByText("Free Proxy Pool")).toBeInTheDocument());

    // Click View Log
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /View Log/i }));
    });

    // Modal open, events fetched
    await waitFor(() => expect(screen.getByTestId("modal")).toBeInTheDocument());
    expect(screen.getByText("Proxy Events (Curated)")).toBeInTheDocument();

    // Events list rendered (empty state since no events in default makeEvents)
    expect(screen.getByText("No events")).toBeInTheDocument();

    // Level filter change triggers re-fetch
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(makeEvents()) });
    const levelSelect = screen.getByTestId("modal").querySelector("select");
    expect(levelSelect).not.toBeNull();
    await act(async () => {
      fireEvent.change(levelSelect, { target: { value: "error" } });
    });
    await waitFor(() => {
      const calls = fetchMock.mock.calls.filter((c) => c[0].includes("/api/proxy-events"));
      expect(calls.length).toBeGreaterThan(1);
    });
  });

  it("renders source rows with state badge, newCount, admitRate, lastFetchedAt", async () => {
    const source = {
      id: "src-1",
      url: "https://example.com/list.txt",
      name: "My Source",
      isActive: true,
      state: "active",
      newCount: 5,
      admitRate: 0.73,
      lastFetchedAt: Date.now(),
      lastError: null,
      failStreak: 0,
    };

    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve(makeStatus({ sources: [source] })) });

    const FreeProxyPoolPanel = await loadPanel();
    const TestWrapper = () => <FreeProxyPoolPanel />;

    render(<TestWrapper />);

    await waitFor(() => expect(screen.getByText("My Source")).toBeInTheDocument());
    expect(screen.getByText("active")).toBeInTheDocument(); // state badge
    expect(screen.getByText("+5 new")).toBeInTheDocument(); // newCount badge
    expect(screen.getByText("73% admit")).toBeInTheDocument(); // admitRate badge
    expect(screen.getByText(/Fetched:/)).toBeInTheDocument(); // lastFetchedAt
  });

  it("renders working-set numbers and per-provider badges", async () => {
    const ws = {
      enabled: true,
      servable: 42,
      candidates: 8,
      reservoir: 50,
      inflight: 3,
      activeLeases: 2,
      target: 10,
      avgLatencyMs: 123,
      providers: { openai: 30, anthropic: 12 },
    };

    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve(makeStatus({ workingSet: ws, mode: true })) });

    const FreeProxyPoolPanel = await loadPanel();
    const TestWrapper = () => <FreeProxyPoolPanel />;

    render(<TestWrapper />);

    await waitFor(() => expect(screen.getByText("Free Proxy Pool")).toBeInTheDocument());
    expect(screen.getByText("Live: 42")).toBeInTheDocument();
    expect(screen.getByText("Reservoir: 50")).toBeInTheDocument();
    expect(screen.getByText("Target: 10")).toBeInTheDocument();
    expect(screen.getByText("Avg: 123ms")).toBeInTheDocument();
    expect(screen.getByText("In-flight: 3")).toBeInTheDocument();
    expect(screen.getByText("Leases: 2")).toBeInTheDocument();
    expect(screen.getByText("openai: 30")).toBeInTheDocument();
    expect(screen.getByText("anthropic: 12")).toBeInTheDocument();
  });
});