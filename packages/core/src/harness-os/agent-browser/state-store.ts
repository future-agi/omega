/**
 * Durable recording + rehydrate for the agent-browser OS plane.
 *
 * The {@link BrowserSessionProvider} contract (see `./provider.ts`) is deliberately
 * provider-neutral and holds no store: the reference in-memory provider drives fake
 * pages entirely in process. This module is the seam that makes a browsing session
 * KILL-SURVIVABLE and INSPECTABLE, mirroring `../realtime/state-store.ts`:
 *
 *  - {@link AgentBrowserStateStore} is the synchronous append/reload JSONL seam. Each
 *    row is one emitted {@link BrowserEvent} plus the post-event {@link BrowserSession}
 *    snapshot, so boot rehydrates exact session state without reverse engineering it
 *    from lossy event summaries. Discipline (atomic append, tolerant torn-line load,
 *    fail-closed corrupt-row refusal) matches the realtime store byte-for-byte.
 *  - {@link createRecordingBrowserSessionProvider} WRAPS any provider (the frozen
 *    reference provider takes no store, so recording lives in a decorator, not inside
 *    it): every mutation is delegated to the inner provider, the newly emitted events
 *    are appended to the store, and a durable projection is kept so READS
 *    (`getSession`/`events`) survive a process kill. On construction it loads the
 *    store and rehydrates that projection - a session driven, then killed, is still
 *    fully inspectable after reboot. Governance stays fail-closed (the decorator adds
 *    no bypass): a blocked navigate/act is recorded as its `approval.required` event,
 *    never a silent side effect.
 *
 * A session that was never recorded is absent after rehydrate (never fabricated).
 * Continuing to DRIVE a rehydrated session requires a provider that rehydrates its own
 * live state; the read surface this module guarantees is inspection, which is what the
 * `/os/browser` routes render.
 *
 * @module harness-os/agent-browser/state-store
 */

import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { GroundTruthReceipt } from "../../harness-os-contracts.js";
import { appendJsonlSync, readJsonlSync } from "../runtime/persistence.js";
import { OMEGA_AGENT_BROWSER_EVENT_PROTOCOL, OMEGA_AGENT_BROWSER_PROVIDER_PROTOCOL } from "./constants.js";
import { AgentBrowserError } from "./errors.js";
import type {
  BrowserActInput,
  BrowserNavigateInput,
  BrowserReadDomOptions,
  BrowserScreenshotOptions,
  BrowserSessionProvider,
  BrowserSessionEventSubscriber,
  BrowserTakeoverEndInput,
  BrowserTakeoverStartInput,
  CloseBrowserSessionOptions,
  OpenBrowserSessionInput
} from "./provider.js";
import type {
  BrowserActionResult,
  BrowserDomRead,
  BrowserEvent,
  BrowserEventKind,
  BrowserNavigation,
  BrowserScreenshot,
  BrowserSession,
  BrowserTakeoverReceipt,
  BrowserTakeoverState
} from "./types.js";

/** /vN protocol constant for a persisted agent-browser state-store row. */
export const OMEGA_AGENT_BROWSER_STATE_RECORD_PROTOCOL = "omega-agent-browser-state/v0" as const;

/** Default JSONL file name under the agent-browser state root. */
export const AGENT_BROWSER_STATE_FILE = "sessions.jsonl";

/**
 * One durable agent-browser state-store row. Stores the emitted event plus the
 * post-event session snapshot (which already carries the full event log), so the
 * highest-sequence row per session is the complete rehydrated session.
 */
export interface AgentBrowserStateRecord {
  readonly protocol: typeof OMEGA_AGENT_BROWSER_STATE_RECORD_PROTOCOL;
  readonly event: BrowserEvent;
  readonly session: BrowserSession;
  readonly recordedAt: string;
}

/** Synchronous append/reload state-store seam for local durable agent-browser sessions. */
export interface AgentBrowserStateStore {
  load(): readonly AgentBrowserStateRecord[];
  append(record: AgentBrowserStateRecord): void;
  close?(): void; assertWritable?(): void; // Optional fail-stop fence; reads remain available.
}

export interface AgentBrowserJsonlStateStoreOptions {
  /** Directory owned by the agent-browser layer. Ignored when `filePath` is provided. */
  readonly rootDir?: string;
  /** Explicit JSONL file path. Defaults to `<rootDir>/sessions.jsonl`. */
  readonly filePath?: string;
}

/** Create a local append-only JSONL agent-browser state store. */
export function createAgentBrowserJsonlStateStore(
  options: AgentBrowserJsonlStateStoreOptions
): AgentBrowserStateStore {
  const filePath = resolveJsonlFile(options); const appendLatch = createJsonlAppendLatch();
  return {
    assertWritable: () => appendLatch.assertWritable(), load(): readonly AgentBrowserStateRecord[] {
      const rows = readJsonlSync<unknown>(filePath).records;
      return rows.map((row, index) => parseStateRecord(row, filePath, index));
    },
    append(record: AgentBrowserStateRecord): void {
      appendLatch.assertWritable(); assertStateRecord(record, filePath, "append");
      appendLatch.run(() => appendJsonlSync(filePath, record));
    }
  };
}

/** Options for {@link createRecordingBrowserSessionProvider}. */
export interface RecordingBrowserSessionProviderOptions {
  /** The governed provider whose mutations are recorded (the reference in-memory provider or a vendor adapter). */
  readonly inner: BrowserSessionProvider;
  /** The durable store. Sessions/events are rehydrated from it on construction and appended to on every mutation. */
  readonly stateStore: AgentBrowserStateStore;
}

/**
 * Wrap a {@link BrowserSessionProvider} so every driven session is durably recorded
 * and reads are served from a kill-survivable projection.
 *
 * Mutations delegate to `inner` (preserving its results, its governance gate, and its
 * structural errors), then the newly emitted events are appended to the store and the
 * projection is updated. `getSession`/`events` read from the projection, which is
 * rehydrated from the store on construction - so a session driven before a crash is
 * still inspectable after reboot. Nothing here relaxes governance: a blocked operation
 * emits (and this decorator records) its `approval.required` event and no side effect.
 */
export function createRecordingBrowserSessionProvider(
  options: RecordingBrowserSessionProviderOptions
): BrowserSessionProvider {
  const { inner, stateStore } = options;
  /** sessionId -> latest full snapshot (the read source, live + post-rehydrate). */
  const projection = new Map<string, BrowserSession>();
  /** sessionId -> highest event sequence already appended to the store. */
  const recordedSeq = new Map<string, number>();
  /** Sessions whose latest snapshot is not yet fully persisted. */
  const dirtySessions = new Set<string>();
  /** Append calls that threw after their durable outcome became indeterminate. */
  const uncertainAppends = new Map<string, AgentBrowserStateRecord>();
  /** Native-feed publications waiting for their matching record to become durable. */
  const pendingPublications = new Map<
    string,
    Map<number, { readonly event: BrowserEvent; readonly snapshot: BrowserSession }>
  >();
  const eventSubscribers = new Set<BrowserSessionEventSubscriber>();
  const hasNativeEventFeed = inner.subscribeEvents !== undefined;
  /** Explicit provider operations are one durability transaction at a time. */
  let operationTail: Promise<void> = Promise.resolve();

  const serializeOperation = async <Result>(operation: () => Promise<Result>): Promise<Result> => {
    const prior = operationTail;
    let release!: () => void;
    operationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prior;
    try {
      return await operation();
    } finally {
      release();
    }
  };

  const assertSnapshotContinuation = (previous: BrowserSession, next: BrowserSession): void => {
    if (
      previous.id !== next.id ||
      previous.protocol !== next.protocol ||
      previous.provider !== next.provider ||
      previous.openedAt !== next.openedAt ||
      !isDeepStrictEqual(previous.agentRef, next.agentRef)
    ) {
      throw new AgentBrowserError("invalid_input", `Browser session ${next.id} changed immutable identity.`, {
        sessionId: next.id
      });
    }
    if (next.events.length < previous.events.length) {
      throw new AgentBrowserError("invalid_input", `Browser session ${next.id} regressed its durable event history.`, {
        sessionId: next.id,
        previousEvents: previous.events.length,
        nextEvents: next.events.length
      });
    }
    for (let index = 0; index < previous.events.length; index += 1) {
      if (!isDeepStrictEqual(previous.events[index], next.events[index])) {
        throw new AgentBrowserError("invalid_input", `Browser session ${next.id} changed durable event ${index + 1}.`, {
          sessionId: next.id,
          sequence: index + 1
        });
      }
    }
    if (previous.status !== "open" && next.status !== previous.status) {
      throw new AgentBrowserError("invalid_input", `Browser session ${next.id} regressed from terminal status ${previous.status}.`, {
        sessionId: next.id,
        previousStatus: previous.status,
        nextStatus: next.status
      });
    }
    for (const key of Object.keys(previous.summary) as Array<keyof BrowserSession["summary"]>) {
      if (next.summary[key] < previous.summary[key]) {
        throw new AgentBrowserError("invalid_input", `Browser session ${next.id} regressed summary counter ${key}.`, {
          sessionId: next.id,
          counter: key,
          previous: previous.summary[key],
          next: next.summary[key]
        });
      }
    }
  };

  // Rehydrate only a contiguous, prefix-preserving record chain per session.
  for (const record of stateStore.load()) {
    const id = record.event.sessionId;
    const prior = projection.get(id);
    const expectedSequence = (recordedSeq.get(id) ?? 0) + 1;
    if (record.event.sequence !== expectedSequence) {
      throw new AgentBrowserError("invalid_input", `Durable browser session ${id} has a non-contiguous record sequence.`, {
        sessionId: id,
        expectedSequence,
        actualSequence: record.event.sequence
      });
    }
    if (prior !== undefined) assertSnapshotContinuation(prior, record.session);
    projection.set(id, record.session);
    recordedSeq.set(id, record.event.sequence);
  }

  const publishPendingEvents = (sessionId: string, throughSequence: number): void => {
    const pending = pendingPublications.get(sessionId);
    if (pending === undefined) {
      return;
    }
    for (const [sequence, publication] of [...pending.entries()].sort(([left], [right]) => left - right)) {
      if (sequence > throughSequence) {
        continue;
      }
      pending.delete(sequence);
      for (const subscriber of [...eventSubscribers]) {
        try {
          subscriber(publication.event, publication.snapshot);
        } catch {
          // Read-side subscribers cannot invalidate an already durable browser event.
        }
      }
    }
    if (pending.size === 0) {
      pendingPublications.delete(sessionId);
    }
  };

  const reconcileUncertainAppend = (sessionId: string): void => {
    const uncertain = uncertainAppends.get(sessionId);
    if (uncertain === undefined) {
      return;
    }
    const matchingSequence = stateStore
      .load()
      .filter(
        (record) =>
          record.event.sessionId === sessionId && record.event.sequence === uncertain.event.sequence
      );
    const conflicting = matchingSequence.find((record) => !isDeepStrictEqual(record, uncertain));
    if (conflicting !== undefined) {
      throw new AgentBrowserError(
        "invalid_input",
        `Conflicting durable browser records reuse sequence ${uncertain.event.sequence} for session ${sessionId}.`,
        { sessionId, sequence: uncertain.event.sequence }
      );
    }
    const committed = matchingSequence.at(-1);
    if (committed !== undefined) {
      if (matchingSequence.length !== 1) {
        throw new AgentBrowserError(
          "invalid_input",
          `Duplicate durable browser records reuse sequence ${uncertain.event.sequence} for session ${sessionId}.`,
          { sessionId, sequence: uncertain.event.sequence }
        );
      }
      const current = projection.get(sessionId);
      if (current !== undefined) assertSnapshotContinuation(current, committed.session);
      recordedSeq.set(sessionId, Math.max(recordedSeq.get(sessionId) ?? 0, committed.event.sequence));
      projection.set(sessionId, committed.session);
      publishPendingEvents(sessionId, committed.event.sequence);
    }
    uncertainAppends.delete(sessionId);
  };

  /** Append every unrecorded event from one complete snapshot and refresh the durable read projection. */
  const recordSnapshot = (snapshot: BrowserSession): BrowserSession => {
    stateStore.assertWritable?.(); const sessionId = snapshot.id;
    dirtySessions.add(sessionId);
    reconcileUncertainAppend(sessionId);
    const current = projection.get(sessionId);
    if (current !== undefined) assertSnapshotContinuation(current, snapshot);
    const from = recordedSeq.get(sessionId) ?? 0;
    let highest = from;
    for (const event of snapshot.events) {
      if (event.sequence <= from) {
        continue;
      }
      const record: AgentBrowserStateRecord = {
        protocol: OMEGA_AGENT_BROWSER_STATE_RECORD_PROTOCOL,
        event,
        session: snapshot,
        recordedAt: event.timestamp
      };
      try {
        stateStore.append(record);
      } catch (error) {
        uncertainAppends.set(sessionId, record);
        throw error;
      }
      highest = Math.max(highest, event.sequence);
      // Advance after each successful append so a later append failure can retry without duplicating the prefix.
      recordedSeq.set(sessionId, highest);
      publishPendingEvents(sessionId, highest);
    }
    recordedSeq.set(sessionId, highest);
    projection.set(sessionId, snapshot);
    dirtySessions.delete(sessionId);
    publishPendingEvents(sessionId, highest);
    return snapshot;
  };

  /** Read the inner snapshot, append its unrecorded events, and refresh the projection. */
  const recordFrom = async (sessionId: string): Promise<BrowserSession> => {
    const snapshot = await inner.getSession(sessionId);
    if (snapshot.id !== sessionId) {
      throw new AgentBrowserError("invalid_input", "A browser provider returned a mismatched session snapshot.", {
        requestedSessionId: sessionId,
        snapshotSessionId: snapshot.id
      });
    }
    return recordSnapshot(snapshot);
  };

  /** Resolve every failed live append before allowing another inner-provider side effect. */
  const flushDirtySessions = async (): Promise<void> => {
    while (dirtySessions.size > 0) {
      for (const sessionId of [...dirtySessions]) {
        await recordFrom(sessionId);
      }
    }
  };

  const delegateMutation = async <Result>(sessionId: string, mutate: () => Promise<Result>, assertCapability?: () => void): Promise<Result> => {
    return serializeOperation(async () => {
      stateStore.assertWritable?.(); assertCapability?.(); await flushDirtySessions();
      if (!projection.has(sessionId)) {
        throw new AgentBrowserError("session_not_found", `Browser session ${sessionId} does not exist.`, { sessionId });
      }
      let result: Result;
      try {
        result = await mutate();
      } catch (error) {
        // The provider may have committed a remote side effect before throwing. Reconcile before any later drive.
        dirtySessions.add(sessionId);
        throw error;
      }
      dirtySessions.add(sessionId);
      await recordFrom(sessionId);
      return result;
    });
  };

  // Live takeovers emit navigation/focus/click events from CDP callbacks, outside a BrowserSessionProvider
  // mutation. Persist those events synchronously with emission. A storage failure is retried (and surfaced) by
  // the next explicit operation instead of throwing through Chromium's callback stack.
  const ingestLiveEvent: BrowserSessionEventSubscriber = (event, snapshot): void => {
    dirtySessions.add(event.sessionId);
    try { stateStore.assertWritable?.();
      if (snapshot.id !== event.sessionId) {
        throw new AgentBrowserError("invalid_input", "A browser event subscription returned a mismatched session snapshot.", {
          eventSessionId: event.sessionId,
          snapshotSessionId: snapshot.id
        });
      }
      const snapshotEvent = snapshot.events[event.sequence - 1];
      if (!isDeepStrictEqual(event, snapshotEvent)) {
        throw new AgentBrowserError(
          "invalid_input",
          "A browser event subscription returned an event that does not match its session snapshot.",
          { eventSessionId: event.sessionId, eventSequence: event.sequence }
        );
      }
      if (event.sequence > (recordedSeq.get(event.sessionId) ?? 0)) {
        const pending = pendingPublications.get(event.sessionId) ?? new Map();
        const existing = pending.get(event.sequence);
        if (existing !== undefined && !isDeepStrictEqual(existing, { event, snapshot })) {
          throw new AgentBrowserError(
            "invalid_input",
            `Conflicting browser event publications reuse sequence ${event.sequence} for session ${event.sessionId}.`,
            { sessionId: event.sessionId, sequence: event.sequence }
          );
        }
        pending.set(event.sequence, { event, snapshot });
        pendingPublications.set(event.sessionId, pending);
      }
      recordSnapshot(snapshot);
    } catch {
      // Keep the session dirty. The next read/mutation calls recordFrom and surfaces a persistent store failure.
    }
  };
  if (hasNativeEventFeed) {
    inner.subscribeEvents!(ingestLiveEvent);
  }

  const requireProjected = (sessionId: string): BrowserSession => {
    const session = projection.get(sessionId);
    if (session === undefined) {
      throw new AgentBrowserError("session_not_found", `Browser session ${sessionId} does not exist.`, { sessionId });
    }
    return session;
  };

  return {
    protocol: OMEGA_AGENT_BROWSER_PROVIDER_PROTOCOL,

    async openSession(input: OpenBrowserSessionInput): Promise<BrowserSession> {
      return serializeOperation(async () => {
        stateStore.assertWritable?.(); await flushDirtySessions();
        const session = await inner.openSession(input);
        dirtySessions.add(session.id);
        await recordFrom(session.id);
        return session;
      });
    },

    async navigate(sessionId: string, input: BrowserNavigateInput): Promise<BrowserNavigation> {
      return delegateMutation(sessionId, () => inner.navigate(sessionId, input));
    },

    async act(sessionId: string, input: BrowserActInput): Promise<BrowserActionResult> {
      return delegateMutation(sessionId, () => inner.act(sessionId, input));
    },

    async screenshot(sessionId: string, screenshotOptions?: BrowserScreenshotOptions): Promise<BrowserScreenshot> {
      return delegateMutation(sessionId, () => inner.screenshot(sessionId, screenshotOptions));
    },

    async readDom(sessionId: string, readDomOptions?: BrowserReadDomOptions): Promise<BrowserDomRead> {
      return delegateMutation(sessionId, () => inner.readDom(sessionId, readDomOptions));
    },

    async closeSession(sessionId: string, closeOptions?: CloseBrowserSessionOptions): Promise<GroundTruthReceipt> {
      return delegateMutation(sessionId, () => inner.closeSession(sessionId, closeOptions));
    },

    async startTakeover(sessionId: string, takeoverInput: BrowserTakeoverStartInput): Promise<BrowserTakeoverState> {
      return delegateMutation(sessionId, () => inner.startTakeover!(sessionId, takeoverInput), () => {
        if (inner.startTakeover === undefined) throw new AgentBrowserError("invalid_input", "The wrapped provider does not support credential takeover.", { sessionId });
        // Capability checks share the serialized, fence-first mutation entry.
      });
    },

    async endTakeover(sessionId: string, takeoverInput?: BrowserTakeoverEndInput): Promise<BrowserTakeoverReceipt> {
      return delegateMutation(sessionId, () => inner.endTakeover!(sessionId, takeoverInput), () => {
        if (inner.endTakeover === undefined) throw new AgentBrowserError("invalid_input", "The wrapped provider does not support credential takeover.", { sessionId });
        // Capability checks share the serialized, fence-first mutation entry.
      });
    },

    async getSession(sessionId: string): Promise<BrowserSession> {
      return serializeOperation(async () => {
        if (dirtySessions.has(sessionId)) {
          await recordFrom(sessionId);
        }
        return requireProjected(sessionId);
      });
    },

    async events(sessionId?: string): Promise<readonly BrowserEvent[]> {
      return serializeOperation(async () => {
        if (sessionId === undefined) {
          await flushDirtySessions();
          const all: BrowserEvent[] = [];
          for (const session of projection.values()) {
            all.push(...session.events);
          }
          return all;
        }
        if (dirtySessions.has(sessionId)) {
          await recordFrom(sessionId);
        }
        return [...requireProjected(sessionId).events];
      });
    },

    ...(hasNativeEventFeed
      ? {
          subscribeEvents(subscriber: BrowserSessionEventSubscriber): () => void {
            eventSubscribers.add(subscriber);
            return () => {
              eventSubscribers.delete(subscriber);
            };
          }
        }
      : {})
  };
}

// ---------------------------------------------------------------------------
// Validation + parsing (mirrors ../realtime/state-store.ts)
// ---------------------------------------------------------------------------

function resolveJsonlFile(options: AgentBrowserJsonlStateStoreOptions): string {
  const filePath =
    options.filePath ?? (options.rootDir !== undefined ? path.join(options.rootDir, AGENT_BROWSER_STATE_FILE) : undefined);
  if (filePath === undefined) {
    throw new AgentBrowserError("invalid_input", "Agent-browser JSONL state store requires filePath or rootDir.");
  }
  return requireNonEmptyText(filePath, "filePath");
}

function parseStateRecord(value: unknown, source: string, index: number): AgentBrowserStateRecord {
  if (!isAgentBrowserStateRecord(value)) {
    throw corruptState(source, index, "payload is not a well-formed AgentBrowserStateRecord");
  }
  return value;
}

function assertStateRecord(record: AgentBrowserStateRecord, source: string, operation: string): void {
  if (!isAgentBrowserStateRecord(record)) {
    throw new AgentBrowserError("invalid_input", `Refusing to ${operation} malformed agent-browser state in ${source}.`);
  }
}

function isAgentBrowserStateRecord(value: unknown): value is AgentBrowserStateRecord {
  if (!isRecord(value)) {
    return false;
  }
  if (
    value.protocol !== OMEGA_AGENT_BROWSER_STATE_RECORD_PROTOCOL ||
    !isBrowserEvent(value.event) ||
    !isBrowserSession(value.session) ||
    typeof value.recordedAt !== "string"
  ) {
    return false;
  }
  const event = value.event;
  const session = value.session;
  return (
    session.id === event.sessionId &&
    isDeepStrictEqual(event, session.events[event.sequence - 1])
  );
}

function isBrowserEvent(value: unknown): value is BrowserEvent {
  if (!isRecord(value)) {
    return false;
  }
  return (
    value.protocol === OMEGA_AGENT_BROWSER_EVENT_PROTOCOL &&
    typeof value.id === "string" &&
    typeof value.sessionId === "string" &&
    isBrowserEventKind(value.kind) &&
    typeof value.sequence === "number" &&
    Number.isInteger(value.sequence) &&
    value.sequence >= 1 &&
    typeof value.timestamp === "string" &&
    isRecord(value.data)
  );
}

function isBrowserSession(value: unknown): value is BrowserSession {
  if (!isRecord(value)) {
    return false;
  }
  const sessionId = value.id;
  const events = value.events;
  const agentRef = value.agentRef as Record<string, unknown> | undefined;
  return (
    value.protocol === OMEGA_AGENT_BROWSER_PROVIDER_PROTOCOL &&
    typeof sessionId === "string" &&
    isRecord(agentRef) &&
    typeof agentRef.id === "string" &&
    typeof value.provider === "string" &&
    (value.status === "open" || value.status === "closed" || value.status === "failed") &&
    typeof value.openedAt === "string" &&
    isRecord(value.summary) &&
    Array.isArray(events) &&
    events.every(
      (event, index) =>
        isBrowserEvent(event) && event.sessionId === sessionId && event.sequence === index + 1
    )
  );
}

function isBrowserEventKind(value: unknown): value is BrowserEventKind {
  return (
    value === "session.opened" ||
    value === "navigate" ||
    value === "action" ||
    value === "screenshot" ||
    value === "dom.read" ||
    value === "approval.required" ||
    value === "approval.granted" ||
    value === "content.flagged" ||
    value === "takeover.started" ||
    value === "takeover.ended" ||
    value === "observation.suspended" ||
    value === "takeover.human_action" ||
    value === "takeover.credential_masked" ||
    value === "error" ||
    value === "session.closed"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function corruptState(source: string, index: number, reason: string): AgentBrowserError {
  return new AgentBrowserError(
    "invalid_input",
    `Agent-browser state store ${source} has a corrupt row at index ${index}: ${reason}.`
  );
}

function requireNonEmptyText(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new AgentBrowserError("invalid_input", `${field} must be a non-empty string.`);
  }
  return trimmed;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { createJsonlAppendLatch } from "../runtime/jsonl-append-latch.js";
