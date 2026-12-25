/**
 * Playwright-backed {@link BrowserSessionProvider} — the fusion the BROWSER-TAKEOVER PRD calls for.
 *
 * Omega had two disconnected browser systems: a REAL governed Playwright engine (this package's
 * {@link OmegaPlaywrightBrowserToolsProvider}, which moves pixels + DOM) and a GOVERNED SESSION MODEL
 * (`@omega/core` agent-browser: a monotonic {@link BrowserEvent} log,
 * screenshots-as-{@link ArtifactRef}, and a credential-takeover state machine). This provider fuses them:
 * it OBSERVES a live, workspace-governed shared browser and projects it onto the session model, so a
 * session view reads REAL data and the take-over becomes triggerable against the REAL page.
 *
 * Semantics (honest, and different from the in-memory fixture): the workspace's raw browser tools DRIVE
 * the shared page (rich selector/role/coordinate inputs the model already uses); THIS provider RECORDS the
 * resulting reality — each `browser_*` call appends a {@link BrowserEvent} and captures ONE screenshot of
 * the live page into the artifact sink as an {@link ArtifactRef}. So it does not re-drive (no double
 * navigation) and it does not re-gate (the workspace autonomy layer already governs the raw tools). What it
 * DOES own, code-enforced, is the CREDENTIAL TAKE-OVER: while a window is open the agent's observation is
 * suspended — every capture is REFUSED and emits `observation.suspended`, so no PNG of a password field is
 * ever stored (PRD §4, the input-isolation guarantee).
 *
 * Reused from `@omega/core` verbatim (no security-logic duplication): the deterministic content screen
 * ({@link screenBrowserContent}) and the ground-truth close receipt ({@link buildBrowserCloseReceipt}). The
 * small take-over state machine + sequenced event log are implemented here (faithful to the core guards) so
 * this package needs no core-internal export.
 *
 * @module session-provider
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import {
  AgentBrowserError,
  buildBrowserCloseReceipt,
  screenBrowserContent,
  HumanActionLog,
  isSensitiveField,
  stripUrlQuery,
  OMEGA_AGENT_BROWSER_EVENT_PROTOCOL,
  OMEGA_AGENT_BROWSER_PROVIDER_PROTOCOL,
  type AgentProcessRef,
  type ArtifactRef,
  type BrowserActInput,
  type BrowserActionKind,
  type BrowserActionResult,
  type BrowserArtifactSink,
  type BrowserContentFlag,
  type BrowserDomRead,
  type BrowserEvent,
  type BrowserEventKind,
  type BrowserNavigateInput,
  type BrowserNavigation,
  type BrowserNativeDialog,
  type BrowserReadDomOptions,
  type BrowserScreenshot,
  type BrowserScreenshotOptions,
  type BrowserSession,
  type BrowserSessionEventSubscriber,
  type BrowserSessionProvider,
  type BrowserSessionSummary,
  type BrowserTakeoverEndInput,
  type BrowserTakeoverReceipt,
  type BrowserTakeoverStartInput,
  type BrowserTakeoverState,
  type CloseBrowserSessionOptions,
  type GroundTruthReceipt,
  type HumanActionEntry,
  type JsonObject,
  type JsonValue,
  type OpenBrowserSessionInput
} from "@omega/core";
import type { CdpTakeoverStartOptions, TakeoverDownload, TakeoverInputEvent, TakeoverScreencastFrame } from "./cdp-takeover.js";
import { hostCalls } from "./denial-callers.js";
import {
  OMEGA_BROWSER_NATIVE_EVIDENCE_MAX_ACCESSIBILITY_SNAPSHOT_BYTES,
  OMEGA_BROWSER_NATIVE_EVIDENCE_MAX_SCREENSHOT_BYTES,
} from "./native-evidence-limits.js";
import {
  canonicalBrowserAllowedOrigins,
  type OmegaBrowserNativeEvidenceCapture
} from "./index.js";

/**
 * The narrow read view of a live browser this provider observes. The package's
 * {@link OmegaPlaywrightBrowserToolsProvider} satisfies it structurally; a fake satisfies it in tests, so
 * this module carries no static Playwright dependency of its own.
 */
export interface BrowserPageSource {
  hasPage(): boolean;
  currentUrl(): string;
  /** Synchronous modal state; no page execution. Recording defers screenshot/storage reads while pending. */
  currentNativeDialog?(): BrowserNativeDialog | undefined;
  capturePng(): Promise<{ readonly bytes: Uint8Array; readonly totalBytes: number; readonly truncated: boolean } | undefined>;
  pageText(maxChars?: number): Promise<string>;
  pageTitle(): Promise<string>;
  storageState(): Promise<unknown | undefined>;
  /**
   * Watch the browser while the session provider shuts down: one that no longer answers is let go of, so that nothing waits for it.
   * Returns the call that ends the watch. Without it a shutdown waits for the browser as long as it takes.
   */
  endWhenSilent?(): () => void;
  /**
   * Capture the provider's bounded, credential-safe terminal evidence from its already-live page. This is
   * optional so non-Playwright sources retain the legacy screenshot-only terminal-evidence path.
   */
  captureNativeEvidence?(): Promise<OmegaBrowserNativeEvidenceCapture>;
  // ── INTERACTIVE take-over (V2), all OPTIONAL so a non-CDP page source (a fake, a non-Chromium engine)
  //    degrades cleanly: the provider treats their absence as "screencast unavailable" and fails closed. ──
  /** True iff this page can host a CDP screencast+input take-over (a live Chromium page). */
  canScreencast?(): boolean;
  /** Start the CDP JPEG screencast + credential-safe reporter; frames + safe signals flow to the options. */
  startScreencast?(options: CdpTakeoverStartOptions): Promise<void>;
  /** Stop the CDP screencast + detach. Idempotent. */
  stopScreencast?(): Promise<void>;
  /** Dispatch one normalized-coordinate mouse/wheel/key event to the live page over CDP. */
  dispatchInput?(evt: TakeoverInputEvent): Promise<void>;
  /**
   * Subscribe to a backing-browser/page DISCONNECT (the Chromium process died/crashed/slept, or the CDP link
   * dropped). The take-over authority wires this to END the window instead of leaving it open over a dead
   * surface (defect #4). OPTIONAL: a fake / non-CDP page source lacks it, and the authority still fails closed
   * via {@link canScreencast}. Returns an unsubscribe fn.
   */
  onDisconnect?(listener: () => void): () => void;
  // ── MULTI-TAB take-over (V2.1), all OPTIONAL: a page source that can't do tabs (a fake, a non-Chromium
  //    engine) simply lacks these and the provider reports a single synthetic tab / refuses tab control. ──
  /** The active tab's stable id (stamped on outbound frames so the strip highlights the right tab). */
  activeTabId?(): string | undefined;
  /** The current ordered tab strip. */
  listTabs?(): Promise<BrowserTabInfo[]>;
  /** Open a new tab (default about:blank) + activate it; optional url. Returns the fresh strip. */
  openTab?(url?: string): Promise<BrowserTabInfo[]>;
  /** Switch the active tab (re-points the screencast+input). Returns the strip. */
  activateTab?(id: string): Promise<BrowserTabInfo[]>;
  /** Close a tab; if active a neighbor is activated. Returns the strip. */
  closeTab?(id: string): Promise<BrowserTabInfo[]>;
  /** Address-bar navigate the active tab (scheme-normalized). Returns the strip. */
  navigateActiveTab?(url: string): Promise<BrowserTabInfo[]>;
  /** History back / forward / reload on the active tab. Returns the strip. */
  tabBack?(): Promise<BrowserTabInfo[]>;
  tabForward?(): Promise<BrowserTabInfo[]>;
  tabReload?(): Promise<BrowserTabInfo[]>;
  /** Abort the active tab's in-flight load (`Page.stopLoading`); clears the active loading flag. Returns the strip. */
  tabStop?(): Promise<BrowserTabInfo[]>;
  /** The last address-bar navigation error (undefined on success) — surfaced on the /tabs result, not swallowed. */
  lastNavError?(): string | undefined;
  /** Subscribe to tab-list changes (open/close/switch/title/url/loading/favicon); returns an unsubscribe fn. */
  subscribeTabs?(listener: (tabs: BrowserTabInfo[]) => void): () => void;
  // ── VNC premium tier + control lock (VNC-BROWSER Phase 4), all OPTIONAL so an in-process / fake page source
  //    degrades cleanly: absent ⇒ the VNC tier is unavailable (fail-closed) and the lock is a no-op. ──
  /**
   * True iff this page can serve the premium VNC tier for the given session — a browser CONTAINER that also
   * exposes a VNC endpoint. In the PER-SESSION container tier (Phase 5) the sessionId selects the right
   * container; a page source that ignores it (a fake, the fixed-endpoint Phase-4 page) still answers correctly.
   */
  canVnc?(sessionId?: string): boolean;
  /** The loopback noVNC endpoint of the session's container (host + noVNC + CDP ports), or undefined for in-process. */
  vncEndpoint?(sessionId?: string): { readonly host: string; readonly cdpPort: number; readonly novncPort: number } | undefined;
  /**
   * VNC-BROWSER Phase 5 — bind the ACTIVE session so a container-tier page attaches to (and resolves VNC for)
   * THAT session's per-session container. The take-over authority calls this at `ensureOpen`, before the agent
   * drives. OPTIONAL: a fixed-endpoint / in-process / fake page source simply lacks it (no per-session routing).
   */
  bindSession?(sessionId: string): void;
  /**
   * Bind an immutable exact-origin policy to a session before browser egress. A page source that cannot enforce
   * this contract is intentionally unusable for policy-bound managed browser work.
   */
  bindSessionAllowedOrigins?(sessionId: string, allowedOrigins: readonly string[]): void;
  /** Start the credential-safe reporter WITHOUT a screencast (VNC tier): human-action signals flow, no pixels. */
  startReporter?(options: CdpTakeoverStartOptions): Promise<void>;
  /** Stop the reporter-only channel. Idempotent. */
  stopReporter?(): Promise<void>;
  /** Engage the control lock so the agent's DRIVE methods refuse while the human holds control. */
  lockAgentInput?(): void;
  /** Release the control lock so the agent may drive again (take-over ended). */
  unlockAgentInput?(): void;
}

/** Bounded diagnostic accounting retained with provider-native terminal evidence. */
export interface BrowserNativeEvidenceDiagnosticSummary {
  readonly entryCount: number;
  readonly retainedChars: number;
  readonly droppedRecords: number;
  readonly truncated: boolean;
}

/** Durable artifact references and observed bindings for one native terminal capture. */
export interface BrowserNativeEvidenceCapture {
  readonly finalUrl: string;
  readonly finalOrigin: string;
  readonly screenshotArtifact: ArtifactRef;
  readonly accessibilitySnapshotArtifact: ArtifactRef;
  readonly consoleArtifact: ArtifactRef;
  readonly networkArtifact: ArtifactRef;
  readonly accessibilitySnapshot: {
    readonly bytes: number;
    readonly totalBytes: number;
    readonly truncated: boolean;
  };
  readonly console: BrowserNativeEvidenceDiagnosticSummary;
  readonly network: BrowserNativeEvidenceDiagnosticSummary;
}

/** One tab in the take-over browser as the strip renders it: stable id + title + url + which is frontmost. */
export interface BrowserTabInfo {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly active: boolean;
  /** True while this tab's main frame is loading — the per-chip spinner (background tabs spin too). */
  readonly loading?: boolean;
  /** The tab's favicon (absolute url or data: URI); empty/absent ⇒ the strip falls back to a globe. */
  readonly favicon?: string;
  /** History availability for the ACTIVE tab (also stamped on the frame); undefined for background tabs. */
  readonly canGoBack?: boolean;
  readonly canGoForward?: boolean;
}

/** One control command on the multi-tab take-over browser (mirrors the frozen `/tabs` transport contract). */
export interface TakeoverTabsCommand {
  readonly action: "list" | "new" | "activate" | "close" | "navigate" | "back" | "forward" | "reload" | "stop";
  readonly id?: string;
  readonly url?: string;
}

/** The result of a `/tabs` control command: the resulting strip + the active id + the active url (for the bar). */
export interface TakeoverTabsResult {
  readonly tabs: readonly BrowserTabInfo[];
  readonly activeTabId?: string;
  readonly url?: string;
  /** Set when a navigate/open failed (host unreachable / invalid) — the panel shows it instead of a silent no-op. */
  readonly navError?: string;
}

/**
 * Sink for durable, per-account persistence of the browser's storage state (cookies + localStorage — the
 * SESSION, never the password). The provider snapshots the live context and hands the state here; the concrete
 * sink (an encrypted, per-account store) lives in the server and resolves the provider-owned session id to its
 * trusted account, so THIS provider stays account-agnostic. Persistence must never break a browse: the provider
 * swallows a rejected `persist` and keeps going.
 */
export interface BrowserStorageStatePersistence {
  /**
   * Persist a snapshot for the server-owned browser session that produced it. `sessionId` is supplied by the
   * session provider, never by browser-tool input, so a server adapter can resolve the session's trusted owner.
   */
  persist(storageState: unknown, sessionId: string): void | Promise<void>;
}

/**
 * One frame re-emitted to the panel over the take-over stream. `masked` is true while a credential field is
 * reported focused. After that signal, masked frames carry no JPEG (`base64`/`width`/`height` are absent).
 * This does not claim that focus detection precedes every sensitive value or that transport buffers never
 * receive pixels.
 */
export interface TakeoverStreamFrame {
  readonly seq: number;
  readonly masked: boolean;
  readonly format?: "jpeg";
  readonly base64?: string;
  readonly width?: number;
  readonly height?: number;
  readonly offsetTop?: number;
  /** CSS cursor keyword under the human's pointer, so the panel shapes the real OS cursor (hand/text/…). */
  readonly cursor?: string;
  // ── MULTI-TAB (V2.1): tab state PIGGY-BACKED on the frame so the strip stays live over the SAME SSE sink.
  //    Every frame stamps the active tab id + its live url (address bar + active highlight); the FULL strip is
  //    attached only on the frame right after a tab-list change (open/close/switch/title/url) — a plain
  //    picture frame otherwise carries none of it. This keeps the frozen frame contract additive and never
  //    trips a masked-frame check (a real frame still carries base64; a masked frame still carries masked:true).
  readonly activeTabId?: string;
  readonly url?: string;
  readonly tabs?: readonly BrowserTabInfo[];
  // ── COMPLETENESS (active-tab chrome state, stamped every frame like `cursor` — ride masked frames too, since
  //    loading/history/security are not credentials): the panel's throbber, progress bar, back/forward greying,
  //    Stop button, and real lock read these. ──
  /** True while the ACTIVE tab is loading — drives the omnibox progress bar + Reload↔Stop swap. */
  readonly loading?: boolean;
  /** History availability for the ACTIVE tab — greys the Back/Forward buttons. */
  readonly canGoBack?: boolean;
  readonly canGoForward?: boolean;
  /** Coarse connection-security keyword for the ACTIVE tab (secure/insecure/neutral/unknown); absent ⇒ scheme-based. */
  readonly security?: string;
  /** A download signal (begin/progress/complete) for the panel's download shelf; one-shot per update. */
  readonly download?: TakeoverDownload;
}

/** A frame sink the SSE route subscribes to the take-over stream. */
export type TakeoverFrameSubscriber = (frame: TakeoverStreamFrame) => void;

/** In-flight take-over window (faithful to the core `TakeoverState`): present only while a window is open. */
interface TakeoverState {
  readonly leaseId: string;
  readonly generation: number;
  readonly actor: string;
  readonly reason?: string;
  readonly ownerConversationId?: string;
  readonly startedAt: string;
  readonly startSequence: number;
  expiresAtMs: number;
  expiresAt: string;
  heartbeatAt: string;
  heartbeatIntervalMs: number;
  suspendedObservations: number;
  /** The credential-safe human-action accumulator for this window (V2); folded into the receipt at end. */
  readonly humanLog: HumanActionLog;
  /** True once the CDP screencast is running for this window (started lazily on the first subscriber). */
  streaming: boolean;
  /** Hand-back is fail-closed: an ending window retains authority until teardown + durability both succeed. */
  phase: "active" | "ending";
  /** A concurrent hand-back joins the same attempt; a failed attempt may be explicitly retried. */
  endPromise?: Promise<BrowserTakeoverReceipt>;
  endReason?: string;
  completion?: {
    readonly endedAt: string;
    readonly resumeUrl?: string;
    readonly humanActions: readonly HumanActionEntry[];
  };
  /** Storage captured at the hand-back boundary, retained unchanged when a sink attempt must be retried. */
  persistenceSnapshot?: PersistenceSnapshot;
  storageStateCaptured?: boolean;
  storageStatePersisted?: boolean;
  handbackError?: string;
  /** In-flight start/teardown tasks close the start-vs-stop races without stopping a not-yet-started channel. */
  streamStart?: Promise<void>;
  streamTeardown?: Promise<void>;
  /**
   * True once the reporter-only channel is running for this window (VNC tier, Phase 4): the credential-safe
   * human-action reporter runs WITHOUT a screencast, so the log flows while pixels transit the human's noVNC WS.
   * Independent of {@link streaming} (a separate CDP session), so the two pixel transports never collide.
   */
  reporterActive: boolean;
  reporterStart?: Promise<void>;
  reporterTeardown?: Promise<void>;
  /** True while the human take-over holds the provider's control lock (agent drive paused). */
  controlLocked: boolean;
  /** The live frame sinks (SSE pumps) subscribed to this window; the screencast stops when the set empties. */
  readonly frameSubscribers: Set<TakeoverFrameSubscriber>;
  // ── MULTI-TAB (V2.1) strip sync state ──
  /** The latest tab strip snapshot from the page source (kept fresh via `subscribeTabs`). */
  latestTabs?: readonly BrowserTabInfo[];
  /** Set when the strip changed since the last emitted frame; the next frame carries the FULL list, then clears. */
  tabsDirty: boolean;
  /** Unsubscribe from the page source's tab-change feed; called on stream teardown. */
  tabsUnsub?: () => void;
  /** Latest pending update per download id, drained in start order, one per frame for legacy consumers. */
  readonly pendingDownloads: TakeoverDownload[];
  /** Unsubscribe from the page source's backing-browser DISCONNECT feed; called at end/force-end (defect #4). */
  disconnectUnsub?: () => void;
}

interface ActiveTakeoverLease {
  readonly sessionId: string;
  readonly leaseId: string;
  readonly generation: number;
}

/** Mutable per-session record. */
interface SessionRec {
  readonly id: string;
  readonly agentRef: AgentProcessRef;
  readonly provider: string;
  task?: string;
  readonly openedAt: string;
  status: BrowserSession["status"];
  currentUrl?: string;
  closedAt?: string;
  sequence: number;
  readonly counts: MutableCounts;
  readonly events: BrowserEvent[];
  readonly flaggedOrigins: Set<string>;
  takeover?: TakeoverState;
  readonly takeoverReceipts: BrowserTakeoverReceipt[];
  lastScreenshot?: ArtifactRef;
  /** Last provider-native capture, valid only while no later browser-session event has changed this state. */
  retainedNativeEvidence?: {
    readonly sequence: number;
    readonly currentUrl: string;
    readonly capture: BrowserNativeEvidenceCapture;
  };
  /**
   * One-shot resume context for the turn that RESUMES right after a take-over ends (V2 §4): the just-minted
   * receipt + the post-takeover live URL. `consumeTakeoverResume` returns + clears it, so only the immediately
   * following agent turn sees the "here is what the human did" note; a later unrelated read gets undefined.
   */
  pendingResumeReceipt?: BrowserTakeoverReceipt;
  pendingResumeUrl?: string;
  /** Set synchronously when close is admitted so no later mutation can race the final summary/receipt. */
  closing?: SessionClosingState;
  /** Operations admitted before close remain drainable; close waits for this count to reach zero. */
  activeOperations: number;
  readonly idleWaiters: Set<() => void>;
}

interface SessionClosingState {
  readonly reason?: string;
  readonly metadata?: JsonObject;
  /** Includes every `withSession` drive admitted before the close gate was raised. */
  readonly driveBarrier: Promise<void>;
  promise?: Promise<GroundTruthReceipt>;
  persistenceSnapshot?: PersistenceSnapshot;
}

interface PersistenceSnapshot {
  readonly sequence: number;
  readonly sessionId: string;
  readonly storageState: unknown;
}

interface DriveContext {
  readonly sessionId: string;
  active: boolean;
}

interface MutableCounts {
  navigations: number;
  actions: number;
  screenshots: number;
  domReads: number;
  approvalsRequired: number;
  approvalsGranted: number;
  approvalsBlocked: number;
  errors: number;
}

/**
 * The daemon-owned per-session take-over CONTAINER lifecycle (VNC-BROWSER Phase 5), injected so the provider
 * can trigger provision/reclaim at the EXACT take-over-window boundaries without importing the server's
 * container registry. Both verbs are fire-and-forget: provisioning is async + idempotent + quota-gated inside
 * the registry (a rejected/absent container just leaves the session on the CDP tier — fail-closed), and
 * release moves the container into its grace window (reclaimed after grace or on the next hard reclaim).
 * Absent ⇒ no container tier (the in-process / hand-launched P1-P4 flow is entirely unchanged).
 */
export interface TakeoverContainerLifecycle {
  /** A take-over window OPENED for this session — provision (or warm-reuse) its browser container. */
  provision(sessionId: string): void;
  /** The take-over window ENDED — release the container into its grace/reclaim window. */
  release(sessionId: string): void;
}

export interface PlaywrightBrowserSessionProviderOptions {
  /** The live browser to observe (the shared Playwright provider). */
  readonly page: BrowserPageSource;
  /** Where screenshots land (an `ArtifactFS` satisfies this structurally). */
  readonly artifactSink: BrowserArtifactSink;
  /** Provider label recorded on sessions. Default "playwright". */
  readonly provider?: string;
  /** Injectable clock; default wall clock. */
  readonly clock?: () => number;
  /** Injectable deterministic id factory for tests; production lease ids otherwise use cryptographic randomness. */
  readonly idFactory?: (prefix: string) => string;
  /** Max chars kept from a DOM read's text. Default 8000. */
  readonly maxTextChars?: number;
  /**
   * Durable, per-account persistence for the "log in once" storage state. When present, the provider snapshots
   * the live context on take-over end + session close (the login-just-happened moments) and, throttled, after
   * an authenticated navigation/action — so a login persists across a daemon restart. Absent ⇒ no persistence.
   */
  readonly persistence?: BrowserStorageStatePersistence;
  /**
   * Minimum ms between the THROTTLED (per-action) persists, so a busy browse doesn't re-encrypt on every step.
   * Forced persists (take-over end, close) ignore this. Default 10_000.
   */
  readonly persistIntervalMs?: number;
  /**
   * INTERACTIVE take-over stream tuning (V2). These shape the CDP screencast for a crisp, smooth in-panel view:
   *  - `takeoverStreamQuality` — JPEG quality 1–100 (default 70: crisp without over-fat frames).
   *  - `takeoverStreamMaxWidth` / `takeoverStreamMaxHeight` — the frame cap in CSS px (default 1440×900); the
   *    live viewport caps it further, so this never upscales — set it ≥ the panel width to render sharp.
   *  - `takeoverHeartbeatMs` — steady-cadence heartbeat in ms (default 100 ≈ 10fps floor). The screencast alone
   *    freezes on a static page; the heartbeat re-captures the current view so the panel stays live. 0 disables.
   */
  readonly takeoverStreamQuality?: number;
  readonly takeoverStreamMaxWidth?: number;
  readonly takeoverStreamMaxHeight?: number;
  readonly takeoverHeartbeatMs?: number;
  /**
   * Provider-wide manual-control lease TTL. The lease is absolute (returned as `expiresAt`) and is reclaimed
   * if the UI/stream-token route stops heartbeating. Default 10 minutes.
   */
  readonly takeoverLeaseTtlMs?: number;
  /** Suggested UI heartbeat cadence for the takeover lease. Default is min(30s, ttl/3). */
  readonly takeoverLeaseHeartbeatMs?: number;
  /**
   * VNC-BROWSER Phase 5: the daemon-owned per-session take-over container lifecycle. When present, a take-over
   * window's open/close provisions/releases a dedicated browser container (the premium VNC tier's durable
   * object). Absent ⇒ no container tier — the CDP screencast tier and the hand-launched P1-P4 flow are unchanged.
   */
  readonly takeoverContainer?: TakeoverContainerLifecycle;
}

function emptyCounts(): MutableCounts {
  return { navigations: 0, actions: 0, screenshots: 0, domReads: 0, approvalsRequired: 0, approvalsGranted: 0, approvalsBlocked: 0, errors: 0 };
}

function clean<T extends Record<string, unknown>>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

function jsonData(value: Record<string, JsonValue | undefined>): JsonObject {
  const out: Record<string, JsonValue> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function combineHandbackError(existing: string | undefined, code?: string | undefined, error?: unknown): string | undefined {
  const parts = new Set((existing ?? "").split(";").filter((part) => part.length > 0));
  if (code !== undefined && code.length > 0) parts.add(code);
  const errorCode = sanitizedErrorCode(error);
  if (errorCode !== undefined) parts.add(errorCode);
  return parts.size > 0 ? [...parts].join(";") : undefined;
}

function sanitizedErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = "code" in error ? (error as { readonly code?: unknown }).code : undefined;
  if (typeof code === "string" && /^[a-z0-9_.-]{1,80}$/u.test(code)) return code;
  const name = error instanceof Error ? error.name : undefined;
  return typeof name === "string" && /^[A-Za-z0-9_.-]{1,80}$/u.test(name) ? name : "error";
}

function hostOf(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  try {
    return new URL(url).host;
  } catch {
    const first = url.split("/", 1)[0]?.trim();
    return first !== undefined && first.length > 0 ? first : undefined;
  }
}

/** Remove credentials, query, and fragment while preserving the URL's otherwise useful public shape. */
function sanitizePublishedUrl(url: string | undefined): string | undefined {
  const value = nonEmpty(url);
  if (value === undefined) return undefined;
  try {
    const parsed = new URL(value);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    const safe = value.split(/[?#]/, 1)[0]?.trim();
    return safe !== undefined && safe.length > 0 ? safe : undefined;
  }
}

/** Credential-window URL projection: host + path only, never query or fragment material. */
function safeTakeoverUrl(url: string | undefined): string | undefined {
  const value = nonEmpty(url);
  if (value === undefined) return undefined;
  const safe = stripUrlQuery(value);
  return safe.length > 0 ? safe : undefined;
}

const URL_FIELD = /(?:url|uri)s?$/i;
const URL_VALUE = /^(?:[a-z][a-z\d+.-]*:\/\/|(?:data|file|mailto|urn):)/i;

/** Sanitize URL-bearing metadata recursively before it becomes an event or artifact record. */
function sanitizeJsonValue(value: JsonValue, key?: string): JsonValue {
  if (typeof value === "string") {
    return (key !== undefined && URL_FIELD.test(key)) || URL_VALUE.test(value) ? (sanitizePublishedUrl(value) ?? "") : value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeJsonValue(entry, key));
  }
  if (value !== null && typeof value === "object") {
    return sanitizeJsonObject(value as JsonObject);
  }
  return value;
}

function sanitizeJsonObject(value: JsonObject): JsonObject {
  const out: Record<string, JsonValue> = {};
  for (const [key, entry] of Object.entries(value)) {
    out[key] = sanitizeJsonValue(entry, key);
  }
  return out;
}

/** Copy a sink-owned ref before publication and strip any token-bearing URI/metadata from that first record. */
function sanitizeArtifactRef(ref: ArtifactRef): ArtifactRef {
  const uri = sanitizePublishedUrl(ref.uri);
  return clean({
    ...ref,
    uri,
    metadata: ref.metadata !== undefined ? sanitizeJsonObject(ref.metadata) : undefined
  }) as ArtifactRef;
}

const MAX_NATIVE_EVIDENCE_DIAGNOSTIC_BYTES = 64 * 1024;
const MAX_NATIVE_EVIDENCE_TOTAL_BYTES =
  OMEGA_BROWSER_NATIVE_EVIDENCE_MAX_SCREENSHOT_BYTES +
  OMEGA_BROWSER_NATIVE_EVIDENCE_MAX_ACCESSIBILITY_SNAPSHOT_BYTES +
  (2 * MAX_NATIVE_EVIDENCE_DIAGNOSTIC_BYTES);

function nativeEvidencePayload(capture: OmegaBrowserNativeEvidenceCapture): {
  readonly screenshot: Uint8Array;
  readonly snapshot: Uint8Array;
  readonly console: Uint8Array;
  readonly network: Uint8Array;
} {
  if (
    !(capture.screenshotPng instanceof Uint8Array) ||
    capture.screenshotPng.byteLength === 0 ||
    capture.screenshotPng.byteLength !== capture.screenshotBytes ||
    capture.screenshotPng.byteLength > OMEGA_BROWSER_NATIVE_EVIDENCE_MAX_SCREENSHOT_BYTES
  ) {
    throw new AgentBrowserError("invalid_input", "Provider-native evidence returned an invalid screenshot payload.");
  }
  if (
    !(capture.accessibilitySnapshotUtf8 instanceof Uint8Array) ||
    capture.accessibilitySnapshotUtf8.byteLength === 0 ||
    capture.accessibilitySnapshotUtf8.byteLength !== capture.accessibilitySnapshotBytes ||
    capture.accessibilitySnapshotUtf8.byteLength > OMEGA_BROWSER_NATIVE_EVIDENCE_MAX_ACCESSIBILITY_SNAPSHOT_BYTES ||
    !Number.isSafeInteger(capture.accessibilitySnapshotTotalBytes) ||
    capture.accessibilitySnapshotTotalBytes < capture.accessibilitySnapshotUtf8.byteLength
  ) {
    throw new AgentBrowserError("invalid_input", "Provider-native evidence returned an invalid accessibility snapshot payload.");
  }
  let decodedSnapshot: string;
  try {
    decodedSnapshot = new TextDecoder("utf-8", { fatal: true }).decode(capture.accessibilitySnapshotUtf8);
  } catch {
    throw new AgentBrowserError("invalid_input", "Provider-native evidence returned a non-UTF-8 accessibility snapshot.");
  }
  if (decodedSnapshot !== capture.accessibilitySnapshot) {
    throw new AgentBrowserError("invalid_input", "Provider-native evidence returned mismatched accessibility snapshot bytes.");
  }
  const console = new TextEncoder().encode(JSON.stringify(capture.console.records));
  const network = new TextEncoder().encode(JSON.stringify(capture.network.records));
  if (
    console.byteLength > MAX_NATIVE_EVIDENCE_DIAGNOSTIC_BYTES ||
    network.byteLength > MAX_NATIVE_EVIDENCE_DIAGNOSTIC_BYTES ||
    capture.screenshotPng.byteLength + capture.accessibilitySnapshotUtf8.byteLength + console.byteLength + network.byteLength >
      MAX_NATIVE_EVIDENCE_TOTAL_BYTES
  ) {
    throw new AgentBrowserError("invalid_input", "Provider-native evidence exceeded terminal persistence limits.");
  }
  return {
    screenshot: capture.screenshotPng,
    snapshot: capture.accessibilitySnapshotUtf8,
    console,
    network
  };
}

function nativeEvidenceOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.username.length === 0 && url.password.length === 0
      ? url.origin
      : undefined;
  } catch {
    return undefined;
  }
}

function nativeEvidenceDiagnosticSummary<T>(diagnostic: {
  readonly records: readonly T[];
  readonly retainedChars: number;
  readonly droppedRecords: number;
  readonly truncated: boolean;
}): BrowserNativeEvidenceDiagnosticSummary {
  return {
    entryCount: diagnostic.records.length,
    retainedChars: diagnostic.retainedChars,
    droppedRecords: diagnostic.droppedRecords,
    truncated: diagnostic.truncated
  };
}

function sanitizeTab(tab: BrowserTabInfo): BrowserTabInfo {
  const url = sanitizePublishedUrl(tab.url) ?? "";
  const favicon = sanitizePublishedUrl(tab.favicon);
  return {
    ...tab,
    url,
    ...(favicon !== undefined ? { favicon } : {})
  };
}

function immutableStorageState(value: unknown): unknown {
  const cloned = structuredClone(value);
  return deepFreeze(cloned, new Set<object>());
}

function deepFreeze(value: unknown, seen: Set<object>): unknown {
  if (value === null || typeof value !== "object" || seen.has(value)) {
    return value;
  }
  seen.add(value);
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child, seen);
  }
  return Object.freeze(value);
}

function humanActionData(entry: HumanActionEntry): JsonObject {
  return jsonData({
    sequence: entry.sequence,
    at: entry.at,
    kind: entry.kind,
    target: entry.target,
    url: entry.url,
    fields: entry.fields !== undefined ? [...entry.fields] : undefined,
    redacted: entry.redacted
  });
}

function immutableHumanActions(entries: readonly HumanActionEntry[]): readonly HumanActionEntry[] {
  return Object.freeze(
    entries.map((entry) =>
      Object.freeze(
        clean({
          ...entry,
          url: safeTakeoverUrl(entry.url),
          fields: entry.fields !== undefined ? Object.freeze([...entry.fields]) : undefined
        }) as HumanActionEntry
      )
    )
  );
}

/**
 * A Playwright-backed session provider that RECORDS a workspace-governed shared browser onto the agent
 * browser session model, and owns the credential take-over window. Keyed by the run's task id.
 */
export class PlaywrightBrowserSessionProvider implements BrowserSessionProvider {
  readonly protocol = OMEGA_AGENT_BROWSER_PROVIDER_PROTOCOL;

  private readonly sessions = new Map<string, SessionRec>();
  private readonly eventSubscribers = new Set<BrowserSessionEventSubscriber>();
  /** Pre-registered human-readable labels (sessionId → conversation title) used as the session `task`. */
  private readonly labels = new Map<string, string>();
  /** Server-derived conversation owners registered before browser execution starts. */
  private readonly ownerConversationIds = new Map<string, string>();
  private readonly page: BrowserPageSource;
  private readonly artifactSink: BrowserArtifactSink;
  private readonly providerLabel: string;
  private readonly clock: () => number;
  private readonly idFactory: (prefix: string) => string;
  private readonly takeoverLeaseIdFactory: () => string;
  private readonly maxTextChars: number;
  private readonly persistence?: BrowserStorageStatePersistence;
  private readonly persistIntervalMs: number;
  /** Fair global drive queue: binding + raw browser action + recording must remain one session-affine transaction. */
  private sessionDriveTail: Promise<void> = Promise.resolve();
  /** Exclusive logical owner of the singleton page while a human takeover is active or handing back. */
  private activeTakeoverLease?: ActiveTakeoverLease;
  private takeoverGeneration = 0;
  private readonly takeoverLeaseTtlMs: number;
  private readonly takeoverLeaseHeartbeatMs: number;
  private takeoverReclaimTimer?: ReturnType<typeof setTimeout>;
  /** Marks work admitted through `withSession`, allowing it to finish after close/shutdown gates are raised. */
  private readonly driveContext = new AsyncLocalStorage<DriveContext>();
  private providerState: "open" | "shutting_down" | "shutdown" = "open";
  private shutdownPromise?: Promise<void>;
  private activeOperations = 0;
  private readonly operationIdleWaiters = new Set<() => void>();
  /** VNC-BROWSER Phase 5: the per-session container lifecycle, driven at the take-over-window boundaries. */
  private readonly takeoverContainer?: TakeoverContainerLifecycle;
  /** INTERACTIVE take-over stream tuning (crispness + continuous cadence). */
  private readonly takeoverStreamQuality: number;
  private readonly takeoverStreamMaxWidth: number;
  private readonly takeoverStreamMaxHeight: number;
  private readonly takeoverHeartbeatMs: number;
  /** Last accepted throttled-persist wall time per session (absent ⇒ the first authenticated action persists). */
  private readonly lastPersistAt = new Map<string, number>();
  /** Serialize storage-state writes and give daemon shutdown one awaitable durability barrier. */
  private persistenceTail: Promise<void> = Promise.resolve();
  private persistenceSequence = 0;
  private readonly lastAcceptedPersistenceSequence = new Map<string, number>();
  /** Rejected full-state snapshots remain isolated by session until a later forced barrier accepts each one. */
  private readonly failedPersistence = new Map<string, PersistenceSnapshot>();
  private readonly persistenceCaptureErrors = new Map<string, unknown>();
  private readonly throttledPersistPending = new Set<string>();
  private readonly persistenceCaptureTasks = new Set<Promise<void>>();
  /** Most recently bound server-owned session; used to persist the page that is actually live at shutdown. */
  private boundSessionId?: string;
  /** Immutable canonical policy by session. This closes policy-swap races before the page source is rebound. */
  private readonly sessionAllowedOrigins = new Map<string, readonly string[]>();
  private tick = 0;

  constructor(options: PlaywrightBrowserSessionProviderOptions) {
    this.page = options.page;
    this.artifactSink = options.artifactSink;
    this.providerLabel = options.provider ?? "playwright";
    this.clock = options.clock ?? (() => Date.now());
    this.idFactory = options.idFactory ?? ((prefix) => `${prefix}_${(this.tick += 1).toString(36)}`);
    this.takeoverLeaseIdFactory = options.idFactory !== undefined
      ? () => options.idFactory!("brlease")
      : () => `brlease_${randomBytes(24).toString("base64url")}`;
    this.maxTextChars = options.maxTextChars ?? 8_000;
    if (options.persistence !== undefined) this.persistence = options.persistence;
    if (options.takeoverContainer !== undefined) this.takeoverContainer = options.takeoverContainer;
    this.persistIntervalMs = options.persistIntervalMs ?? 10_000;
    this.takeoverStreamQuality = options.takeoverStreamQuality ?? 70;
    this.takeoverStreamMaxWidth = options.takeoverStreamMaxWidth ?? 1440;
    this.takeoverStreamMaxHeight = options.takeoverStreamMaxHeight ?? 900;
    this.takeoverHeartbeatMs = options.takeoverHeartbeatMs ?? 100;
    this.takeoverLeaseTtlMs = Math.max(1_000, options.takeoverLeaseTtlMs ?? 10 * 60 * 1000);
    this.takeoverLeaseHeartbeatMs = Math.max(
      500,
      options.takeoverLeaseHeartbeatMs ?? Math.min(30_000, Math.floor(this.takeoverLeaseTtlMs / 3))
    );
  }

  // ── lifecycle ──────────────────────────────────────────────────────────

  async openSession(input: OpenBrowserSessionInput): Promise<BrowserSession> {
    this.assertProviderAccepting();
    if (input?.agentRef?.id === undefined || String(input.agentRef.id).trim().length === 0) {
      throw new AgentBrowserError("invalid_input", "openSession requires an agentRef with an id.");
    }
    const sessionId = nonEmpty(input.sessionId) ?? this.idFactory("brsess");
    if (this.sessions.has(sessionId)) {
      throw new AgentBrowserError("session_already_exists", `Browser session ${sessionId} already exists.`, { sessionId });
    }
    return this.createSession(sessionId, input.agentRef, nonEmpty(input.task), input.metadata);
  }

  /**
   * Idempotently ensure a session for a workspace task (sessionId = task id). Returns the existing session
   * when already open, else opens one. The single entry point the workspace browser wrapper calls before
   * recording a step.
   */
  async ensureOpen(sessionId: string, agentRef: AgentProcessRef, task?: string): Promise<BrowserSession> {
    this.assertProviderAccepting(sessionId);
    // VNC-BROWSER Phase 5: bind the ACTIVE session onto the page source BEFORE the agent drives it (the wrapper
    // calls ensureOpen right before each raw browser tool), so a container-tier page attaches to — and resolves
    // VNC for — THIS session's per-session container. No-op on a fixed-endpoint / in-process / fake page source.
    this.bindSession(sessionId);
    const existing = this.sessions.get(sessionId);
    if (existing !== undefined) {
      return this.snapshot(existing);
    }
    return this.createSession(sessionId, agentRef, nonEmpty(task), undefined);
  }

  /**
   * Bind the managed task's canonical origin list inside the same fair drive queue that owns page rebinding. A
   * second different list for the same session is refused rather than replacing the policy under a live task.
   */
  async bindSessionAllowedOrigins(sessionId: string, allowedOrigins: readonly string[]): Promise<void> {
    this.assertProviderAccepting(sessionId);
    const canonical = canonicalBrowserAllowedOrigins(allowedOrigins);
    await this.runSessionDrive(sessionId, async () => {
      const existing = this.sessionAllowedOrigins.get(sessionId);
      if (existing !== undefined && !sameAllowedOrigins(existing, canonical)) {
        throw new AgentBrowserError(
          "invalid_input",
          `Browser allowed origins are immutable for session ${sessionId}.`,
          { sessionId, allowedOrigins: [...existing], attemptedAllowedOrigins: [...canonical] }
        );
      }
      if (existing === undefined) {
        if (typeof this.page.bindSessionAllowedOrigins !== "function") {
          throw new AgentBrowserError(
            "invalid_input",
            "The configured browser page source cannot enforce managed browser allowed origins.",
            { sessionId, allowedOrigins: [...canonical] }
          );
        }
        this.sessionAllowedOrigins.set(sessionId, canonical);
        try {
          this.bindSession(sessionId);
        } catch (error) {
          this.sessionAllowedOrigins.delete(sessionId);
          throw error;
        }
        return;
      }
      this.bindSession(sessionId);
    });
  }

  /**
   * Serialize one complete browser drive against an explicitly bound session. The workspace wrapper holds this
   * transaction across ensureOpen, the raw Playwright tool, and its screenshot/event recording, preventing another
   * conversation from rebinding the shared page between those phases.
   */
  async withSession<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const releaseOperation = this.acquireProviderOperation(sessionId);
    try {
      const state = this.sessions.get(sessionId);
      if (state?.closing !== undefined) {
        throw this.sessionClosingError(state);
      }
    } catch (error) {
      releaseOperation();
      throw error;
    }
    try {
      return await this.runSessionDrive(sessionId, operation);
    } finally {
      releaseOperation();
    }
  }

  /** Serialize a page operation with browser drives, reusing the current matching drive when one is active. */
  private async runSessionDrive<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    // Fail before joining the finite drive queue when a human already owns the singleton browser. A second
    // check after the prior tail settles closes the race where a takeover was queued ahead of this drive.
    this.assertTakeoverLeaseAvailable(sessionId);
    const admitted = this.driveContext.getStore();
    if (admitted?.active === true) {
      if (admitted.sessionId !== sessionId) {
        throw new AgentBrowserError(
          "invalid_input",
          `Browser drive for session ${admitted.sessionId} cannot bind nested session ${sessionId}.`,
          { sessionId, activeSessionId: admitted.sessionId }
        );
      }
      this.bindSession(sessionId);
      return operation();
    }

    const prior = this.sessionDriveTail;
    let release!: () => void;
    this.sessionDriveTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prior;
    const context: DriveContext = { sessionId, active: true };
    try {
      this.assertTakeoverLeaseAvailable(sessionId);
      return await this.driveContext.run(context, async () => {
        this.bindSession(sessionId);
        return operation();
      });
    } finally {
      context.active = false;
      release();
    }
  }

  /**
   * Register the human-readable label (the conversation title) for a task's browser session BEFORE the run
   * drives the browser, so the panel — which filters sessions by `task` = the conversation label — links the
   * live session to the open conversation. Idempotent: updates a not-yet-labeled live session too.
   */
  registerSessionLabel(sessionId: string, label: string, conversationId?: string): void {
    this.assertProviderAccepting(sessionId);
    const trimmed = nonEmpty(label);
    const ownerConversationId = nonEmpty(conversationId);
    const existingOwner = this.ownerConversationIds.get(sessionId);
    if (ownerConversationId !== undefined && existingOwner !== undefined && existingOwner !== ownerConversationId) {
      throw new AgentBrowserError(
        "invalid_input",
        `Browser session ${sessionId} is already bound to another conversation.`,
        { sessionId }
      );
    }
    if (ownerConversationId !== undefined) this.ownerConversationIds.set(sessionId, ownerConversationId);
    if (trimmed === undefined) {
      return;
    }
    this.labels.set(sessionId, trimmed);
    const existing = this.sessions.get(sessionId);
    if (existing !== undefined && existing.task === undefined) {
      existing.task = trimmed;
    }
  }

  private createSession(sessionId: string, agentRef: AgentProcessRef, task: string | undefined, metadata: JsonObject | undefined): BrowserSession {
    // Bind the active session onto the page source (Phase 5) so a container-tier page routes per session; covers
    // the `openSession` entry point too (ensureOpen already bound on its own path — the call is idempotent).
    this.bindSession(sessionId);
    // The session `task` is the panel's link key = the conversation label registered by the service, unless a
    // caller passed one explicitly.
    const label = task ?? this.labels.get(sessionId);
    const state: SessionRec = {
      id: sessionId,
      agentRef,
      provider: this.providerLabel,
      ...(label !== undefined ? { task: label } : {}),
      openedAt: this.iso(),
      status: "open",
      sequence: 0,
      counts: emptyCounts(),
      events: [],
      flaggedOrigins: new Set<string>(),
      takeoverReceipts: [],
      activeOperations: 0,
      idleWaiters: new Set<() => void>()
    };
    this.sessions.set(sessionId, state);
    this.emit(state, "session.opened", jsonData({ agentProcessId: agentRef.id, agentId: agentRef.agentId, agentName: agentRef.agentName, task, metadata }));
    return this.snapshot(state);
  }

  async closeSession(sessionId: string, options: CloseBrowserSessionOptions = {}): Promise<GroundTruthReceipt> {
    this.assertProviderAccepting(sessionId);
    const state = this.requireSession(sessionId);
    if (state.status === "closed") {
      return Promise.reject(new AgentBrowserError("session_already_closed", `Browser session ${sessionId} is already closed.`, { sessionId }));
    }
    if (state.takeover !== undefined) {
      throw new AgentBrowserError(
        "takeover_active",
        `Browser session ${sessionId} cannot close while credential takeover is active.`,
        { sessionId }
      );
    }
    const closing =
      state.closing ??
      (state.closing = {
        ...(nonEmpty(options.reason) !== undefined ? { reason: nonEmpty(options.reason)! } : {}),
        ...(options.metadata !== undefined ? { metadata: sanitizeJsonObject(options.metadata) } : {}),
        driveBarrier: this.sessionDriveTail
      });
    if (closing.promise !== undefined) {
      return closing.promise;
    }
    const releaseOperation = this.acquireProviderOperation(sessionId);
    const attempt = this.finishClose(state, closing);
    const tracked = attempt.finally(() => {
      if (closing.promise === tracked) delete closing.promise;
      releaseOperation();
    });
    closing.promise = tracked;
    return tracked;
  }

  private async finishClose(state: SessionRec, closing: SessionClosingState): Promise<GroundTruthReceipt> {
    await closing.driveBarrier;
    await this.waitForSessionIdle(state);
    if (closing.persistenceSnapshot === undefined) {
      const snapshot = await this.capturePersistenceSnapshot(state, false);
      if (snapshot !== undefined) closing.persistenceSnapshot = snapshot;
    }
    await this.forcePersistenceBarrier(closing.persistenceSnapshot);

    const summary = this.summarize(state);
    const generatedAt = this.iso();
    const receipt = buildBrowserCloseReceipt({
      sessionId: state.id,
      agentRef: state.agentRef,
      summary,
      generatedAt,
      ...(closing.reason !== undefined ? { reason: closing.reason } : {}),
      ...(closing.metadata !== undefined ? { metadata: closing.metadata } : {}),
      idFactory: this.idFactory
    });
    state.status = "closed";
    state.closedAt = generatedAt;
    delete state.closing;
    this.emit(state, "session.closed", jsonData({ receiptId: receipt.id, status: receipt.status, ...countsData(summary), reason: closing.reason }));
    return receipt;
  }

  async getSession(sessionId: string): Promise<BrowserSession> {
    return this.snapshot(this.requireSession(sessionId));
  }

  async events(sessionId?: string): Promise<readonly BrowserEvent[]> {
    if (sessionId === undefined) {
      const all: BrowserEvent[] = [];
      for (const s of this.sessions.values()) all.push(...s.events);
      return all;
    }
    return [...this.requireSession(sessionId).events];
  }

  subscribeEvents(subscriber: BrowserSessionEventSubscriber): () => void {
    this.assertProviderAccepting(this.driveContext.getStore()?.sessionId);
    this.eventSubscribers.add(subscriber);
    return () => this.eventSubscribers.delete(subscriber);
  }

  /**
   * Runs one read of the shared page as the host's own (state persistence, evidence capture, page text, tab list): its denial window is the
   * host's, so it raises what it sees itself and does not consume a refusal the agent has not been told. A read inside a tool call the model made stays the agent's.
   */
  private hostRead<T>(read: () => Promise<T>): Promise<T> {
    // The provider's own scope key, when the page source is one (a stand-in has none and its reads stay unmarked).
    const scope = (this.page as { contentScreenScope?: () => object }).contentScreenScope?.();
    return scope === undefined ? read() : hostCalls.run(scope, read);
  }

  // ── recording (the workspace fusion path) ────────────────────────────────

  /** Record a driven navigation; pending dialogs defer screenshot and storage capture until resolution. */
  async recordNavigate(sessionId: string, url: string, options: { title?: string; reason?: string; dialog?: BrowserNativeDialog } = {}): Promise<BrowserNavigation> {
    const { state, release } = this.acquireSessionOperation(sessionId);
    try {
      this.assertNotSuspended(state, "navigate");
      const requestedUrl = sanitizePublishedUrl(url) ?? "";
      const resolved = sanitizePublishedUrl(nonEmpty(this.page.currentUrl()) ?? url) ?? requestedUrl;
      state.currentUrl = resolved;
      state.counts.navigations += 1;
      let dialog = this.page.currentNativeDialog?.() ?? options.dialog;
      const event = this.emit(
        state,
        "navigate",
        jsonData({ url: resolved, requestedUrl, title: nonEmpty(options.title), reason: nonEmpty(options.reason), dialog }),
        { url: resolved }
      );
      const capture = dialog === undefined ? await this.capture(state, { label: "navigate" }) : undefined;
      // capturePng can itself yield to a newly opened modal. Storage collection also executes on the page.
      dialog ??= this.page.currentNativeDialog?.();
      if (dialog === undefined) await this.maybePersist(state);
      return clean({ sessionId, url: resolved, outcome: "ok", currentUrl: resolved, approval: NO_APPROVAL, event, capture, dialog }) as BrowserNavigation;
    } finally {
      release();
    }
  }

  /**
   * Record a governance gate ruling for a driven operation: counts it, emits `approval.required` and, when
   * granted, `approval.granted`. Returns the `approval.required` event. Used by the driving provider, which
   * classifies the operation BEFORE touching the live page.
   */
  async recordApprovalGate(
    sessionId: string,
    gate: { operation: "navigate" | "act"; reasons: readonly string[]; url?: string; action?: string; approved: boolean; approver?: string; reason?: string }
  ): Promise<BrowserEvent> {
    const { state, release } = this.acquireSessionOperation(sessionId);
    try {
      this.assertNotSuspended(state, gate.operation);
      state.counts.approvalsRequired += 1;
      const url = sanitizePublishedUrl(gate.url);
      const extra = url !== undefined ? { url } : undefined;
      const required = this.emit(state, "approval.required", jsonData({ operation: gate.operation, reasons: [...gate.reasons], url, action: gate.action }), extra);
      if (gate.approved) {
        state.counts.approvalsGranted += 1;
        this.emit(state, "approval.granted", jsonData({ operation: gate.operation, approver: nonEmpty(gate.approver), reason: nonEmpty(gate.reason), url, action: gate.action }), extra);
      } else {
        state.counts.approvalsBlocked += 1;
      }
      return required;
    } finally {
      release();
    }
  }

  /** Record a driven action; pending dialogs defer screenshot and storage capture until resolution. */
  async recordAction(sessionId: string, input: BrowserActInput, options: { dialog?: BrowserNativeDialog } = {}): Promise<BrowserActionResult> {
    const { state, release } = this.acquireSessionOperation(sessionId);
    try {
      this.assertNotSuspended(state, "act");
      const action = this.requireActionKind(input.action);
      const liveUrl = sanitizePublishedUrl(this.page.currentUrl());
      if (liveUrl !== undefined) state.currentUrl = liveUrl;
      state.counts.actions += 1;
      let dialog = this.page.currentNativeDialog?.() ?? options.dialog;
      const event = this.emit(
        state,
        "action",
        jsonData({
          action,
          selector: nonEmpty(input.selector),
          // Never log raw typed text (may be sensitive); log its length only.
          textLength: action === "type" && typeof input.text === "string" ? input.text.length : undefined,
          direction: action === "scroll" ? nonEmpty(input.direction) : undefined,
          reason: nonEmpty(input.reason),
          dialog
        }),
        state.currentUrl !== undefined ? { url: state.currentUrl } : undefined
      );
      const capture = dialog === undefined ? await this.capture(state, { label: action }) : undefined;
      dialog ??= this.page.currentNativeDialog?.();
      if (dialog === undefined) await this.maybePersist(state);
      return clean({ sessionId, action, outcome: "ok", url: state.currentUrl, approval: NO_APPROVAL, event, capture, dialog }) as BrowserActionResult;
    } finally {
      release();
    }
  }

  async screenshot(sessionId: string, options: BrowserScreenshotOptions = {}): Promise<BrowserScreenshot> {
    const { state, release } = this.acquireSessionOperation(sessionId);
    try {
      const label = nonEmpty(options.label);
      const ref = await this.capture(state, {
        ...(label !== undefined ? { label } : {}),
        ...(options.metadata !== undefined ? { metadata: sanitizeJsonObject(options.metadata) } : {})
      });
      if (ref === undefined) {
        throw new AgentBrowserError("invalid_input", `No live page to screenshot on session ${sessionId}.`, { sessionId });
      }
      const last = state.events[state.events.length - 1]!;
      return clean({ sessionId, url: state.currentUrl, artifactRef: ref, event: last }) as BrowserScreenshot;
    } finally {
      release();
    }
  }

  /**
   * Persist a provider-native terminal capture for an already-live exact session. This intentionally never
   * binds, opens, or captures a replacement page: callers must target the page currently bound to `sessionId`.
   */
  async captureNativeEvidence(sessionId: string): Promise<BrowserNativeEvidenceCapture> {
    const { state, release } = this.acquireSessionOperation(sessionId);
    try {
      this.assertNotSuspended(state, "captureNativeEvidence");
      const retained = state.retainedNativeEvidence;
      if (
        retained !== undefined &&
        retained.sequence === state.sequence &&
        state.currentUrl === retained.currentUrl
      ) {
        return retained.capture;
      }
      if (this.boundSessionId !== sessionId || !this.page.hasPage()) {
        throw new AgentBrowserError(
          "invalid_input",
          `Native browser evidence requires the already-live page bound to session ${sessionId}.`,
          { sessionId, ...(this.boundSessionId !== undefined ? { boundSessionId: this.boundSessionId } : {}), hasPage: this.page.hasPage() }
        );
      }
      const capture = this.page.captureNativeEvidence;
      if (typeof capture !== "function") {
        throw new AgentBrowserError(
          "invalid_input",
          "The configured browser page source does not support provider-native evidence capture.",
          { sessionId }
        );
      }

      const native = await this.hostRead(() => capture.call(this.page));
      if (native.finalUrl !== this.page.currentUrl() || native.finalOrigin !== nativeEvidenceOrigin(native.finalUrl)) {
        throw new AgentBrowserError("invalid_input", "Provider-native evidence returned a final URL/origin that does not match the live page.");
      }
      if (this.boundSessionId !== sessionId || !this.page.hasPage()) {
        throw new AgentBrowserError(
          "invalid_input",
          `Native browser evidence was invalidated while session ${sessionId} changed.`,
          { sessionId, ...(this.boundSessionId !== undefined ? { boundSessionId: this.boundSessionId } : {}), hasPage: this.page.hasPage() }
        );
      }
      const persisted = nativeEvidencePayload(native);
      const [screenshotArtifact, accessibilitySnapshotArtifact, consoleArtifact, networkArtifact] = await Promise.all([
        this.artifactSink.put(persisted.screenshot, { kind: "image", mediaType: "image/png", label: "terminal-native-screenshot" }),
        this.artifactSink.put(persisted.snapshot, { kind: "snapshot", mediaType: "text/plain; charset=utf-8", label: "terminal-native-accessibility" }),
        this.artifactSink.put(persisted.console, { kind: "json", mediaType: "application/json", label: "terminal-native-console" }),
        this.artifactSink.put(persisted.network, { kind: "json", mediaType: "application/json", label: "terminal-native-network" })
      ]);
      if (this.boundSessionId !== sessionId || !this.page.hasPage() || this.page.currentUrl() !== native.finalUrl) {
        throw new AgentBrowserError(
          "invalid_input",
          `Native browser evidence was invalidated while persisting session ${sessionId}.`,
          { sessionId, ...(this.boundSessionId !== undefined ? { boundSessionId: this.boundSessionId } : {}), hasPage: this.page.hasPage() }
        );
      }
      const captured: BrowserNativeEvidenceCapture = {
        finalUrl: native.finalUrl,
        finalOrigin: native.finalOrigin,
        screenshotArtifact: sanitizeArtifactRef(screenshotArtifact),
        accessibilitySnapshotArtifact: sanitizeArtifactRef(accessibilitySnapshotArtifact),
        consoleArtifact: sanitizeArtifactRef(consoleArtifact),
        networkArtifact: sanitizeArtifactRef(networkArtifact),
        accessibilitySnapshot: {
          bytes: native.accessibilitySnapshotBytes,
          totalBytes: native.accessibilitySnapshotTotalBytes,
          truncated: native.accessibilitySnapshotTruncated
        },
        console: nativeEvidenceDiagnosticSummary(native.console),
        network: nativeEvidenceDiagnosticSummary(native.network)
      };
      state.currentUrl = native.finalUrl;
      state.retainedNativeEvidence = {
        sequence: state.sequence,
        currentUrl: native.finalUrl,
        capture: captured
      };
      return captured;
    } finally {
      release();
    }
  }

  async readDom(sessionId: string, options: BrowserReadDomOptions = {}): Promise<BrowserDomRead> {
    const { state, release } = this.acquireSessionOperation(sessionId);
    try {
      this.assertNotSuspended(state, "readDom");
      const text = await this.hostRead(() => this.page.pageText(this.maxTextChars));
      const metadata = sanitizeJsonObject(
        jsonData({ sessionId, agentProcessId: state.agentRef.id, url: state.currentUrl, selector: nonEmpty(options.selector), ...(options.metadata ?? {}) })
      );
      const ref = sanitizeArtifactRef(
        await this.artifactSink.put(text, {
          kind: "snapshot",
          mediaType: "text/html",
          ...(nonEmpty(options.label) !== undefined ? { label: nonEmpty(options.label)! } : {}),
          metadata
        })
      );
      state.counts.domReads += 1;
      const event = this.emit(
        state,
        "dom.read",
        jsonData({ artifactId: ref.id, sha256: ref.sha256, sizeBytes: ref.sizeBytes, url: state.currentUrl, textLength: text.length }),
        { ...(state.currentUrl !== undefined ? { url: state.currentUrl } : {}), artifactRef: ref }
      );
      const flagged = this.screenContent(state, text);
      return clean({ sessionId, url: state.currentUrl, artifactRef: ref, text, ...(flagged.length > 0 ? { flagged } : {}), event }) as BrowserDomRead;
    } finally {
      release();
    }
  }

  // Contract navigate/act delegate to the record path (the shared browser is the single driver).
  async navigate(sessionId: string, input: BrowserNavigateInput): Promise<BrowserNavigation> {
    return this.recordNavigate(sessionId, input.url, { ...(input.reason !== undefined ? { reason: input.reason } : {}) });
  }

  async act(sessionId: string, input: BrowserActInput): Promise<BrowserActionResult> {
    return this.recordAction(sessionId, input);
  }

  // ── take-over (12C.4 semantics, credential-safe) ─────────────────────────

  async startTakeover(sessionId: string, input: BrowserTakeoverStartInput): Promise<BrowserTakeoverState> {
    const { state, release } = this.acquireSessionOperation(sessionId);
    try {
      return await this.runSessionDrive(sessionId, async () => {
        if (state.closing !== undefined) throw this.sessionClosingError(state);
        const actor = nonEmpty(input?.actor);
        if (actor === undefined) {
          throw new AgentBrowserError("invalid_input", "startTakeover requires an actor.");
        }
        if (state.takeover !== undefined) {
          throw new AgentBrowserError("takeover_active", `Session ${sessionId} already has an active takeover.`, { sessionId });
        }
        const reason = nonEmpty(input.reason);
        const requestedConversationId = nonEmpty(input.conversationId);
        const registeredConversationId = this.ownerConversationIds.get(sessionId);
        if (
          requestedConversationId !== undefined &&
          registeredConversationId !== undefined &&
          requestedConversationId !== registeredConversationId
        ) {
          throw new AgentBrowserError(
            "invalid_input",
            `Browser takeover for session ${sessionId} does not match its registered conversation owner.`,
            { sessionId }
          );
        }
        const ownerConversationId = requestedConversationId ?? registeredConversationId;
        const lease = this.acquireTakeoverLease(sessionId);
        const heartbeatAt = this.iso();
        const expiresAtMs = this.clock() + this.takeoverLeaseTtlMs;
        const expiresAt = new Date(expiresAtMs).toISOString();
        const startedAt = this.iso();
        const safeUrl = safeTakeoverUrl(state.currentUrl);
        if (safeUrl !== undefined) state.currentUrl = safeUrl;
        const startSequence = state.sequence + 1;
        const takeover: TakeoverState = {
          leaseId: lease.leaseId,
          generation: lease.generation,
          actor,
          ...(reason !== undefined ? { reason } : {}),
          ...(ownerConversationId !== undefined ? { ownerConversationId } : {}),
          startedAt,
          startSequence,
          expiresAtMs,
          expiresAt,
          heartbeatAt,
          heartbeatIntervalMs: this.takeoverLeaseHeartbeatMs,
          suspendedObservations: 0,
          humanLog: new HumanActionLog(this.clock),
          streaming: false,
          phase: "active",
          reporterActive: false,
          controlLocked: false,
          frameSubscribers: new Set<TakeoverFrameSubscriber>(),
          pendingDownloads: [],
          tabsDirty: true
        };
        let containerProvisioned = false;
        state.takeover = takeover;
        this.scheduleTakeoverReclaim(takeover);
        try {
          // Engage authority before publishing `takeover.started`; a subscriber observing that event must already
          // see observation suspended, the exclusive lease, and the page-level drive lock held.
          if (typeof this.page.lockAgentInput === "function") {
            this.page.lockAgentInput();
            takeover.controlLocked = true;
          }
          if (typeof this.page.onDisconnect === "function") {
            takeover.disconnectUnsub = this.page.onDisconnect(() => this.forceEndTakeoverOnDisconnect(sessionId, takeover));
          }
          if (this.takeoverContainer !== undefined) {
            containerProvisioned = true;
            this.takeoverContainer.provision(sessionId);
          }
          const event = this.emit(
            state,
            "takeover.started",
            jsonData({
              actor,
              reason,
              leaseId: takeover.leaseId,
              generation: takeover.generation,
              expiresAt: takeover.expiresAt,
              heartbeatIntervalMs: takeover.heartbeatIntervalMs,
              conversationId: takeover.ownerConversationId
            }),
            safeUrl !== undefined ? { url: safeUrl } : undefined
          );

          if (state.takeover === takeover && takeover.phase === "active" && this.page.canVnc?.(sessionId) === true && typeof this.page.startReporter === "function") {
            const reporterStart = this.startVncTakeoverReporter(state, takeover);
            takeover.reporterStart = reporterStart;
            void reporterStart.finally(() => {
              if (takeover.reporterStart === reporterStart) delete takeover.reporterStart;
            });
          }
          return clean({
            sessionId,
            active: true,
            actor,
            reason,
            leaseId: takeover.leaseId,
            generation: takeover.generation,
            expiresAt: takeover.expiresAt,
            heartbeatIntervalMs: takeover.heartbeatIntervalMs,
            conversationId: takeover.ownerConversationId,
            startedAt,
            startSequence: event.sequence
          }) as BrowserTakeoverState;
        } catch (error) {
          if (state.takeover === takeover) {
            try {
              takeover.disconnectUnsub?.();
            } catch {
              // Preserve the start failure while continuing the authority rollback.
            }
            delete takeover.disconnectUnsub;
            if (takeover.controlLocked) {
              try {
                this.page.unlockAgentInput?.();
              } catch {
                // The logical fence and provider-wide lease must still be cleared.
              }
              takeover.controlLocked = false;
            }
            if (containerProvisioned) {
              try {
                this.takeoverContainer?.release(sessionId);
              } catch {
                // Preserve the start failure while continuing the authority rollback.
              }
            }
            delete state.takeover;
            try {
              this.releaseTakeoverLease(sessionId, takeover);
            } catch {
              this.releaseTakeoverLease(sessionId);
            }
          }
          throw error;
        }
      });
    } finally {
      release();
    }
  }

  /**
   * Start the credential-safe REPORTER for a VNC take-over window (Phase 4): a reporter-only CDP session (no
   * screencast) so navigations / clicks / submits (field NAMES only) + the single `credential_masked` marker
   * flow into `humanActions`, identical to the CDP tier — only the pixel transport (noVNC WS) differs. Reuses
   * {@link buildScreencastOptions} verbatim (its `onFrame` simply never fires without a screencast). Best-effort:
   * a start failure leaves the window open with no in-page log rather than failing the take-over.
   */
  private async startVncTakeoverReporter(state: SessionRec, takeover: TakeoverState): Promise<void> {
    if (state.takeover !== takeover || takeover.phase !== "active" || takeover.reporterActive || typeof this.page.startReporter !== "function") {
      return;
    }
    takeover.reporterActive = true;
    try {
      // The reporter emits no frames (no screencast), so it needs no tab-strip sync — only the credential-safe
      // human-action signals (nav/click/submit/focus) that flow through the shared `buildScreencastOptions`.
      await this.page.startReporter(this.buildScreencastOptions(state, takeover));
    } catch {
      takeover.reporterActive = false;
    }
  }

  async endTakeover(sessionId: string, input: BrowserTakeoverEndInput = {}): Promise<BrowserTakeoverReceipt> {
    const { state, release } = this.acquireSessionOperation(sessionId);
    try {
      // A foreign logical session must fail immediately; it may neither queue behind the human nor reach unlock.
      this.assertTakeoverLeaseAvailable(sessionId);
      const takeover = state.takeover;
      if (takeover === undefined) {
        throw new AgentBrowserError("takeover_not_active", `Session ${sessionId} has no active takeover.`, { sessionId });
      }
      this.assertTakeoverLeaseOwner(sessionId, takeover);
      this.assertTakeoverIdentity(state, takeover, input, true);
      if (takeover.endPromise !== undefined) {
        return await takeover.endPromise;
      }
      const attempt = this.runSessionDrive(sessionId, async () => {
        if (state.takeover !== takeover) {
          throw new AgentBrowserError("takeover_not_active", `Session ${sessionId} has no active takeover.`, { sessionId });
        }
        this.assertTakeoverLeaseOwner(sessionId, takeover);
        this.assertTakeoverIdentity(state, takeover, input, true);
        takeover.phase = "ending";
        const endReason = nonEmpty(input?.reason);
        if (takeover.endReason === undefined && endReason !== undefined) takeover.endReason = endReason;
        return this.finishTakeover(state, takeover);
      });
      const tracked = attempt.finally(() => {
        if (takeover.endPromise === tracked) delete takeover.endPromise;
      });
      takeover.endPromise = tracked;
      return await tracked;
    } finally {
      release();
    }
  }

  private async finishTakeover(state: SessionRec, takeover: TakeoverState): Promise<BrowserTakeoverReceipt> {
    this.assertTakeoverLeaseOwner(state.id, takeover);
    let handbackError: string | undefined;
    let authorityReleaseError: string | undefined;
    try {
      if (takeover.disconnectUnsub !== undefined) {
        try {
          takeover.disconnectUnsub();
        } catch (error) {
          handbackError = combineHandbackError(handbackError, "disconnect_unsubscribe_failed", error);
        }
        delete takeover.disconnectUnsub;
      }
      try {
        await this.teardownTakeoverStream(state, takeover);
      } catch (error) {
        handbackError = combineHandbackError(handbackError, "stream_teardown_failed", error);
      }
      try {
        await this.teardownTakeoverReporter(takeover);
      } catch (error) {
        handbackError = combineHandbackError(handbackError, "reporter_teardown_failed", error);
      }

      if (takeover.completion === undefined) {
        let resumeUrl: string | undefined;
        try {
          resumeUrl = safeTakeoverUrl(this.page.currentUrl()) ?? safeTakeoverUrl(state.currentUrl);
        } catch (error) {
          handbackError = combineHandbackError(handbackError, "resume_url_capture_failed", error);
        }
        takeover.completion = {
          endedAt: this.iso(),
          ...(resumeUrl !== undefined ? { resumeUrl } : {}),
          humanActions: immutableHumanActions(takeover.humanLog.entries)
        };
      }
      try {
        if (takeover.persistenceSnapshot === undefined) {
          const snapshot = await this.capturePersistenceSnapshot(state, true);
          if (snapshot !== undefined) {
            takeover.persistenceSnapshot = snapshot;
            takeover.storageStateCaptured = true;
          } else {
            takeover.storageStateCaptured = false;
          }
        } else {
          takeover.storageStateCaptured = true;
        }
        await this.forcePersistenceBarrier(takeover.persistenceSnapshot);
        takeover.storageStatePersisted = this.persistence !== undefined && takeover.persistenceSnapshot !== undefined;
      } catch (error) {
        takeover.storageStatePersisted = false;
        handbackError = combineHandbackError(handbackError, "storage_state_handback_failed", error);
      }
    } finally {
      authorityReleaseError = this.releaseTakeoverAuthority(state, takeover);
    }

    if (authorityReleaseError !== undefined) handbackError = combineHandbackError(handbackError, authorityReleaseError);

    const { endedAt, resumeUrl, humanActions } = takeover.completion;
    const endSequence = state.sequence + 1;
    const partial = handbackError !== undefined;
    const receipt = clean({
      sessionId: state.id,
      actor: takeover.actor,
      reason: takeover.reason,
      leaseId: takeover.leaseId,
      generation: takeover.generation,
      conversationId: takeover.ownerConversationId,
      startedAt: takeover.startedAt,
      endedAt,
      startSequence: takeover.startSequence,
      endSequence,
      suspendedObservations: takeover.suspendedObservations,
      humanActions,
      storageStateCaptured: takeover.storageStateCaptured === true,
      storageStatePersisted: takeover.storageStatePersisted === true,
      ...(partial ? { partial: true, handbackError } : {})
    }) as BrowserTakeoverReceipt;

    if (resumeUrl !== undefined) state.currentUrl = resumeUrl;
    delete state.takeover;
    state.takeoverReceipts.push(receipt);
    state.pendingResumeReceipt = receipt;
    if (resumeUrl !== undefined) state.pendingResumeUrl = resumeUrl;
    else delete state.pendingResumeUrl;

    try {
      this.emit(
        state,
        "takeover.ended",
        jsonData({
          actor: takeover.actor,
          reason: takeover.reason,
          endReason: takeover.endReason,
          leaseId: takeover.leaseId,
          generation: takeover.generation,
          conversationId: takeover.ownerConversationId,
          suspendedObservations: takeover.suspendedObservations,
          humanActions: humanActions.map(humanActionData),
          resumeUrl,
          storageStateCaptured: receipt.storageStateCaptured,
          storageStatePersisted: receipt.storageStatePersisted,
          partial: receipt.partial,
          handbackError: receipt.handbackError
        }),
        resumeUrl !== undefined ? { url: resumeUrl } : undefined
      );
    } finally {
      this.releaseTakeoverLease(state.id, takeover);
    }
    return receipt;
  }

  /**
   * DEAD-BROWSER honesty (defect #4): the page source reported that the backing browser DISCONNECTED
   * (died/crashed/slept, CDP dropped) while THIS window was open. End the take-over so `state.takeover` is
   * cleared and the surface stops reporting green over a dead browser — instead of leaving the window open
   * forever. Null the unsub first so `endTakeover`'s own cleanup doesn't double-fire, and guard on identity so
   * a late callback for an already-replaced/ended window is a no-op. Best-effort; never throws.
   */
  private forceEndTakeoverOnDisconnect(sessionId: string, takeover: TakeoverState): void {
    const state = this.sessions.get(sessionId);
    if (state?.takeover !== takeover) {
      return; // the window was already ended or replaced — nothing to force-end.
    }
    delete takeover.disconnectUnsub; // the browser is already gone; don't unsubscribe a dead feed.
    void this.endTakeover(sessionId, {
      actor: takeover.actor,
      ...(takeover.ownerConversationId !== undefined ? { conversationId: takeover.ownerConversationId } : {}),
      leaseId: takeover.leaseId,
      generation: takeover.generation,
      reason: "backing browser disconnected"
    }).catch(() => undefined);
  }

  /**
   * ONE-SHOT resume context for the turn that resumes right after a take-over (V2 §4): the just-ended window's
   * credential-safe human-action trail + the post-takeover live URL. Returns + CLEARS, so only the immediately
   * following turn sees it (a later unrelated read gets undefined). Derived ONLY from the safe `humanActions`
   * log — never keystrokes. A host's own sign-in request tool can consume this to inject the note into the model
   * turn; no such tool ships in this repository.
   */
  consumeTakeoverResume(sessionId: string): { url?: string; humanActions: readonly HumanActionEntry[] } | undefined {
    this.assertProviderAccepting(sessionId);
    const state = this.sessions.get(sessionId);
    if (state?.closing !== undefined) throw this.sessionClosingError(state);
    if (state?.pendingResumeReceipt === undefined) {
      return undefined;
    }
    const receipt = state.pendingResumeReceipt;
    const url = state.pendingResumeUrl;
    delete state.pendingResumeReceipt;
    delete state.pendingResumeUrl;
    return { ...(url !== undefined ? { url } : {}), humanActions: receipt.humanActions };
  }

  // ── INTERACTIVE take-over stream (V2): frames OUT, input IN, credential-safe human-action log ────────────

  /**
   * True iff an INTERACTIVE take-over stream can run for this session RIGHT NOW: a take-over window is open AND
   * the page source can host a CDP screencast (a live Chromium page). The server routes read this to fail closed.
   */
  canStreamTakeover(sessionId: string): boolean {
    this.reclaimExpiredTakeoverLease();
    const state = this.sessions.get(sessionId);
    return this.providerState === "open" && state?.takeover?.phase === "active" && this.page.canScreencast?.() === true && typeof this.page.startScreencast === "function";
  }

  /**
   * True iff an INTERACTIVE take-over can run over the PREMIUM VNC tier RIGHT NOW: a take-over window is open
   * AND the page source advertises a VNC endpoint (a headful browser container is attached). The server's VNC
   * mint/upgrade read this to fail closed — the "Open full browser" button is never offered for an in-process
   * page. Same window as {@link canStreamTakeover}; VNC is only a different pixel transport for it.
   */
  canVncTakeover(sessionId: string): boolean {
    this.reclaimExpiredTakeoverLease();
    const state = this.sessions.get(sessionId);
    // Route the capability through the page source PER SESSION (Phase 5): the premium tier is offered only when
    // THIS session's container is provisioned + VNC-capable, so the mint/upgrade point at the right container.
    return this.providerState === "open" && state?.takeover?.phase === "active" && this.page.canVnc?.(sessionId) === true;
  }

  takeoverIdentity(sessionId: string): BrowserTakeoverState | undefined {
    this.reclaimExpiredTakeoverLease();
    const takeover = this.sessions.get(sessionId)?.takeover;
    if (takeover === undefined || takeover.phase !== "active") return undefined;
    return this.takeoverStateSnapshot(sessionId, takeover);
  }

  heartbeatTakeover(
    sessionId: string,
    input: { readonly actor?: string; readonly conversationId?: string; readonly leaseId: string; readonly generation: number }
  ): BrowserTakeoverState {
    const { state, release } = this.acquireSessionOperation(sessionId);
    try {
      const takeover = state.takeover;
      if (takeover === undefined || takeover.phase !== "active") {
        throw new AgentBrowserError("takeover_not_active", `Session ${sessionId} has no active takeover.`, { sessionId });
      }
      this.assertTakeoverLeaseOwner(sessionId, takeover);
      this.assertTakeoverIdentity(state, takeover, input);
      takeover.heartbeatAt = this.iso();
      takeover.expiresAtMs = this.clock() + this.takeoverLeaseTtlMs;
      takeover.expiresAt = new Date(takeover.expiresAtMs).toISOString();
      this.scheduleTakeoverReclaim(takeover);
      return this.takeoverStateSnapshot(sessionId, takeover);
    } finally {
      release();
    }
  }

  private takeoverStateSnapshot(sessionId: string, takeover: TakeoverState): BrowserTakeoverState {
    return clean({
      sessionId,
      active: takeover.phase === "active",
      actor: takeover.actor,
      reason: takeover.reason,
      leaseId: takeover.leaseId,
      generation: takeover.generation,
      expiresAt: takeover.expiresAt,
      heartbeatIntervalMs: takeover.heartbeatIntervalMs,
      conversationId: takeover.ownerConversationId,
      startedAt: takeover.startedAt,
      startSequence: takeover.startSequence
    }) as BrowserTakeoverState;
  }

  /** The loopback VNC endpoint of the attached container (host + noVNC + CDP ports), or undefined for in-process. */
  vncEndpoint(): { readonly host: string; readonly cdpPort: number; readonly novncPort: number } | undefined {
    return this.page.vncEndpoint?.();
  }

  /**
   * Subscribe an SSE frame sink to the session's take-over stream (V2-P1). FAIL-CLOSED: throws unless a
   * take-over window is open for this exact session. The CDP screencast + credential-safe reporter start lazily
   * on the first subscriber; frames flow to every subscriber (masked to a no-JPEG placeholder while a credential
   * field is focused). Returns an unsubscribe fn that stops the screencast once the last subscriber leaves.
   */
  async subscribeTakeoverFrames(sessionId: string, sink: TakeoverFrameSubscriber): Promise<() => void> {
    const { state, release } = this.acquireSessionOperation(sessionId);
    try {
      const takeover = state.takeover;
      if (takeover === undefined || takeover.phase !== "active") {
        throw new AgentBrowserError("takeover_not_active", `Session ${sessionId} has no active takeover to stream.`, { sessionId });
      }
      if (this.page.canScreencast?.() !== true || typeof this.page.startScreencast !== "function") {
        throw new AgentBrowserError("invalid_input", `Session ${sessionId} cannot host a CDP screencast (no live Chromium page).`, { sessionId });
      }
      takeover.frameSubscribers.add(sink);
      if (!takeover.streaming) {
        takeover.streaming = true;
        const streamStart = this.page.startScreencast(this.buildScreencastOptions(state, takeover));
        takeover.streamStart = streamStart;
        try {
          await streamStart;
        } catch (error) {
          takeover.streaming = false;
          takeover.frameSubscribers.delete(sink);
          throw error;
        } finally {
          if (takeover.streamStart === streamStart) delete takeover.streamStart;
        }
        if (state.takeover !== takeover || takeover.phase !== "active") {
          await this.teardownTakeoverStream(state, takeover);
          throw new AgentBrowserError("takeover_not_active", `Session ${sessionId} is handing control back.`, { sessionId });
        }
        this.attachTabSync(state, takeover);
      } else if (takeover.streamStart !== undefined) {
        await takeover.streamStart;
      }
      return () => {
        takeover.frameSubscribers.delete(sink);
        if (takeover.frameSubscribers.size === 0) {
          void this.teardownTakeoverStream(state, takeover).catch(() => undefined);
        }
      };
    } finally {
      release();
    }
  }

  /**
   * Dispatch one panel input event to the live page (V2-P2). FAIL-CLOSED: throws unless a take-over window is
   * open for this exact session — a route that dispatches mouse/key into a live authenticated browser must never
   * fire with no take-over active. The event transits the page source, but this provider does not add key/text
   * payloads to its event log; its human-action trail is derived from bounded page-reporter signals instead.
   */
  async dispatchTakeoverInput(sessionId: string, evt: TakeoverInputEvent): Promise<void> {
    const { state, release } = this.acquireSessionOperation(sessionId);
    try {
      if (state.takeover?.phase !== "active") {
        throw new AgentBrowserError("takeover_not_active", `Refusing input dispatch: session ${sessionId} has no active takeover.`, { sessionId });
      }
      if (typeof this.page.dispatchInput !== "function") {
        throw new AgentBrowserError("invalid_input", `Session ${sessionId} cannot receive CDP input (no live Chromium page).`, { sessionId });
      }
      await this.page.dispatchInput(evt);
    } finally {
      release();
    }
  }

  /**
   * Build the screencast options: the crispness/cadence tuning, a frame wrapper that masks credential frames,
   * a heartbeat gate that never captures a focused credential field, and the credential-safe reporter.
   */
  private buildScreencastOptions(state: SessionRec, takeover: TakeoverState): CdpTakeoverStartOptions {
    return {
      quality: this.takeoverStreamQuality,
      maxWidth: this.takeoverStreamMaxWidth,
      maxHeight: this.takeoverStreamMaxHeight,
      heartbeatIntervalMs: this.takeoverHeartbeatMs,
      // The heartbeat re-captures the live view on a timer; refuse it while a credential field is focused so no
      // screenshot of the secret is ever taken (the change-driven frames are masked above regardless).
      shouldEmitHeartbeat: () => takeover.phase === "active" && !takeover.humanLog.masked,
      onFrame: (frame: TakeoverScreencastFrame) => {
        if (state.takeover === takeover && takeover.phase === "active") this.emitFrame(takeover, frame);
      },
      handlers: {
        onNavigation: (url) => {
          if (state.takeover !== takeover || takeover.phase !== "active") return;
          const entry = takeover.humanLog.navigate(url);
          if (entry?.url !== undefined) state.currentUrl = entry.url;
          this.recordHumanAction(state, takeover, entry);
        },
        onFocus: (field) => this.onCredentialFocus(state, takeover, field),
        onBlur: () => {
          if (state.takeover === takeover && takeover.phase === "active") takeover.humanLog.exitCredential();
        },
        onClick: (descriptor) => {
          if (state.takeover === takeover && takeover.phase === "active") this.recordHumanAction(state, takeover, takeover.humanLog.click(descriptor));
        },
        onSubmit: (fields) => {
          if (state.takeover === takeover && takeover.phase === "active") this.recordHumanAction(state, takeover, takeover.humanLog.submit(fields));
        },
        onFieldEdit: (name) => {
          if (state.takeover === takeover && takeover.phase === "active") this.recordHumanAction(state, takeover, takeover.humanLog.fieldEdit(name));
        },
        onScroll: () => {
          if (state.takeover === takeover && takeover.phase === "active") this.recordHumanAction(state, takeover, takeover.humanLog.scroll());
        },
        // The precise CDP active-tab loading signal keeps the strip's ACTIVE chip's spinner in exact sync (the
        // per-tab feed covers background tabs; this reconciles the active one from the authoritative source).
        onLoadingChange: (loading) => this.onActiveLoadingChange(state, takeover, loading),
        // Coalesce only updates for the SAME download; concurrent files must not overwrite each other.
        onDownload: (info) => {
          if (state.takeover === takeover && takeover.phase === "active") {
            const download = sanitizeDownload(info);
            const pending = download.id === undefined ? -1 : takeover.pendingDownloads.findIndex((item) => item.id === download.id);
            if (pending === -1) takeover.pendingDownloads.push(download);
            else takeover.pendingDownloads[pending] = download;
          }
        }
      }
    };
  }

  /** Reconcile the ACTIVE tab's loading into the cached strip from the CDP signal, then re-emit the strip. */
  private onActiveLoadingChange(state: SessionRec, takeover: TakeoverState, loading: boolean): void {
    if (state.takeover !== takeover || takeover.phase !== "active") {
      return; // a stale callback after hand-back — ignore.
    }
    const activeId = this.page.activeTabId?.();
    if (activeId === undefined || takeover.latestTabs === undefined) {
      return;
    }
    let changed = false;
    const next = takeover.latestTabs.map((tab) => {
      if (tab.id === activeId && tab.loading !== loading) {
        changed = true;
        return { ...tab, loading };
      }
      return tab;
    });
    if (changed) {
      takeover.latestTabs = next;
      takeover.tabsDirty = true;
    }
  }

  /**
   * Fan one CDP frame out to every subscriber, MASKING (no JPEG) while a credential field is focused, and
   * PIGGY-BACKING the live tab state so the panel's chrome stays in sync over the same SSE sink: every frame
   * stamps the active tab id + its url (address bar + active highlight); the frame right after a tab-list
   * change also carries the FULL strip (then the dirty flag clears). Safe in both states — a real frame still
   * carries base64, a masked frame still carries masked:true, so a masked-frame check is unaffected.
   */
  private emitFrame(takeover: TakeoverState, frame: TakeoverScreencastFrame): void {
    const activeTabId = this.page.activeTabId?.();
    const activeUrl = sanitizePublishedUrl(this.page.currentUrl());
    let tabs: readonly BrowserTabInfo[] | undefined;
    if (takeover.tabsDirty && takeover.latestTabs !== undefined) {
      tabs = takeover.latestTabs.map(sanitizeTab);
      takeover.tabsDirty = false;
    }
    // Keep the single-download frame contract; other downloads stay queued for subsequent frames.
    const download = takeover.pendingDownloads.shift();
    const tabStamp = {
      ...(activeTabId !== undefined ? { activeTabId } : {}),
      ...(activeUrl !== undefined ? { url: activeUrl } : {}),
      ...(tabs !== undefined ? { tabs } : {}),
      // Cursor + chrome state (loading/history/security) are NOT credentials — carry them even while masked so
      // the pointer, throbber, progress bar, back/forward greying, and lock stay live during a login take-over.
      ...(frame.cursor !== undefined ? { cursor: frame.cursor } : {}),
      ...(frame.loading !== undefined ? { loading: frame.loading } : {}),
      ...(frame.canGoBack !== undefined ? { canGoBack: frame.canGoBack } : {}),
      ...(frame.canGoForward !== undefined ? { canGoForward: frame.canGoForward } : {}),
      ...(frame.security !== undefined ? { security: frame.security } : {}),
      ...(download !== undefined ? { download } : {})
    };
    const out: TakeoverStreamFrame = takeover.humanLog.masked
      ? { seq: frame.seq, masked: true, ...tabStamp }
      : { seq: frame.seq, masked: false, format: frame.format, base64: frame.base64, width: frame.width, height: frame.height, offsetTop: frame.offsetTop, ...tabStamp };
    for (const sink of takeover.frameSubscribers) {
      try {
        sink(out);
      } catch {
        /* a broken SSE sink must not stall the screencast */
      }
    }
  }

  /**
   * Follow the page source's tab strip while a window streams (V2.1): mirror each change into `latestTabs` +
   * mark the strip dirty (the next frame carries the full list), and seed the initial strip so the FIRST frame
   * already shows it. No-op when the page source can't do tabs (a non-Chromium/fake source) — the strip then
   * degrades to a single synthetic tab, driven by the address-bar url the frames still carry.
   */
  private attachTabSync(state: SessionRec, takeover: TakeoverState): void {
    const page = this.page;
    if (typeof page.subscribeTabs === "function") {
      takeover.tabsUnsub = page.subscribeTabs((tabs) => {
        if (state.takeover !== takeover || takeover.phase !== "active") {
          return; // a stale callback after hand-back — ignore.
        }
        takeover.latestTabs = tabs.map(sanitizeTab);
        takeover.tabsDirty = true;
      });
    }
    if (typeof page.listTabs === "function") {
      void this.hostRead(() => page.listTabs!())
        .then((tabs) => {
          if (state.takeover === takeover && takeover.phase === "active") {
            takeover.latestTabs = tabs.map(sanitizeTab);
            takeover.tabsDirty = true;
          }
        })
        .catch(() => undefined);
    }
  }

  /**
   * Drive the multi-tab take-over browser (V2.1): list / new / activate / close / navigate / back / forward /
   * reload on the active tab. FAIL-CLOSED — throws unless a take-over window is open for this exact session
   * (mint proved a screencast-capable window; the provider re-checks the open window here). Each mutating
   * action re-points the screencast (on an active-tab change, via the page source) and reconciles the strip
   * onto the frame stream. User-driven navigations are logged (URL only, query stripped) by the CDP navigation
   * reporter one layer down — never here, and never a typed value. Returns the resulting strip + active url.
   */
  async controlTakeoverTabs(sessionId: string, command: TakeoverTabsCommand): Promise<TakeoverTabsResult> {
    const { state, release } = this.acquireSessionOperation(sessionId);
    try {
      if (state.takeover?.phase !== "active") {
        throw new AgentBrowserError("takeover_not_active", `Refusing tab control: session ${sessionId} has no active takeover.`, { sessionId });
      }
      const page = this.page;
      if (typeof page.listTabs !== "function") {
        throw new AgentBrowserError("invalid_input", `Session ${sessionId} cannot host multi-tab control (no live Chromium page).`, { sessionId });
      }
      let tabs: readonly BrowserTabInfo[];
      switch (command.action) {
      case "list":
        tabs = await this.hostRead(() => page.listTabs!());
        break;
      case "new":
        tabs = (await page.openTab?.(command.url)) ?? (await page.listTabs());
        break;
      case "activate": {
        const id = nonEmpty(command.id);
        if (id === undefined) {
          throw new AgentBrowserError("invalid_input", "tabs.activate requires a tab id.", { sessionId });
        }
        tabs = (await page.activateTab?.(id)) ?? (await page.listTabs());
        break;
      }
      case "close": {
        const id = nonEmpty(command.id);
        if (id === undefined) {
          throw new AgentBrowserError("invalid_input", "tabs.close requires a tab id.", { sessionId });
        }
        tabs = (await page.closeTab?.(id)) ?? (await page.listTabs());
        break;
      }
      case "navigate": {
        const url = nonEmpty(command.url);
        if (url === undefined) {
          throw new AgentBrowserError("invalid_input", "tabs.navigate requires a url.", { sessionId });
        }
        tabs = (await page.navigateActiveTab?.(url)) ?? (await page.listTabs());
        break;
      }
      case "back":
        tabs = (await page.tabBack?.()) ?? (await page.listTabs());
        break;
      case "forward":
        tabs = (await page.tabForward?.()) ?? (await page.listTabs());
        break;
      case "reload":
        tabs = (await page.tabReload?.()) ?? (await page.listTabs());
        break;
      case "stop":
        tabs = (await page.tabStop?.()) ?? (await page.listTabs());
        break;
        default:
          throw new AgentBrowserError("invalid_input", `Unknown tab action: ${String((command as { action?: unknown }).action)}.`, { sessionId });
      }
      tabs = tabs.map(sanitizeTab);
      // Reconcile the live strip onto the frame stream too (belt-and-suspenders with the change feed).
      if (state.takeover?.phase === "active") {
        state.takeover.latestTabs = tabs;
        state.takeover.tabsDirty = true;
      }
      const activeTabId = page.activeTabId?.();
      const activeUrl = sanitizePublishedUrl(page.currentUrl());
      // Surface a failed navigate/open (host unreachable / invalid) instead of a silent no-op, so the panel can
      // show "couldn't load <host>" in the address bar rather than looking like nothing happened.
      const navError = command.action === "navigate" || command.action === "new" ? nonEmpty(page.lastNavError?.()) : undefined;
      return {
        tabs,
        ...(activeTabId !== undefined ? { activeTabId } : {}),
        ...(activeUrl !== undefined ? { url: activeUrl } : {}),
        ...(navError !== undefined ? { navError } : {})
      };
    } finally {
      release();
    }
  }

  /**
   * Handle a field-focus signal: on a SENSITIVE field (password/OTP/financial, by type/autocomplete/name — the
   * same classes the content-screen refuses), enter the credential mask and emit one redacted
   * `takeover.credential_masked` marker; on a non-sensitive field, clear any lingering mask.
   */
  private onCredentialFocus(state: SessionRec, takeover: TakeoverState, field: { type?: string; name?: string; id?: string; autocomplete?: string; inputmode?: string }): void {
    if (state.takeover !== takeover || takeover.phase !== "active") {
      return; // a stale reporter callback after hand-back — ignore.
    }
    const sensitive = isSensitiveField({ ...field, credentialPage: this.isCredentialFlaggedOrigin(state) });
    if (!sensitive) {
      takeover.humanLog.exitCredential();
      return;
    }
    const marker = takeover.humanLog.enterCredential();
    if (marker !== undefined) {
      const safeUrl = safeTakeoverUrl(state.currentUrl);
      this.emit(
        state,
        "takeover.credential_masked",
        jsonData({ actor: takeover.actor, ...humanActionData(marker) }),
        safeUrl !== undefined ? { url: safeUrl } : undefined
      );
    }
  }

  /** Append a safe human-action entry to the live event log (so the action trail animates in real time). */
  private recordHumanAction(state: SessionRec, takeover: TakeoverState, entry: HumanActionEntry | undefined): void {
    if (entry === undefined || state.takeover !== takeover || takeover.phase !== "active") {
      return;
    }
    const eventUrl = entry.url ?? safeTakeoverUrl(state.currentUrl);
    this.emit(
      state,
      "takeover.human_action",
      jsonData({ actor: takeover.actor, ...humanActionData(entry) }),
      eventUrl !== undefined ? { url: eventUrl } : undefined
    );
  }

  /** Stop the screencast + clear subscribers for a window (idempotent). Called on last-unsubscribe + at end. */
  private async teardownTakeoverStream(_state: SessionRec, takeover: TakeoverState): Promise<void> {
    if (takeover.streamTeardown !== undefined) {
      return takeover.streamTeardown;
    }
    const teardown = (async () => {
      takeover.frameSubscribers.clear();
      takeover.tabsUnsub?.();
      delete takeover.tabsUnsub;
      if (takeover.streamStart !== undefined) {
        try {
          await takeover.streamStart;
        } catch {
          takeover.streaming = false;
        }
      }
      if (!takeover.streaming) return;
      await this.page.stopScreencast?.();
      takeover.streaming = false;
    })();
    takeover.streamTeardown = teardown;
    try {
      await teardown;
    } finally {
      if (takeover.streamTeardown === teardown) delete takeover.streamTeardown;
    }
  }

  /** Stop the VNC reporter only after its async start has settled; retain active state when stop rejects. */
  private async teardownTakeoverReporter(takeover: TakeoverState): Promise<void> {
    if (takeover.reporterTeardown !== undefined) {
      return takeover.reporterTeardown;
    }
    const teardown = (async () => {
      if (takeover.reporterStart !== undefined) await takeover.reporterStart;
      if (!takeover.reporterActive) return;
      await this.page.stopReporter?.();
      takeover.reporterActive = false;
    })();
    takeover.reporterTeardown = teardown;
    try {
      await teardown;
    } finally {
      if (takeover.reporterTeardown === teardown) delete takeover.reporterTeardown;
    }
  }

  /** True when the current origin was flagged by the credential content-screen (a sharper OTP-field heuristic). */
  private isCredentialFlaggedOrigin(state: SessionRec): boolean {
    const host = hostOf(state.currentUrl);
    return host !== undefined && state.flaggedOrigins.has(host);
  }

  /** True while a credential take-over window is open — the wrapper refuses to drive the raw browser then. */
  isObservationSuspended(sessionId: string): boolean {
    this.reclaimExpiredTakeoverLease();
    return this.sessions.get(sessionId)?.takeover !== undefined;
  }

  /** The most recent screenshot ref (the pre-login frame the take-over banner shows). */
  lastScreenshotRef(sessionId: string): ArtifactRef | undefined {
    return this.sessions.get(sessionId)?.lastScreenshot;
  }

  /** Snapshot the shared browser's storage state (cookies + localStorage) — the "log in once" material. */
  async snapshotStorageState(): Promise<unknown | undefined> {
    const release = this.acquireProviderOperation(this.driveContext.getStore()?.sessionId);
    try {
      return await this.hostRead(() => this.page.storageState());
    } finally {
      release();
    }
  }

  /** Retry any rejected write and wait until every snapshot accepted before this call has settled. */
  async flushPersistence(): Promise<void> {
    await this.forcePersistenceBarrier();
  }

  /**
   * Stop accepting work, drain admitted drives/mutations, tear down transports without fabricating takeover
   * endings, and force the final durability barrier. The first call owns shutdown; every later call joins it.
   */
  shutdown(): Promise<void> {
    if (this.shutdownPromise !== undefined) return this.shutdownPromise;
    this.providerState = "shutting_down";
    const driveBarrier = this.sessionDriveTail;
    const stopWatching = this.page.endWhenSilent?.();
    const shutdown = this.finishShutdown(driveBarrier).finally(() => stopWatching?.());
    this.shutdownPromise = shutdown;
    return shutdown;
  }

  private async finishShutdown(driveBarrier: Promise<void>): Promise<void> {
    await driveBarrier;
    await this.waitForOperationIdle();

    let teardownError: unknown;
    for (const state of this.sessions.values()) {
      const takeover = state.takeover;
      if (takeover === undefined) continue;
      if (takeover.disconnectUnsub !== undefined) {
        takeover.disconnectUnsub();
        delete takeover.disconnectUnsub;
      }
      try {
        await this.teardownTakeoverStream(state, takeover);
        await this.teardownTakeoverReporter(takeover);
      } catch (error) {
        teardownError ??= error;
      } finally {
        const releaseError = this.releaseTakeoverAuthority(state, takeover);
        if (releaseError !== undefined) teardownError ??= new Error(releaseError);
        this.releaseTakeoverLease(state.id, takeover);
        delete state.takeover;
      }
    }

    const bound = this.boundSessionId !== undefined ? this.sessions.get(this.boundSessionId) : undefined;
    const persistable = bound?.status === "open" && bound.takeover === undefined
      ? bound
      : [...this.sessions.values()].find((state) => state.status === "open" && state.takeover === undefined);
    // Without a place to keep it, the login state is not read: a browser that hangs has nothing to hold up then.
    const snapshot = persistable !== undefined && this.persistence !== undefined ? await this.capturePersistenceSnapshot(persistable, false) : undefined;
    await this.forcePersistenceBarrier(snapshot);
    if (teardownError !== undefined) throw teardownError;

    this.eventSubscribers.clear();
    this.providerState = "shutdown";
  }

  // ── durable persistence (log in once, across restarts) ────────────────────

  /**
   * THROTTLED persist after an authenticated step: snapshots at most once per `persistIntervalMs` and never
   * while a take-over window is open. Capture completes in the session drive; the queued sink write is best-effort.
   */
  private async maybePersist(state: SessionRec): Promise<void> {
    if (this.persistence === undefined || this.hasActiveTakeover() || this.throttledPersistPending.has(state.id)) {
      return;
    }
    const now = this.clock();
    if (now - (this.lastPersistAt.get(state.id) ?? Number.NEGATIVE_INFINITY) < this.persistIntervalMs) {
      return;
    }
    this.throttledPersistPending.add(state.id);
    const task = (async () => {
      try {
        const snapshot = await this.capturePersistenceSnapshot(state, false);
        if (snapshot === undefined) {
          this.throttledPersistPending.delete(state.id);
          return;
        }
        void this.enqueuePersistenceSnapshot(snapshot)
          .catch(() => undefined)
          .finally(() => this.throttledPersistPending.delete(state.id));
      } catch {
        // Normal browse operations remain best-effort. The retained failure is retried and surfaced by a
        // forced barrier (`endTakeover`, `closeSession`, `flushPersistence`, or `shutdown`).
        this.throttledPersistPending.delete(state.id);
      }
    })();
    this.persistenceCaptureTasks.add(task);
    try {
      await task;
    } finally {
      this.persistenceCaptureTasks.delete(task);
    }
  }

  /** Capture a detached/frozen full state before it enters the delayed write queue. */
  private async capturePersistenceSnapshot(state: SessionRec, allowEndingTakeover: boolean): Promise<PersistenceSnapshot | undefined> {
    if (!this.page.hasPage()) return undefined;
    const activeTakeovers = [...this.sessions.values()].map((candidate) => candidate.takeover).filter((takeover) => takeover !== undefined);
    if (
      activeTakeovers.length > 0 &&
      !(allowEndingTakeover && activeTakeovers.length === 1 && activeTakeovers[0] === state.takeover && state.takeover?.phase === "ending")
    ) {
      return undefined;
    }
    // Reserve causal order before the asynchronous browser read. A slow older capture must never receive a
    // newer sequence and supersede a forced login/close snapshot that started after it.
    const sequence = (this.persistenceSequence += 1);
    try {
      // The entire browser read stays in the same global drive transaction as its server-owned session bind.
      // Dynamic page sources may switch/close contexts on the next bind, so releasing during this await would
      // allow one tenant's bytes to be read from another tenant's context.
      const storageState = await this.runSessionDrive(state.id, () => this.hostRead(() => this.page.storageState()));
      if (storageState === undefined) {
        this.persistenceCaptureErrors.delete(state.id);
        return undefined;
      }
      const snapshot = Object.freeze({
        sequence,
        sessionId: state.id,
        storageState: immutableStorageState(storageState)
      });
      this.persistenceCaptureErrors.delete(state.id);
      return snapshot;
    } catch (error) {
      this.persistenceCaptureErrors.set(state.id, error);
      throw error;
    }
  }

  /** Queue an already-captured snapshot; only successful sink acceptance advances the throttle timestamp. */
  private enqueuePersistenceSnapshot(snapshot: PersistenceSnapshot): Promise<void> {
    if (this.persistence === undefined) return Promise.resolve();
    const pending = this.persistenceTail.then(async () => {
      try {
        await this.persistence!.persist(snapshot.storageState, snapshot.sessionId);
      } catch (error) {
        const failed = this.failedPersistence.get(snapshot.sessionId);
        if (failed === undefined || snapshot.sequence >= failed.sequence) {
          this.failedPersistence.set(snapshot.sessionId, snapshot);
        }
        throw error;
      }
      this.lastPersistAt.set(snapshot.sessionId, this.clock());
      this.lastAcceptedPersistenceSequence.set(
        snapshot.sessionId,
        Math.max(this.lastAcceptedPersistenceSequence.get(snapshot.sessionId) ?? 0, snapshot.sequence)
      );
      const failed = this.failedPersistence.get(snapshot.sessionId);
      if (failed !== undefined && failed.sequence <= snapshot.sequence) {
        this.failedPersistence.delete(snapshot.sessionId);
      }
    });
    this.persistenceTail = pending.catch(() => undefined);
    return pending;
  }

  /** Drain capture tasks that may not have reached the write queue when the barrier was requested. */
  private async drainPersistenceCaptures(): Promise<void> {
    while (this.persistenceCaptureTasks.size > 0) {
      await Promise.all([...this.persistenceCaptureTasks]);
    }
  }

  /** Retry retained failures, optionally accept a newly captured forced snapshot, and surface rejection. */
  private async forcePersistenceBarrier(snapshot?: PersistenceSnapshot): Promise<void> {
    if (this.persistence === undefined) return;
    await this.drainPersistenceCaptures();
    await this.persistenceTail;

    const barrierSnapshots: PersistenceSnapshot[] = [];
    for (const [sessionId, captureError] of [...this.persistenceCaptureErrors]) {
      const state = this.sessions.get(sessionId);
      if (state === undefined || state.status !== "open" || state.takeover !== undefined) {
        throw captureError;
      }
      const recovered = await this.capturePersistenceSnapshot(state, false);
      if (recovered !== undefined) barrierSnapshots.push(recovered);
    }
    if (snapshot !== undefined) barrierSnapshots.push(snapshot);

    const retried = new Set<string>();
    for (const failed of [...this.failedPersistence.values()].sort((left, right) => left.sequence - right.sequence)) {
      await this.enqueuePersistenceSnapshot(failed);
      retried.add(`${failed.sessionId}:${failed.sequence}`);
    }
    for (const barrierSnapshot of barrierSnapshots.sort((left, right) => left.sequence - right.sequence)) {
      if (
        !retried.has(`${barrierSnapshot.sessionId}:${barrierSnapshot.sequence}`) &&
        barrierSnapshot.sequence > (this.lastAcceptedPersistenceSequence.get(barrierSnapshot.sessionId) ?? 0)
      ) {
        await this.enqueuePersistenceSnapshot(barrierSnapshot);
      }
    }
    await this.persistenceTail;
    if (this.failedPersistence.size > 0) {
      // Defensive: a queued caller may have failed after this barrier's explicit attempt.
      throw new Error("Browser storage persistence did not accept the queued snapshot.");
    }
    if (this.persistenceCaptureErrors.size > 0) {
      throw this.persistenceCaptureErrors.values().next().value ?? new Error("Browser storage-state capture failed.");
    }
  }

  /** Bind a provider-owned session and, when configured, its immutable policy before the page may act. */
  private bindSession(sessionId: string): void {
    this.assertTakeoverLeaseAvailable(sessionId);
    const allowedOrigins = this.sessionAllowedOrigins.get(sessionId);
    if (allowedOrigins !== undefined) {
      const bindPolicy = this.page.bindSessionAllowedOrigins;
      if (typeof bindPolicy !== "function") {
        throw new AgentBrowserError(
          "invalid_input",
          "The configured browser page source cannot enforce managed browser allowed origins.",
          { sessionId, allowedOrigins: [...allowedOrigins] }
        );
      }
      bindPolicy.call(this.page, sessionId, allowedOrigins);
    }
    this.boundSessionId = sessionId;
    this.page.bindSession?.(sessionId);
  }

  // ── internals ────────────────────────────────────────────────────────────

  private browserBusyError(): AgentBrowserError {
    return new AgentBrowserError(
      "browser_busy",
      "The shared browser is unavailable while a human takeover is active.",
      { reason: "human_takeover_active", retryable: true }
    );
  }

  private assertTakeoverLeaseAvailable(sessionId: string): void {
    this.reclaimExpiredTakeoverLease();
    if (this.activeTakeoverLease !== undefined && this.activeTakeoverLease.sessionId !== sessionId) {
      throw this.browserBusyError();
    }
  }

  private acquireTakeoverLease(sessionId: string): ActiveTakeoverLease {
    this.assertTakeoverLeaseAvailable(sessionId);
    const lease = {
      sessionId,
      leaseId: this.takeoverLeaseIdFactory(),
      generation: (this.takeoverGeneration += 1)
    };
    this.activeTakeoverLease = lease;
    return lease;
  }

  private assertTakeoverLeaseOwner(sessionId: string, takeover?: TakeoverState): void {
    this.reclaimExpiredTakeoverLease();
    const active = this.activeTakeoverLease;
    if (
      active?.sessionId === sessionId &&
      (takeover === undefined || (active.leaseId === takeover.leaseId && active.generation === takeover.generation))
    ) {
      return;
    }
    if (active !== undefined) throw this.browserBusyError();
    throw new AgentBrowserError("takeover_not_active", `Session ${sessionId} has no active takeover lease.`, { sessionId });
  }

  private releaseTakeoverLease(sessionId: string, takeover?: TakeoverState): void {
    const active = this.activeTakeoverLease;
    if (active === undefined) return;
    if (
      active.sessionId !== sessionId ||
      (takeover !== undefined && (active.leaseId !== takeover.leaseId || active.generation !== takeover.generation))
    ) {
      throw this.browserBusyError();
    }
    delete this.activeTakeoverLease;
    if (this.takeoverReclaimTimer !== undefined) {
      clearTimeout(this.takeoverReclaimTimer);
      delete this.takeoverReclaimTimer;
    }
  }

  private assertTakeoverIdentity(
    state: SessionRec,
    takeover: TakeoverState,
    input: BrowserTakeoverEndInput | undefined,
    requireCompleteOwnerIdentity = false
  ): void {
    if (
      requireCompleteOwnerIdentity &&
      takeover.ownerConversationId !== undefined &&
      (
        nonEmpty(input?.actor) === undefined ||
        nonEmpty(input?.conversationId) === undefined ||
        nonEmpty(input?.leaseId) === undefined ||
        input?.generation === undefined
      )
    ) {
      throw new AgentBrowserError(
        "takeover_not_active",
        `Session ${state.id} takeover handback requires its exact owner and lease identity.`,
        { sessionId: state.id }
      );
    }
    if (input?.actor !== undefined && nonEmpty(input.actor) !== takeover.actor) {
      throw new AgentBrowserError("takeover_not_active", `Session ${state.id} takeover actor does not match.`, { sessionId: state.id });
    }
    if (input?.conversationId !== undefined && nonEmpty(input.conversationId) !== takeover.ownerConversationId) {
      throw new AgentBrowserError("takeover_not_active", `Session ${state.id} takeover conversation does not match.`, { sessionId: state.id });
    }
    if (input?.leaseId !== undefined && nonEmpty(input.leaseId) !== takeover.leaseId) {
      throw new AgentBrowserError("takeover_not_active", `Session ${state.id} takeover lease does not match.`, { sessionId: state.id });
    }
    if (input?.generation !== undefined && input.generation !== takeover.generation) {
      throw new AgentBrowserError("takeover_not_active", `Session ${state.id} takeover generation does not match.`, { sessionId: state.id });
    }
  }

  private scheduleTakeoverReclaim(takeover: TakeoverState): void {
    if (this.takeoverReclaimTimer !== undefined) {
      clearTimeout(this.takeoverReclaimTimer);
    }
    const delay = Math.max(0, takeover.expiresAtMs - this.clock());
    this.takeoverReclaimTimer = setTimeout(() => {
      delete this.takeoverReclaimTimer;
      this.reclaimExpiredTakeoverLease();
    }, delay);
    this.takeoverReclaimTimer.unref?.();
  }

  private reclaimExpiredTakeoverLease(): void {
    const active = this.activeTakeoverLease;
    if (active === undefined) return;
    const state = this.sessions.get(active.sessionId);
    const takeover = state?.takeover;
    if (state === undefined || takeover === undefined || takeover.leaseId !== active.leaseId || takeover.generation !== active.generation) {
      this.releaseTakeoverLease(active.sessionId);
      return;
    }
    if (takeover.phase !== "active" || this.clock() < takeover.expiresAtMs) return;
    takeover.phase = "ending";
    takeover.endReason = takeover.endReason ?? "lease_expired";
    if (takeover.completion === undefined) {
      const resumeUrl = safeTakeoverUrl(state.currentUrl);
      takeover.completion = {
        endedAt: this.iso(),
        ...(resumeUrl !== undefined ? { resumeUrl } : {}),
        humanActions: immutableHumanActions(takeover.humanLog.entries)
      };
    }
    const releaseError = this.releaseTakeoverAuthority(state, takeover);
    const { endedAt, resumeUrl, humanActions } = takeover.completion;
    const handbackError = combineHandbackError("lease_expired", releaseError);
    const receipt = clean({
      sessionId: state.id,
      actor: takeover.actor,
      reason: takeover.reason,
      leaseId: takeover.leaseId,
      generation: takeover.generation,
      conversationId: takeover.ownerConversationId,
      startedAt: takeover.startedAt,
      endedAt,
      startSequence: takeover.startSequence,
      endSequence: state.sequence + 1,
      suspendedObservations: takeover.suspendedObservations,
      humanActions,
      storageStateCaptured: false,
      storageStatePersisted: false,
      partial: true,
      handbackError
    }) as BrowserTakeoverReceipt;
    if (resumeUrl !== undefined) state.currentUrl = resumeUrl;
    delete state.takeover;
    state.takeoverReceipts.push(receipt);
    state.pendingResumeReceipt = receipt;
    if (resumeUrl !== undefined) state.pendingResumeUrl = resumeUrl;
    else delete state.pendingResumeUrl;
    this.emit(
      state,
      "takeover.ended",
      jsonData({
        actor: takeover.actor,
        reason: takeover.reason,
        endReason: takeover.endReason,
        leaseId: takeover.leaseId,
        generation: takeover.generation,
        conversationId: takeover.ownerConversationId,
        suspendedObservations: takeover.suspendedObservations,
        humanActions: humanActions.map(humanActionData),
        resumeUrl,
        storageStateCaptured: false,
        storageStatePersisted: false,
        partial: true,
        handbackError
      }),
      resumeUrl !== undefined ? { url: resumeUrl } : undefined
    );
    // `state.takeover` is already cleared, so input/frame delivery is fenced synchronously. Drain transport
    // resources best-effort because expiry reclamation is also reached from synchronous liveness checks.
    void this.teardownTakeoverStream(state, takeover).catch(() => undefined);
    void this.teardownTakeoverReporter(takeover).catch(() => undefined);
    this.releaseTakeoverLease(state.id, takeover);
  }

  private releaseTakeoverAuthority(state: SessionRec, takeover: TakeoverState): string | undefined {
    let releaseError: string | undefined;
    if (takeover.controlLocked) {
      try {
        this.page.unlockAgentInput?.();
      } catch (error) {
        releaseError = combineHandbackError(releaseError, "unlock_failed", error);
      }
      takeover.controlLocked = false;
    }
    try {
      this.takeoverContainer?.release(state.id);
    } catch (error) {
      releaseError = combineHandbackError(releaseError, "container_release_failed", error);
    }
    return releaseError;
  }

  private assertProviderAccepting(sessionId?: string): void {
    if (this.providerState === "open") return;
    const admitted = this.driveContext.getStore();
    if (sessionId !== undefined && admitted?.active === true && admitted.sessionId === sessionId) return;
    throw new AgentBrowserError("session_not_open", `Browser session provider is ${this.providerState.replace("_", " ")}; new work is not accepted.`, {
      providerState: this.providerState
    });
  }

  private acquireProviderOperation(sessionId?: string): () => void {
    this.assertProviderAccepting(sessionId);
    this.activeOperations += 1;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.activeOperations -= 1;
      if (this.activeOperations === 0) {
        for (const resolve of this.operationIdleWaiters) resolve();
        this.operationIdleWaiters.clear();
      }
    };
  }

  private acquireSessionOperation(sessionId: string): { state: SessionRec; release: () => void } {
    const releaseProvider = this.acquireProviderOperation(sessionId);
    try {
      this.assertTakeoverLeaseAvailable(sessionId);
      const state = this.requireOpen(sessionId);
      const context = this.driveContext.getStore();
      const admitted = context?.active === true && context.sessionId === sessionId;
      if (state.closing !== undefined && !admitted) throw this.sessionClosingError(state);
      state.activeOperations += 1;
      let active = true;
      return {
        state,
        release: () => {
          if (!active) return;
          active = false;
          state.activeOperations -= 1;
          if (state.activeOperations === 0) {
            for (const resolve of state.idleWaiters) resolve();
            state.idleWaiters.clear();
          }
          releaseProvider();
        }
      };
    } catch (error) {
      releaseProvider();
      throw error;
    }
  }

  private sessionClosingError(state: SessionRec): AgentBrowserError {
    return new AgentBrowserError("session_not_open", `Browser session ${state.id} is closing; new work is not accepted.`, {
      sessionId: state.id,
      status: "closing"
    });
  }

  private waitForSessionIdle(state: SessionRec): Promise<void> {
    if (state.activeOperations === 0) return Promise.resolve();
    return new Promise<void>((resolve) => state.idleWaiters.add(resolve));
  }

  private waitForOperationIdle(): Promise<void> {
    if (this.activeOperations === 0) return Promise.resolve();
    return new Promise<void>((resolve) => this.operationIdleWaiters.add(resolve));
  }

  private hasActiveTakeover(): boolean {
    return [...this.sessions.values()].some((state) => state.takeover !== undefined);
  }

  /**
   * Capture ONE screenshot of the live page into the artifact sink + emit a `screenshot` event. REFUSED
   * (and NOT taken) while a take-over window is open — the code-enforced no-capture guarantee. Returns the
   * ref, or undefined when no page is live.
   */
  private async capture(state: SessionRec, options: { label?: string; metadata?: JsonObject } = {}): Promise<ArtifactRef | undefined> {
    this.assertNotSuspended(state, "screenshot");
    if (!this.page.hasPage()) {
      return undefined;
    }
    const beforeRawUrl = nonEmpty(this.page.currentUrl());
    const shot = await this.hostRead(() => this.page.capturePng());
    if (shot === undefined) {
      return undefined;
    }
    if (shot.truncated) {
      throw new AgentBrowserError("invalid_input", `Browser screenshot exceeded its byte cap for session ${state.id}.`, {
        sessionId: state.id,
        totalBytes: shot.totalBytes,
        capturedBytes: shot.bytes.byteLength
      });
    }
    const liveRawUrl = nonEmpty(this.page.currentUrl());
    if (beforeRawUrl !== liveRawUrl) {
      throw new AgentBrowserError("invalid_input", `Browser URL changed while capturing terminal pixels for session ${state.id}.`, {
        sessionId: state.id,
        beforeUrl: sanitizePublishedUrl(beforeRawUrl) ?? null,
        afterUrl: sanitizePublishedUrl(liveRawUrl) ?? null
      });
    }
    const liveUrl = sanitizePublishedUrl(liveRawUrl);
    if (liveUrl !== undefined) state.currentUrl = liveUrl;
    const url = state.currentUrl;
    const ref = sanitizeArtifactRef(
      await this.artifactSink.put(shot.bytes, {
        kind: "image",
        mediaType: "image/png",
        ...(options.label !== undefined ? { label: options.label } : {}),
        metadata: sanitizeJsonObject(
          jsonData({ sessionId: state.id, agentProcessId: state.agentRef.id, url, totalBytes: shot.totalBytes, truncated: shot.truncated, ...(options.metadata ?? {}) })
        )
      })
    );
    state.counts.screenshots += 1;
    state.lastScreenshot = ref;
    this.emit(state, "screenshot", jsonData({ artifactId: ref.id, sha256: ref.sha256, sizeBytes: ref.sizeBytes, url }), { ...(url !== undefined ? { url } : {}), artifactRef: ref });
    return ref;
  }

  /** Run the deterministic content screen over observed text: flag → `content.flagged` + escalate origin. */
  private screenContent(state: SessionRec, text: string): readonly BrowserContentFlag[] {
    const findings = screenBrowserContent(text);
    if (findings.length === 0) return [];
    const flags: BrowserContentFlag[] = findings.map((f) => ({ detector: f.detector, class: f.class, preview: f.preview }));
    const host = hostOf(state.currentUrl);
    if (host !== undefined) state.flaggedOrigins.add(host);
    this.emit(state, "content.flagged", jsonData({ url: state.currentUrl, origin: host, findingCount: flags.length, classes: [...new Set(flags.map((f) => f.class))], detectors: flags.map((f) => f.detector) }), state.currentUrl !== undefined ? { url: state.currentUrl } : undefined);
    return flags;
  }

  /** Refuse an agent observation while a take-over is active: emit the honest gap, count it, throw. */
  private assertNotSuspended(state: SessionRec, op: string): void {
    const takeover = state.takeover;
    if (takeover === undefined) return;
    takeover.suspendedObservations += 1;
    this.emit(state, "observation.suspended", jsonData({ operation: op, actor: takeover.actor, reason: takeover.reason }), state.currentUrl !== undefined ? { url: state.currentUrl } : undefined);
    throw new AgentBrowserError("observation_suspended", `Agent observation is suspended: a credential takeover (${takeover.actor}) is active on session ${state.id}.`, { sessionId: state.id, operation: op });
  }

  private requireActionKind(action: BrowserActionKind): BrowserActionKind {
    if (action !== "click" && action !== "type" && action !== "scroll" && action !== "read") {
      throw new AgentBrowserError("invalid_input", `Browser action must be click, type, scroll, or read (got ${String(action)}).`);
    }
    return action;
  }

  private emit(state: SessionRec, kind: BrowserEventKind, data: JsonObject, extra?: { url?: string; artifactRef?: ArtifactRef }): BrowserEvent {
    const url = sanitizePublishedUrl(extra?.url);
    const artifactRef = extra?.artifactRef !== undefined ? sanitizeArtifactRef(extra.artifactRef) : undefined;
    const event = clean({
      protocol: OMEGA_AGENT_BROWSER_EVENT_PROTOCOL,
      id: this.idFactory("brevt"),
      sessionId: state.id,
      kind,
      sequence: ++state.sequence,
      timestamp: this.iso(),
      url,
      artifactRef,
      data: sanitizeJsonObject(data)
    }) as BrowserEvent;
    state.events.push(event);
    if (this.eventSubscribers.size > 0) {
      const snapshot = this.snapshot(state);
      for (const subscriber of this.eventSubscribers) {
        try {
          subscriber(event, snapshot);
        } catch {
          // A read-side observer must not break a browser/CDP event callback.
        }
      }
    }
    return event;
  }

  private requireSession(sessionId: string): SessionRec {
    const state = this.sessions.get(sessionId);
    if (state === undefined) {
      throw new AgentBrowserError("session_not_found", `Browser session ${sessionId} does not exist.`, { sessionId });
    }
    return state;
  }

  private requireOpen(sessionId: string): SessionRec {
    const state = this.requireSession(sessionId);
    if (state.status !== "open") {
      throw new AgentBrowserError("session_not_open", `Browser session ${sessionId} is ${state.status}, not open.`, { sessionId, status: state.status });
    }
    return state;
  }

  private summarize(state: SessionRec): BrowserSessionSummary {
    return { ...state.counts };
  }

  private iso(): string {
    return new Date(this.clock()).toISOString();
  }

  private snapshot(state: SessionRec): BrowserSession {
    return clean({
      protocol: OMEGA_AGENT_BROWSER_PROVIDER_PROTOCOL,
      id: state.id,
      agentRef: state.agentRef,
      status: state.status,
      provider: state.provider,
      task: state.task,
      currentUrl: state.currentUrl,
      openedAt: state.openedAt,
      closedAt: state.closedAt,
      summary: this.summarize(state),
      events: [...state.events]
    }) as BrowserSession;
  }
}

/** A non-risky approval record for a recorded (already-governed) step. */
const NO_APPROVAL = { required: false, granted: true, reasons: [] as readonly string[] };

function countsData(summary: BrowserSessionSummary): Record<string, JsonValue> {
  return {
    navigations: summary.navigations,
    actions: summary.actions,
    screenshots: summary.screenshots,
    domReads: summary.domReads,
    approvalsRequired: summary.approvalsRequired,
    approvalsGranted: summary.approvalsGranted,
    approvalsBlocked: summary.approvalsBlocked,
    errors: summary.errors
  };
}

function sameAllowedOrigins(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((origin, index) => origin === right[index]);
}

function nonEmpty(value: string | undefined): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/** Credential-safe download record for the shelf: bounded filename + host+path url (query stripped), state, bytes. */
function sanitizeDownload(info: TakeoverDownload): TakeoverDownload {
  const filename = nonEmpty(info.filename);
  const url = nonEmpty(info.url);
  return {
    state: info.state,
    ...(typeof info.id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(info.id) ? { id: info.id } : {}),
    ...(filename !== undefined ? { filename: filename.slice(0, 256) } : {}),
    ...(url !== undefined ? { url: stripQuery(url) } : {}),
    ...(typeof info.receivedBytes === "number" ? { receivedBytes: info.receivedBytes } : {}),
    ...(typeof info.totalBytes === "number" ? { totalBytes: info.totalBytes } : {})
  };
}

/** Reduce a url to origin+path (no query/hash) so a tokened download link never leaks through the shelf. */
function stripQuery(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split(/[?#]/)[0] ?? url;
  }
}

/** Build a Playwright-backed session provider over a live browser + artifact sink. */
export function createPlaywrightBrowserSessionProvider(options: PlaywrightBrowserSessionProviderOptions): PlaywrightBrowserSessionProvider {
  return new PlaywrightBrowserSessionProvider(options);
}
