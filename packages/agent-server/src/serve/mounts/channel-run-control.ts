import {
  runCancelledReplyText, runEmergencyStoppedText, runHeldWhileStoppedText, runResumedText, runStoppedText, studioRunControlActor,
  type RunControlActor, type RunControlRecord, type StudioRunControl
} from "@omega/studio-protocol";
import type { StudioClient } from "@omega/studio-protocol/client";

/** The deployment stop as Studio's `StudioDeploymentStop.state()` reports it. */
export interface ChannelStopState { readonly at: string; readonly by: string; readonly reason?: string; readonly cancelInFlight: boolean }

/**
 * Where a channel learns about deployment stop, emergency stop and resume in process (Studio's `StudioDeploymentStop`). Every
 * member is optional: without `onControl` a channel finds a resume by its stop hold's 5 second check; without an actor (no
 * `lastControl` stop record and no `state`) a new message while stopped keeps the 503 answer.
 */
export interface ChannelRunControlSource {
  /** Called once after every applied stop, emergency stop and resume; returns the function that unsubscribes. */
  onControl?(listener: (record: RunControlRecord) => void): () => void;
  /** The last applied deployment control record of this process. */
  lastControl?(): RunControlRecord | undefined;
  state?(): { readonly stopped: ChannelStopState | null };
}

type Callable = (...args: never[]) => unknown;
/** The channel control source of a Studio deployment stop; members it does not have are left out. */
export function channelRunControlSource(stop: { state(): { readonly stopped: ChannelStopState | null } }): ChannelRunControlSource {
  const members = stop as unknown as { readonly onControl?: unknown; readonly lastControl?: unknown };
  const onControl = typeof members.onControl === "function" ? members.onControl as Callable : undefined;
  const lastControl = typeof members.lastControl === "function" ? members.lastControl as Callable : undefined;
  return {
    state: () => stop.state(),
    ...(onControl === undefined ? {} : { onControl: (listener: (record: RunControlRecord) => void) => onControl.call(stop, listener as never) as () => void }),
    ...(lastControl === undefined ? {} : { lastControl: () => lastControl.call(stop) as RunControlRecord | undefined })
  };
}

const own = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
const CONTROL_ACTIONS: ReadonlySet<string> = new Set(["stop", "pause", "resume", "cancel"]);
const ACTOR_KINDS: ReadonlySet<string> = new Set(["user", "operator", "agent", "system"]);

/** The actor of untrusted data, when it has a kind and a display; undefined otherwise. */
export function channelControlActor(value: unknown): RunControlActor | undefined {
  const kind = own(value, "kind"), display = own(value, "display");
  if (typeof kind !== "string" || !ACTOR_KINDS.has(kind) || typeof display !== "string" || display.trim() === "") return undefined;
  return { kind: kind as RunControlActor["kind"], display };
}

/** The `control` a joined run view carries (the last control action on the run), read as own fields; undefined when absent or malformed. */
export function channelRunControl(view: unknown): StudioRunControl | undefined {
  const control = own(view, "control"), action = own(control, "action"), at = own(control, "at"), reason = own(control, "reason");
  const actor = channelControlActor(own(control, "actor"));
  if (typeof action !== "string" || !CONTROL_ACTIONS.has(action) || actor === undefined || typeof at !== "string") return undefined;
  return { action: action as StudioRunControl["action"], actor, at, ...(typeof reason === "string" && reason !== "" ? { reason } : {}) };
}

/** A cancelled run's reply when its view names who stopped it; undefined otherwise, so the caller keeps its own text. */
export function channelCancelledText(status: unknown, control: StudioRunControl | undefined): string | undefined {
  return status === "cancelled" && control !== undefined && (control.action === "cancel" || control.action === "stop")
    ? runCancelledReplyText(control.actor) : undefined;
}

export interface ChannelRunControlOptions<T> {
  readonly source?: ChannelRunControlSource | undefined;
  /** The channel's stop gate (Studio's deployment stop). */
  readonly stopped: () => boolean;
  /** Posts one notice in a conversation. A rejection is logged as one line. */
  readonly post: (target: T, text: string) => Promise<unknown>;
  /** Runs the held admissions at once (the stop hold's recheck); called after the resume notices were posted. */
  readonly resumed?: () => void;
  /** The channel's name in the log line. */
  readonly channel: string;
}

/** What one channel installation tells its conversations about a deployment stop, an emergency stop and a resume. */
export interface ChannelRunControl<T> {
  /** True while stopped with a known stop actor: a new message is admitted, held and answered once with the held text. */
  holding(): boolean;
  /** The actor of the stop in effect, from its control record or else from the stop state; undefined when not stopped. */
  stopActor(): RunControlActor | undefined;
  /** A conversation has work queued or running; returns the function that ends it. */
  begin(key: string, target: T): () => void;
  /** The conversation's turn runs `runId` (an emergency stop that cancels it gets the emergency text there). */
  running(key: string, runId: string): void;
  /** An admission of the conversation is held by the stop. */
  held(key: string, target: T): void;
  /** Answers a message that arrived while stopped, once per conversation per stop. */
  heldReply(key: string, target: T): void;
  /** The stop hold found the resume (fallback without `onControl`). */
  resumedByCheck(): void;
  settled(): Promise<void>;
  close(): void;
}

const recordId = (record: RunControlRecord) => JSON.stringify([record.scope, record.target, record.action, record.at, record.version ?? null]);

/**
 * One installation's run-control notices. A stop or emergency stop record posts once in each conversation with work queued, running
 * or held: the emergency text where the running reply was cancelled (its run is in the record's `affected`, or the record lists none),
 * the stop text elsewhere. A message that arrives while stopped gets the held text once per conversation. A resume posts the resumed
 * text once in each conversation that was told about the stop or held, then re-drives the held admissions. Each record is handled once.
 */
export function createChannelRunControl<T>(options: ChannelRunControlOptions<T>): ChannelRunControl<T> {
  const { source } = options;
  const work = new Map<string, { target: T; count: number; runs: Set<string> }>();
  const heldKeys = new Map<string, T>(), told = new Map<string, T>(), toldHeld = new Map<string, T>();
  const seen = new Set<string>(), jobs = new Set<Promise<void>>();
  let closed = false;
  const send = (target: T, text: string): Promise<void> => {
    let job: Promise<void>;
    try { job = Promise.resolve(options.post(target, text)).then(() => undefined); } catch (error) { job = Promise.reject(error); }
    const tracked: Promise<void> = job.catch(() => { try { process.stderr.write(`omega serve: ${options.channel} run-control notice failed\n`); } catch { /* best effort */ } })
      .finally(() => { jobs.delete(tracked); });
    jobs.add(tracked);
    return tracked;
  };
  const stopActor = (): RunControlActor | undefined => {
    const stopped = source?.state?.().stopped ?? null, last = source?.lastControl?.();
    const lastStop = last !== undefined && (last.action === "stop" || last.action === "emergency_stop") ? last : undefined;
    if (lastStop !== undefined && (stopped !== null || source?.state === undefined)) return channelControlActor(lastStop.actor) ?? lastStop.actor;
    return stopped === null ? undefined : studioRunControlActor(stopped.by);
  };
  const resume = (actor: RunControlActor | undefined) => {
    const targets = new Map<string, T>([...told, ...toldHeld, ...heldKeys]);
    told.clear(); toldHeld.clear();
    const posts = actor === undefined ? [] : [...targets.values()].map(target => send(target, runResumedText(actor)));
    void Promise.allSettled(posts).then(() => { if (!closed) { try { options.resumed?.(); } catch { /* the stop hold check runs it later */ } } });
  };
  const listener = (record: RunControlRecord) => {
    try {
      if (closed || own(record, "result") === undefined || record.result.status !== "applied") return;
      const id = recordId(record);
      if (seen.has(id)) return;
      seen.add(id); if (seen.size > 64) seen.delete(seen.values().next().value!);
      const actor = channelControlActor(record.actor) ?? record.actor;
      if (record.action === "resume") { resume(actor); return; }
      if (record.action !== "stop" && record.action !== "emergency_stop") return;
      const affected = new Set((record.result.affected ?? []).map(row => row.runId));
      const keys = new Set([...work.keys(), ...heldKeys.keys()]);
      for (const key of keys) {
        const entry = work.get(key), target = entry?.target ?? heldKeys.get(key)!;
        const cancelled = record.action === "emergency_stop" && entry !== undefined && entry.runs.size > 0 &&
          (affected.size === 0 || [...entry.runs].some(runId => affected.has(runId)));
        if (told.has(key) && !cancelled) continue;
        told.set(key, target);
        void send(target, cancelled ? runEmergencyStoppedText(actor, record.reason) : runStoppedText(actor, record.reason));
      }
    } catch { /* a malformed record posts nothing */ }
  };
  let unsubscribe: (() => void) | undefined;
  try { const off = source?.onControl?.(listener); unsubscribe = typeof off === "function" ? off : undefined; } catch { unsubscribe = undefined; }
  return {
    holding: () => source !== undefined && options.stopped() && stopActor() !== undefined,
    stopActor,
    begin(key, target) {
      heldKeys.delete(key);
      const entry = work.get(key) ?? { target, count: 0, runs: new Set<string>() };
      entry.count += 1; entry.target = target; work.set(key, entry);
      let ended = false;
      return () => {
        if (ended) return; ended = true;
        const current = work.get(key);
        if (current === undefined) return;
        current.count -= 1;
        if (current.count <= 0) work.delete(key);
      };
    },
    running(key, runId) { work.get(key)?.runs.add(runId); },
    held(key, target) { if (!closed) heldKeys.set(key, target); },
    heldReply(key, target) {
      if (closed || toldHeld.has(key) || !options.stopped()) return;
      const actor = stopActor();
      if (actor === undefined) return;
      toldHeld.set(key, target);
      void send(target, runHeldWhileStoppedText(actor));
    },
    resumedByCheck() {
      if (closed || (told.size === 0 && toldHeld.size === 0)) return;
      // Without a resume record the stop hold's check found the resume: the record's actor when this process has it, else none is named.
      const last = source?.lastControl?.();
      resume(last !== undefined && last.action === "resume" && !seen.has(recordId(last)) ? channelControlActor(last.actor) ?? last.actor : undefined);
    },
    settled: async () => { while (jobs.size > 0) await Promise.allSettled([...jobs]); },
    close() { closed = true; try { unsubscribe?.(); } catch { /* best effort */ } work.clear(); heldKeys.clear(); told.clear(); toldHeld.clear(); }
  };
}

/**
 * Reads the run's `tasks` frames beside a join and calls `onStep` with the node id of each step that starts (the agent or tool step
 * the run is in). Best effort: a refused or lost stream reports nothing, and `finish` does not throw.
 */
export function openRunSteps(client: Pick<StudioClient, "streamRunModes">, runId: string, signal: AbortSignal, onStep: (step: string) => void): { finish(): Promise<void> } {
  const controller = new AbortController(), onAbort = () => controller.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  let stream: { readonly done: Promise<void>; close(): void } | undefined;
  try {
    stream = client.streamRunModes(runId, ["tasks"], {
      signal: AbortSignal.any([signal, controller.signal]),
      onFrame: frame => {
        if (frame.event !== "tasks") return;
        let data: unknown;
        try { data = JSON.parse(frame.data); } catch { return; }
        const inner = own(data, "data");
        const nodeId = own(data, "nodeId") ?? own(inner, "nodeId"), phase = own(data, "phase") ?? own(inner, "phase");
        if (typeof nodeId === "string" && nodeId.trim() !== "" && phase === "started") { try { onStep(nodeId); } catch { /* a step does not fail the run */ } }
      },
      onReconnect: attempt => { if (attempt > 2) controller.abort(); }
    }, false);
    stream.done.catch(() => undefined);
  } catch { stream = undefined; }
  return {
    async finish() {
      signal.removeEventListener("abort", onAbort);
      controller.abort();
      try { stream?.close(); } catch { /* already closed */ }
      try { await stream?.done; } catch { /* no steps */ }
    }
  };
}

/**
 * A run-control text as plain text for a channel that renders markup in a message (Teams): `&`, `<` and `>` are written as
 * entities, so an actor display or a reason cannot mention (`<at>`, `<!channel>`, `<@U…>`) or link (`<url|text>`). Slack's own
 * posts escape the same three characters; Telegram's run-control replies are sent with no parse mode.
 */
export function channelPlainText(text: string): string {
  return text.split("&").join("&amp;").split("<").join("&lt;").split(">").join("&gt;");
}
