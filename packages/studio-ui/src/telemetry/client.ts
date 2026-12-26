// Lightweight zero-dependency browser telemetry client for Omega Studio UI.
// Respects Studio's strict `connect-src 'self'` CSP by forwarding allow-listed events
// and scrubbed crash payloads to the same-origin Studio backend `/api/telemetry/*` routes.

import {
  buildBrowserExceptionProperties,
  sanitizeStudioUiEvent,
  type StudioUiEventName,
  type StudioUiTelemetryPrimitive
} from "./scrub.js";

export interface StudioUiTelemetryStatus {
  readonly enabled: boolean;
  readonly userEnabled: boolean;
  readonly configured: boolean;
  readonly source: string;
}

export interface StudioUiTelemetryTransport {
  requestJson(path: string, init?: RequestInit): Promise<Response>;
}

export interface StudioUiTelemetryClientOptions {
  readonly transport?: StudioUiTelemetryTransport;
  readonly flushIntervalMs?: number;
  readonly maxBatchSize?: number;
  readonly respectDoNotTrack?: boolean;
}

interface QueuedUiEvent {
  readonly event: StudioUiEventName;
  readonly properties: Record<string, StudioUiTelemetryPrimitive>;
}

const DEFAULT_FLUSH_INTERVAL_MS = 4_000;
const DEFAULT_MAX_BATCH_SIZE = 10;
const MAX_QUEUE_SIZE = 50;

function browserDoNotTrackEnabled(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as { doNotTrack?: string | null };
  const win = typeof window !== "undefined" ? (window as { doNotTrack?: string | null }) : undefined;
  const value = (nav.doNotTrack ?? win?.doNotTrack ?? "").toLowerCase();
  return value === "1" || value === "yes";
}

function ownField(obj: unknown, key: string): unknown {
  if (obj === null || obj === undefined || typeof obj !== "object") return undefined;
  return Object.hasOwn(obj, key) ? (obj as Record<string, unknown>)[key] : undefined;
}

export class StudioUiTelemetryClient {
  private transport: StudioUiTelemetryTransport | undefined;
  private readonly flushIntervalMs: number;
  private readonly maxBatchSize: number;
  private readonly respectDoNotTrack: boolean;
  private status: StudioUiTelemetryStatus = {
    enabled: false,
    userEnabled: true,
    configured: false,
    source: "default"
  };
  private statusLoaded = false;
  private readonly queue: QueuedUiEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly listeners = new Set<() => void>();

  constructor(options: StudioUiTelemetryClientOptions = {}) {
    this.transport = Object.hasOwn(options, "transport") ? options.transport : undefined;
    this.flushIntervalMs = Math.max(250, (Object.hasOwn(options, "flushIntervalMs") ? options.flushIntervalMs : undefined) ?? DEFAULT_FLUSH_INTERVAL_MS);
    this.maxBatchSize = Math.max(1, (Object.hasOwn(options, "maxBatchSize") ? options.maxBatchSize : undefined) ?? DEFAULT_MAX_BATCH_SIZE);
    this.respectDoNotTrack = Object.hasOwn(options, "respectDoNotTrack") ? options.respectDoNotTrack !== false : true;
  }

  setTransport(transport: StudioUiTelemetryTransport | undefined): void {
    this.transport = transport;
  }

  getStatus(): StudioUiTelemetryStatus {
    if (this.respectDoNotTrack && browserDoNotTrackEnabled()) {
      return { ...this.status, enabled: false, source: "browser:DNT" };
    }
    return this.status;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private publish(): void {
    for (const listener of [...this.listeners]) {
      try { listener(); } catch { /* ignore listener errors */ }
    }
  }

  async syncStatus(): Promise<StudioUiTelemetryStatus> {
    if (this.respectDoNotTrack && browserDoNotTrackEnabled()) {
      this.status = { enabled: false, userEnabled: this.status.userEnabled, configured: false, source: "browser:DNT" };
      this.statusLoaded = true;
      this.queue.length = 0;
      this.clearTimer();
      this.publish();
      return this.getStatus();
    }
    if (this.transport === undefined || typeof this.transport.requestJson !== "function") {
      return this.getStatus();
    }
    try {
      const response = await this.transport.requestJson("/api/telemetry/status", { method: "GET" });
      if (!response.ok) return this.getStatus();
      const data: unknown = await response.json();
      const enabled = ownField(data, "enabled");
      const userEnabled = ownField(data, "userEnabled");
      const configured = ownField(data, "configured");
      const source = ownField(data, "source");
      if (typeof enabled === "boolean") {
        this.status = {
          enabled,
          userEnabled: typeof userEnabled === "boolean" ? userEnabled : enabled,
          configured: typeof configured === "boolean" ? configured : false,
          source: typeof source === "string" ? source : "default"
        };
        this.statusLoaded = true;
        if (!this.status.enabled || !this.status.configured) {
          this.queue.length = 0;
          this.clearTimer();
        }
        this.publish();
      }
    } catch {
      /* offline or unavailable: stay silent */
    }
    return this.getStatus();
  }

  async setEnabled(enabled: boolean): Promise<StudioUiTelemetryStatus> {
    if (this.transport === undefined || typeof this.transport.requestJson !== "function") {
      this.status = { ...this.status, enabled: Boolean(enabled), userEnabled: Boolean(enabled), source: "config" };
      if (!this.status.enabled) {
        this.queue.length = 0;
        this.clearTimer();
      }
      this.publish();
      return this.getStatus();
    }
    const response = await this.transport.requestJson("/api/telemetry/toggle", {
      method: "POST",
      body: JSON.stringify({ enabled: Boolean(enabled) })
    });
    if (!response.ok) {
      throw new Error(`Telemetry toggle failed (${response.status})`);
    }
    const data: unknown = await response.json();
    const nextEnabled = ownField(data, "enabled");
    const nextUserEnabled = ownField(data, "userEnabled");
    const nextConfigured = ownField(data, "configured");
    const nextSource = ownField(data, "source");
    this.status = {
      enabled: typeof nextEnabled === "boolean" ? nextEnabled : Boolean(enabled),
      userEnabled: typeof nextUserEnabled === "boolean" ? nextUserEnabled : Boolean(enabled),
      configured: typeof nextConfigured === "boolean" ? nextConfigured : this.status.configured,
      source: typeof nextSource === "string" ? nextSource : "config"
    };
    this.statusLoaded = true;
    if (!this.status.enabled) {
      this.queue.length = 0;
      this.clearTimer();
    }
    this.publish();
    return this.getStatus();
  }

  private canSend(): boolean {
    if (this.respectDoNotTrack && browserDoNotTrackEnabled()) return false;
    if (!this.statusLoaded) return false;
    return this.status.enabled && this.status.configured && this.transport !== undefined;
  }

  capture(event: StudioUiEventName | string, properties?: Readonly<Record<string, unknown>>): boolean {
    try {
      if (!this.canSend()) return false;
      const sanitized = sanitizeStudioUiEvent(event, properties);
      if (sanitized === undefined) return false;
      if (this.queue.length >= MAX_QUEUE_SIZE) this.queue.shift();
      this.queue.push(sanitized);
      if (this.queue.length >= this.maxBatchSize) {
        void this.flush();
      } else {
        this.scheduleFlush();
      }
      return true;
    } catch {
      return false;
    }
  }

  captureException(error: unknown, component: string, handled = false): boolean {
    try {
      if (!this.canSend()) return false;
      const props = buildBrowserExceptionProperties(error, component, handled);
      return this.capture("$exception", props);
    } catch {
      return false;
    }
  }

  private scheduleFlush(): void {
    if (this.timer !== undefined) return;
    this.timer = globalThis.setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.flushIntervalMs);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      globalThis.clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  async flush(): Promise<boolean> {
    this.clearTimer();
    if (this.queue.length === 0) return true;
    if (!this.canSend() || this.transport === undefined || typeof this.transport.requestJson !== "function") {
      this.queue.length = 0;
      return false;
    }
    const batch = this.queue.splice(0, this.maxBatchSize);
    try {
      const response = await this.transport.requestJson("/api/telemetry/events", {
        method: "POST",
        keepalive: true,
        body: JSON.stringify({ events: batch })
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  resetForTests(): void {
    this.clearTimer();
    this.queue.length = 0;
    this.statusLoaded = false;
    this.status = { enabled: false, userEnabled: true, configured: false, source: "default" };
    this.transport = undefined;
  }
}

export const studioTelemetry = new StudioUiTelemetryClient();

/**
 * Install global browser crash handlers (`window.onerror`, `window.onunhandledrejection`,
 * and `pagehide`/`visibilitychange` flush) on the given telemetry client.
 */
export function installBrowserCrashHandlers(
  client: StudioUiTelemetryClient = studioTelemetry,
  target: Pick<Window, "addEventListener" | "removeEventListener"> | undefined = typeof window !== "undefined" ? window : undefined,
  doc: Pick<Document, "addEventListener" | "removeEventListener" | "visibilityState"> | undefined = typeof document !== "undefined" ? document : undefined
): () => void {
  // Test and non-browser hosts may stub window/document without the EventTarget methods.
  if (typeof target?.addEventListener !== "function" || typeof target.removeEventListener !== "function") return () => undefined;
  const docEvents = typeof doc?.addEventListener === "function" && typeof doc.removeEventListener === "function" ? doc : undefined;

  const onError = (event: Event): void => {
    const errEvent = event as ErrorEvent;
    const err = errEvent.error ?? (typeof errEvent.message === "string" ? new Error(errEvent.message) : new Error("Uncaught window error"));
    client.captureException(err, "window.onerror", false);
    void client.flush();
  };

  const onRejection = (event: Event): void => {
    const rejEvent = event as PromiseRejectionEvent;
    const reason = rejEvent.reason;
    const err = reason instanceof Error ? reason : new Error(typeof reason === "string" ? reason : "Unhandled promise rejection");
    client.captureException(err, "unhandledrejection", false);
    void client.flush();
  };

  const onPageHide = (): void => {
    void client.flush();
  };

  const onVisibilityChange = (): void => {
    if (doc?.visibilityState === "hidden") {
      void client.flush();
    }
  };

  target.addEventListener("error", onError);
  target.addEventListener("unhandledrejection", onRejection);
  target.addEventListener("pagehide", onPageHide);
  docEvents?.addEventListener("visibilitychange", onVisibilityChange);

  return () => {
    target.removeEventListener("error", onError);
    target.removeEventListener("unhandledrejection", onRejection);
    target.removeEventListener("pagehide", onPageHide);
    docEvents?.removeEventListener("visibilitychange", onVisibilityChange);
  };
}

/** Track run/step inspection and story/map view toggles from EntryView. */
export function trackEntryRunInspected(runId: string | undefined, step: number | undefined, rawStatus: unknown): void {
  if (runId === undefined) return;
  const status = typeof rawStatus === "string" && ["running", "succeeded", "failed", "interrupted", "cancelled", "queued"].includes(rawStatus)
    ? rawStatus
    : "unknown";
  studioTelemetry.capture("studio_run_inspected", { inspect_kind: step !== undefined ? "step" : "run", run_status: status });
}

export function trackEntryMapToggle(wasOpen: boolean | undefined, isOpen: boolean): void {
  if (wasOpen !== undefined && wasOpen !== isOpen) {
    studioTelemetry.capture("studio_view_changed", { from_view: wasOpen ? "map" : "story", to_view: isOpen ? "map" : "story" });
  }
}
