/**
 * Deterministic in-memory reference implementation of {@link BrowserSessionProvider}.
 *
 * This is the fixture future headless-driver adapters match via
 * {@link runBrowserSessionConformance}. It drives fake pages, deterministic
 * placeholder screenshots, and the fail-closed governance gate with no real browser
 * and no filesystem. The provider is a single cohesive unit: its methods close over
 * the injected clock/id factory, the artifact sink, and the per-session state map,
 * so it is kept whole rather than split into free functions that would have to
 * thread that instance state.
 *
 * @module harness-os/agent-browser/in-memory-provider
 */

import type { AgentProcessRef, ArtifactRef, GroundTruthReceipt } from "../../harness-os-contracts.js";
import { createId } from "../../id.js";
import type { JsonObject, JsonValue } from "../../types.js";
import { createInMemoryBrowserArtifactSink, type BrowserArtifactSink } from "./artifact-sink.js";
import { OMEGA_AGENT_BROWSER_EVENT_PROTOCOL, OMEGA_AGENT_BROWSER_PROVIDER_PROTOCOL } from "./constants.js";
import { AgentBrowserError } from "./errors.js";
import {
  classifyBrowserActRisk,
  classifyBrowserNavigateRisk,
  resolveBrowserContentScreen,
  type BrowserGovernanceConfig
} from "./governance.js";
import type { BrowserContentScreen } from "./content-screen.js";
import {
  assertObservationNotSuspended,
  beginTakeover,
  evaluateBrowserGate,
  finishTakeover,
  originEscalationReasons,
  screenObservedContent,
  type BrowserEmit
} from "./session-guards.js";
import { cleanObject, jsonData, optionalText, requiredText } from "./helpers.js";
import { deterministicScreenshotBytes, resolveFakePage, type BrowserFakePage } from "./fixtures.js";
import {
  ACTION_KINDS,
  DEFAULT_CLOCK_BASE_MS,
  DEFAULT_CLOCK_STEP_MS,
  emptySessionCounts,
  type SessionState
} from "./internal.js";
import type {
  BrowserActInput,
  BrowserFakePageInput,
  BrowserNavigateInput,
  BrowserReadDomOptions,
  BrowserScreenshotOptions,
  BrowserSessionProvider,
  BrowserTakeoverEndInput,
  BrowserTakeoverStartInput,
  CloseBrowserSessionOptions,
  InMemoryBrowserSessionProviderOptions,
  OpenBrowserSessionInput
} from "./provider.js";
import { buildBrowserCloseReceipt } from "./receipts.js";
import type {
  BrowserActionKind,
  BrowserActionResult,
  BrowserContentFlag,
  BrowserDomRead,
  BrowserEvent,
  BrowserEventKind,
  BrowserNavigation,
  BrowserScreenshot,
  BrowserSession,
  BrowserSessionSummary,
  BrowserTakeoverReceipt,
  BrowserTakeoverState
} from "./types.js";

/**
 * Deterministic in-memory {@link BrowserSessionProvider}. Emits real Omega OS refs
 * (artifact refs for captures, a ground-truth close receipt) and a typed, sequenced
 * event log; a risky navigate/act is held fail-closed (returns `blocked` + an
 * `approval.required` event) unless the configured approver grants it.
 */
export class InMemoryBrowserSessionProvider implements BrowserSessionProvider {
  readonly protocol = OMEGA_AGENT_BROWSER_PROVIDER_PROTOCOL;

  private readonly sessions = new Map<string, SessionState>();
  private readonly clock: () => number;
  private readonly idFactory: (prefix: string) => string;
  private readonly providerLabel: string;
  private readonly artifactSink: BrowserArtifactSink;
  private readonly governance: BrowserGovernanceConfig;
  private readonly contentScreen: BrowserContentScreen;
  private readonly pages: Readonly<Record<string, BrowserFakePageInput>>;
  private tick = 0;

  constructor(options: InMemoryBrowserSessionProviderOptions = {}) {
    this.clock =
      options.clock ??
      (() => {
        this.tick += 1;
        return DEFAULT_CLOCK_BASE_MS + this.tick * DEFAULT_CLOCK_STEP_MS;
      });
    this.idFactory = options.idFactory ?? createId;
    this.providerLabel = optionalText(options.provider) ?? "in-memory";
    this.artifactSink = options.artifactSink ?? createInMemoryBrowserArtifactSink();
    this.governance = options.governance ?? {};
    this.contentScreen = resolveBrowserContentScreen(this.governance);
    this.pages = options.pages ?? {};
  }

  /** A sequenced emitter bound to one session, handed to the governed-session guards. */
  private emitFor(state: SessionState): BrowserEmit {
    return (kind, data, extra) => this.emit(state, kind, data, extra);
  }

  async openSession(input: OpenBrowserSessionInput): Promise<BrowserSession> {
    if (input?.agentRef?.id === undefined || String(input.agentRef.id).trim().length === 0) {
      throw new AgentBrowserError("invalid_input", "openSession requires an agentRef with an id.");
    }
    const sessionId = optionalText(input.sessionId) ?? this.idFactory("brsess");
    if (this.sessions.has(sessionId)) {
      throw new AgentBrowserError("session_already_exists", `Browser session ${sessionId} already exists.`, { sessionId });
    }
    const task = optionalText(input.task);
    const state: SessionState = {
      id: sessionId,
      agentRef: input.agentRef,
      provider: this.providerLabel,
      ...(task !== undefined ? { task } : {}),
      openedAt: this.iso(),
      status: "open",
      sequence: 0,
      counts: emptySessionCounts(),
      events: [],
      flaggedOrigins: new Set<string>(),
      takeoverReceipts: [],
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
    };
    this.sessions.set(sessionId, state);
    this.emit(state, "session.opened", jsonData({
      agentProcessId: input.agentRef.id,
      agentId: input.agentRef.agentId,
      agentName: input.agentRef.agentName,
      task,
      metadata: input.metadata
    }));
    return this.snapshot(state);
  }

  async navigate(sessionId: string, input: BrowserNavigateInput): Promise<BrowserNavigation> {
    const state = this.requireOpenSession(sessionId);
    assertObservationNotSuspended(state, "navigate", this.emitFor(state));
    const url = requiredText(input.url, "url");
    const base = classifyBrowserNavigateRisk(url, this.governance);
    // Escalate a navigation to a previously injection-flagged origin (fail-closed, distinct reason).
    const escalation = originEscalationReasons(state, url);
    const reasons = [...base.reasons, ...escalation];
    const risky = base.risky || escalation.length > 0;
    const gate = await evaluateBrowserGate({ governance: this.governance, emit: this.emitFor(state) }, state, { sessionId, agentRef: state.agentRef, operation: "navigate", reasons, url }, risky, url);
    if (!gate.allowed) {
      return cleanObject({ sessionId, url, outcome: "blocked", currentUrl: state.currentUrl, approval: gate.approval, event: gate.requiredEvent }) as BrowserNavigation;
    }
    state.currentUrl = url;
    state.counts.navigations += 1;
    const event = this.emit(state, "navigate", jsonData({ url, reason: optionalText(input.reason), metadata: input.metadata }), { url });
    return cleanObject({ sessionId, url, outcome: "ok", currentUrl: url, approval: gate.approval, event }) as BrowserNavigation;
  }

  async act(sessionId: string, input: BrowserActInput): Promise<BrowserActionResult> {
    const state = this.requireOpenSession(sessionId);
    assertObservationNotSuspended(state, "act", this.emitFor(state));
    const action = this.requireActionKind(input.action);
    const base = classifyBrowserActRisk(
      { action, ...(input.sensitive !== undefined ? { sensitive: input.sensitive } : {}) },
      this.governance
    );
    // Escalate an act on a previously injection-flagged origin (fail-closed, distinct reason).
    const escalation = originEscalationReasons(state, state.currentUrl);
    const reasons = [...base.reasons, ...escalation];
    const risky = base.risky || escalation.length > 0;
    const gate = await evaluateBrowserGate({ governance: this.governance, emit: this.emitFor(state) }, state, { sessionId, agentRef: state.agentRef, operation: "act", reasons, action, ...(state.currentUrl !== undefined ? { url: state.currentUrl } : {}) }, risky, state.currentUrl);
    if (!gate.allowed) {
      return cleanObject({ sessionId, action, outcome: "blocked", url: state.currentUrl, approval: gate.approval, event: gate.requiredEvent }) as BrowserActionResult;
    }
    state.counts.actions += 1;
    const readText = action === "read" ? this.pageFor(state.currentUrl).text : undefined;
    const event = this.emit(state, "action", jsonData({
      action,
      selector: optionalText(input.selector),
      // Never log raw typed text (it may be sensitive); log its length for the audit.
      textLength: action === "type" && typeof input.text === "string" ? input.text.length : undefined,
      direction: action === "scroll" ? optionalText(input.direction) : undefined,
      reason: optionalText(input.reason),
      metadata: input.metadata
    }), state.currentUrl !== undefined ? { url: state.currentUrl } : undefined);
    return cleanObject({ sessionId, action, outcome: "ok", url: state.currentUrl, readText, approval: gate.approval, event }) as BrowserActionResult;
  }

  async screenshot(sessionId: string, options: BrowserScreenshotOptions = {}): Promise<BrowserScreenshot> {
    const state = this.requireOpenSession(sessionId);
    assertObservationNotSuspended(state, "screenshot", this.emitFor(state));
    const url = state.currentUrl;
    const ordinal = state.counts.screenshots + 1;
    const bytes = deterministicScreenshotBytes(url ?? "about:blank", ordinal);
    const ref = await this.artifactSink.put(bytes, {
      kind: "image",
      mediaType: "image/png",
      ...(optionalText(options.label) !== undefined ? { label: optionalText(options.label)! } : {}),
      metadata: this.captureProvenance(state, url, { fixture: true, fullPage: options.fullPage ?? false, ...options.metadata })
    });
    state.counts.screenshots = ordinal;
    const event = this.emit(state, "screenshot", jsonData({
      artifactId: ref.id,
      sha256: ref.sha256,
      sizeBytes: ref.sizeBytes,
      url
    }), { ...(url !== undefined ? { url } : {}), artifactRef: ref });
    return cleanObject({ sessionId, url, artifactRef: ref, event }) as BrowserScreenshot;
  }

  async readDom(sessionId: string, options: BrowserReadDomOptions = {}): Promise<BrowserDomRead> {
    const state = this.requireOpenSession(sessionId);
    assertObservationNotSuspended(state, "readDom", this.emitFor(state));
    const url = state.currentUrl;
    const page = this.pageFor(url);
    const selector = optionalText(options.selector);
    const ref = await this.artifactSink.put(page.html, {
      kind: "snapshot",
      mediaType: "text/html",
      ...(optionalText(options.label) !== undefined ? { label: optionalText(options.label)! } : {}),
      metadata: this.captureProvenance(state, url, { ...(selector !== undefined ? { selector } : {}), title: page.title, ...options.metadata })
    });
    state.counts.domReads += 1;
    const event = this.emit(state, "dom.read", jsonData({
      artifactId: ref.id,
      sha256: ref.sha256,
      sizeBytes: ref.sizeBytes,
      url,
      selector,
      textLength: page.text.length
    }), { ...(url !== undefined ? { url } : {}), artifactRef: ref });
    // Screen the observed content: a flag emits `content.flagged` and escalates this origin's next action
    // (reading is NOT blocked — the capture is returned, the escalation applies to the next governed op).
    const flagged: readonly BrowserContentFlag[] = screenObservedContent(state, page.text, this.contentScreen, this.emitFor(state));
    return cleanObject({ sessionId, url, artifactRef: ref, text: page.text, ...(flagged.length > 0 ? { flagged } : {}), event }) as BrowserDomRead;
  }

  async startTakeover(sessionId: string, input: BrowserTakeoverStartInput): Promise<BrowserTakeoverState> {
    const state = this.requireOpenSession(sessionId);
    return beginTakeover(state, input, this.emitFor(state), () => this.iso());
  }

  async endTakeover(sessionId: string, input: BrowserTakeoverEndInput = {}): Promise<BrowserTakeoverReceipt> {
    const state = this.requireOpenSession(sessionId);
    return finishTakeover(state, input, this.emitFor(state), () => this.iso());
  }

  async closeSession(sessionId: string, options: CloseBrowserSessionOptions = {}): Promise<GroundTruthReceipt> {
    const state = this.requireSession(sessionId);
    if (state.status === "closed") {
      throw new AgentBrowserError("session_already_closed", `Browser session ${sessionId} is already closed.`, { sessionId });
    }
    const reason = optionalText(options.reason);
    const summary = this.summarize(state);
    const receipt = buildBrowserCloseReceipt({
      sessionId,
      agentRef: state.agentRef,
      summary,
      generatedAt: this.iso(),
      ...(reason !== undefined ? { reason } : {}),
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
      idFactory: this.idFactory
    });
    state.status = "closed";
    state.closedAt = this.iso();
    state.closeReceipt = receipt;
    this.emit(state, "session.closed", jsonData({
      receiptId: receipt.id,
      status: receipt.status,
      navigations: summary.navigations,
      actions: summary.actions,
      screenshots: summary.screenshots,
      domReads: summary.domReads,
      approvalsRequired: summary.approvalsRequired,
      approvalsGranted: summary.approvalsGranted,
      approvalsBlocked: summary.approvalsBlocked,
      errors: summary.errors,
      reason
    }));
    return receipt;
  }

  async getSession(sessionId: string): Promise<BrowserSession> {
    return this.snapshot(this.requireSession(sessionId));
  }

  async events(sessionId?: string): Promise<readonly BrowserEvent[]> {
    if (sessionId === undefined) {
      const all: BrowserEvent[] = [];
      for (const state of this.sessions.values()) {
        all.push(...state.events);
      }
      return all;
    }
    return [...this.requireSession(sessionId).events];
  }

  // --- internals ---------------------------------------------------------

  private captureProvenance(
    state: SessionState,
    url: string | undefined,
    extra: Record<string, JsonValue | undefined>
  ): JsonObject {
    return jsonData({
      sessionId: state.id,
      agentProcessId: state.agentRef.id,
      agentId: state.agentRef.agentId,
      url,
      ...extra
    });
  }

  private pageFor(url: string | undefined): BrowserFakePage {
    return resolveFakePage(url ?? "about:blank", this.pages);
  }

  private requireActionKind(action: BrowserActionKind): BrowserActionKind {
    if (!ACTION_KINDS.has(action)) {
      throw new AgentBrowserError("invalid_input", `Browser action must be click, type, scroll, or read (got ${String(action)}).`);
    }
    return action;
  }

  private iso(): string {
    return new Date(this.clock()).toISOString();
  }

  private emit(
    state: SessionState,
    kind: BrowserEventKind,
    data: JsonObject,
    extra?: { url?: string; artifactRef?: ArtifactRef }
  ): BrowserEvent {
    const event = cleanObject({
      protocol: OMEGA_AGENT_BROWSER_EVENT_PROTOCOL,
      id: this.idFactory("brevt"),
      sessionId: state.id,
      kind,
      sequence: ++state.sequence,
      timestamp: this.iso(),
      url: extra?.url,
      artifactRef: extra?.artifactRef,
      data
    }) as BrowserEvent;
    state.events.push(event);
    return event;
  }

  private requireSession(sessionId: string): SessionState {
    const state = this.sessions.get(requiredText(sessionId, "sessionId"));
    if (state === undefined) {
      throw new AgentBrowserError("session_not_found", `Browser session ${sessionId} does not exist.`, { sessionId });
    }
    return state;
  }

  private requireOpenSession(sessionId: string): SessionState {
    const state = this.requireSession(sessionId);
    if (state.status !== "open") {
      throw new AgentBrowserError("session_not_open", `Browser session ${sessionId} is ${state.status}, not open.`, { sessionId, status: state.status });
    }
    return state;
  }

  private summarize(state: SessionState): BrowserSessionSummary {
    return { ...state.counts };
  }

  private snapshot(state: SessionState): BrowserSession {
    return cleanObject({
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
      events: [...state.events],
      metadata: state.metadata
    }) as BrowserSession;
  }
}
