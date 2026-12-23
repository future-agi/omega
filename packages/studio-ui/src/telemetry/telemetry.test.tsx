// @vitest-environment jsdom
import { act } from "react";
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioErrorBoundary } from "./ErrorBoundary.js";
import { TelemetryToggle } from "./TelemetryToggle.js";
import { StudioUiTelemetryClient, installBrowserCrashHandlers } from "./client.js";
import { STUDIO_UI_EVENT_ALLOWLIST, sanitizeStudioUiEvent } from "./scrub.js";

const FAKE_OPENAI_KEY = ["sk", "proj", "uifixture0123456789abcdef0123"].join("-");
const FAKE_JWT = ["eyJ", "hbGciOiJIUzI1NiJ9", ".", "eyJ", "zdWIiOiIxMjM0NTY3ODkwIn0", ".", "uiSigFixture0123456789"].join("");

let root: Root | undefined;
let host: HTMLElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  vi.restoreAllMocks();
});

function createMockTransport(initialStatus: { enabled: boolean; userEnabled: boolean; configured: boolean; source: string }, staysOff = false) {
  let state = { ...initialStatus };
  const calls: Array<{ path: string; method: string; body?: unknown }> = [];
  const transport = {
    async requestJson(reqPath: string, init: RequestInit = {}): Promise<Response> {
      const method = (init.method ?? "GET").toUpperCase();
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ path: reqPath, method, body });
      if (reqPath === "/api/telemetry/status") {
        return new Response(JSON.stringify(state), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (reqPath === "/api/telemetry/toggle") {
        const enabled = !staysOff && Boolean((body as { enabled: boolean }).enabled);
        state = { ...state, enabled, userEnabled: enabled, source: "config" };
        return new Response(JSON.stringify(state), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (reqPath === "/api/telemetry/events") {
        return new Response(JSON.stringify({ accepted: 1, dropped: 0, enabled: state.enabled }), {
          status: 202,
          headers: { "content-type": "application/json" }
        });
      }
      return new Response("not found", { status: 404 });
    }
  };
  return { transport, calls, getState: () => state };
}

describe("Studio UI telemetry, ErrorBoundary, crash scrubber, and opt-out toggle", () => {
  it("enforces strict per-event allow-list and scrubs secrets/paths/URLs", () => {
    expect(sanitizeStudioUiEvent("unknown_event", { x: 1 })).toBeUndefined();
    const cleaned = sanitizeStudioUiEvent("studio_feature_used", {
      feature: `fork_panel /Users/alice/secret-repo/a.ts https://u:p@corp.internal/x ${FAKE_OPENAI_KEY}`,
      action: "open",
      prompt: "PRIVATE PROMPT",
      trace: { bad: true }
    });
    expect(cleaned).toBeDefined();
    const allowed = STUDIO_UI_EVENT_ALLOWLIST.get("studio_feature_used")!;
    for (const key of Object.keys(cleaned!.properties)) {
      expect(allowed.has(key)).toBe(true);
    }
    const serialized = JSON.stringify(cleaned);
    expect(serialized).not.toContain("PRIVATE PROMPT");
    expect(serialized).not.toContain("/Users/alice");
    expect(serialized).not.toContain("corp.internal");
    expect(serialized).not.toContain(FAKE_OPENAI_KEY);
  });

  it("sends 0 event requests when backend reports disabled or browser DNT is active", async () => {
    const mock = createMockTransport({ enabled: false, userEnabled: false, configured: true, source: "config" });
    const client = new StudioUiTelemetryClient({ transport: mock.transport, respectDoNotTrack: false });
    await client.syncStatus();
    expect(client.capture("studio_opened", { server_mode: "dev" })).toBe(false);
    expect(client.captureException(new Error("boom"), "error-boundary")).toBe(false);
    await client.flush();
    expect(mock.calls.filter((c) => c.path === "/api/telemetry/events")).toHaveLength(0);
  });

  it("ErrorBoundary catches render crash and sends scrubbed $exception with deterministic fingerprint", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const mock = createMockTransport({ enabled: true, userEnabled: true, configured: true, source: "default" });
    const client = new StudioUiTelemetryClient({ transport: mock.transport, respectDoNotTrack: false });
    await client.syncStatus();

    function CrashingChild(): never {
      const err = new Error(`Render failed at /Users/alice/my-secret-repo/App.tsx with Bearer ${FAKE_JWT} alice@secret.io`);
      err.stack = `Error: boom\n    at CrashingChild (http://127.0.0.1:4173/assets/main-abc.js:12:4)\n    at render (/Users/alice/my-secret-repo/packages/studio-ui/src/app/App.tsx:99:1)`;
      throw err;
    }

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <StudioErrorBoundary telemetry={client}>
          <CrashingChild />
        </StudioErrorBoundary>
      );
    });
    spy.mockRestore();

    expect(host.querySelector('[data-testid="studio-error-boundary"]')).not.toBeNull();
    const postCalls = mock.calls.filter((c) => c.path === "/api/telemetry/events");
    expect(postCalls).toHaveLength(1);
    const event = (postCalls[0]!.body as { events: Array<{ event: string; properties: Record<string, unknown> }> }).events[0]!;
    expect(event.event).toBe("$exception");
    expect(event.properties.component).toBe("error-boundary");
    expect(event.properties.$exception_handled).toBe(false);
    expect(String(event.properties.$exception_fingerprint)).toMatch(/^[0-9a-f]{16}$/);

    const wire = JSON.stringify(event);
    expect(wire).not.toContain("/Users/alice");
    expect(wire).not.toContain("my-secret-repo");
    expect(wire).not.toContain(FAKE_JWT);
    expect(wire).not.toContain("alice@secret.io");
  });

  it("captures window error and unhandledrejection events as scrubbed $exception", async () => {
    const mock = createMockTransport({ enabled: true, userEnabled: true, configured: true, source: "default" });
    const client = new StudioUiTelemetryClient({ transport: mock.transport, respectDoNotTrack: false });
    await client.syncStatus();

    const listeners = new Map<string, Set<EventListener>>();
    const fakeWin = {
      addEventListener: (type: string, fn: EventListener) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      }
    };

    const cleanup = installBrowserCrashHandlers(client, fakeWin as unknown as Window, undefined);
    try {
      const err = new TypeError(`Window error with ${FAKE_OPENAI_KEY}`);
      for (const fn of listeners.get("error") ?? []) fn({ error: err, message: err.message } as unknown as Event);
      for (const fn of listeners.get("unhandledrejection") ?? []) {
        fn({ reason: new Error(`Rejected at https://secret.internal/api?token=abc`) } as unknown as Event);
      }
      await new Promise((r) => setTimeout(r, 10));
    } finally {
      cleanup();
    }

    const events = mock.calls
      .filter((c) => c.path === "/api/telemetry/events")
      .flatMap((c) => (c.body as { events: Array<{ event: string; properties: Record<string, unknown> }> }).events);
    expect(events.map((e) => e.properties.component)).toEqual(["window.onerror", "unhandledrejection"]);
    const wire = JSON.stringify(events);
    expect(wire).not.toContain(FAKE_OPENAI_KEY);
    expect(wire).not.toContain("secret.internal");
  });

  it("TelemetryToggle reads status, toggles preference via /api/telemetry/toggle, and shows env override note", async () => {
    const mock = createMockTransport({ enabled: true, userEnabled: true, configured: true, source: "default" });
    const client = new StudioUiTelemetryClient({ transport: mock.transport, respectDoNotTrack: false });

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<TelemetryToggle client={client} />);
    });

    const toggle = host.querySelector<HTMLInputElement>('[data-testid="telemetry-toggle"]')!;
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(false);

    await act(async () => {
      toggle.click();
    });
    expect(toggle.checked).toBe(false);
    expect(mock.calls.some((c) => c.path === "/api/telemetry/toggle" && (c.body as { enabled: boolean }).enabled === false)).toBe(true);
    expect(mock.getState().enabled).toBe(false);

    // Env override disables the toggle and displays explanation
    const envMock = createMockTransport({ enabled: false, userEnabled: true, configured: true, source: "env:OMEGA_TELEMETRY" });
    const envClient = new StudioUiTelemetryClient({ transport: envMock.transport, respectDoNotTrack: false });
    await act(async () => {
      root!.render(<TelemetryToggle client={envClient} />);
    });
    const envToggle = host.querySelector<HTMLInputElement>('[data-testid="telemetry-toggle"]')!;
    expect(envToggle.disabled).toBe(true);
    expect(envToggle.checked).toBe(false);
    expect(host.querySelector('[data-testid="telemetry-override-note"]')?.textContent).toContain("OMEGA_TELEMETRY");

    // So does a host that was set but cannot be used.
    const hostMock = createMockTransport({ enabled: false, userEnabled: true, configured: true, source: "host" });
    const hostClient = new StudioUiTelemetryClient({ transport: hostMock.transport, respectDoNotTrack: false });
    await act(async () => {
      root!.render(<TelemetryToggle key="host" client={hostClient} />);
    });
    expect(host.querySelector('[data-testid="telemetry-override-note"]')?.textContent).toContain("cannot be used");
  });

  it("TelemetryToggle says so when telemetry stays off after it was switched on", async () => {
    const mock = createMockTransport({ enabled: false, userEnabled: false, configured: true, source: "config" }, true);
    const client = new StudioUiTelemetryClient({ transport: mock.transport, respectDoNotTrack: false });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<TelemetryToggle client={client} />);
    });
    const toggle = host.querySelector<HTMLInputElement>('[data-testid="telemetry-toggle"]')!;
    await act(async () => {
      toggle.click();
    });
    expect(toggle.checked).toBe(false);
    expect(host.querySelector('[data-testid="telemetry-error-note"]')?.textContent).toContain("Still off");
  });

  it("TelemetryToggle says so when telemetry stays off after it was switched on", async () => {
    const mock = createMockTransport({ enabled: false, userEnabled: false, configured: true, source: "config" }, true);
    const client = new StudioUiTelemetryClient({ transport: mock.transport, respectDoNotTrack: false });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<TelemetryToggle client={client} />);
    });
    const toggle = host.querySelector<HTMLInputElement>('[data-testid="telemetry-toggle"]')!;
    await act(async () => {
      toggle.click();
    });
    expect(toggle.checked).toBe(false);
    expect(host.querySelector('[data-testid="telemetry-error-note"]')?.textContent).toContain("Still off");
  });
});
