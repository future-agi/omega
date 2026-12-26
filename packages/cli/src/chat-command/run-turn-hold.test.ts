import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  ProviderRegistry,
  traceEvent,
  type ModelStreamEvent,
  type RunOutput,
  type TraceEvent,
} from "@omega/core";
import { createChatActiveTurnActivity } from "../chat/active-turn-activity.js";
import { emptyChatActiveTurnQueueSnapshot } from "../chat/active-turn-command-queue.js";
import { holdAnswer } from "../chat/held-answer.js";
import { SCHEMA_FAILURE_REASON } from "../chat/tui/live-controller-stream-draft.js";
import * as turnRuntime from "./run-turn.js";

interface TurnTrace {
  record(event: TraceEvent): void | Promise<void>;
  list(traceId?: string): Promise<TraceEvent[]>;
  run<T>(observer: (event: TraceEvent) => void, operation: () => Promise<T>): Promise<T>;
}

// The fallback allows the tests-only revision to exercise the old runtime and capture its frames,
// rather than failing module loading because the additive trace adapter is not present yet.
function traceAdapter(sink: InMemoryTraceSink): TurnTrace {
  const create = Reflect.get(turnRuntime, "createChatCommandTurnTrace") as
    ((sink: InMemoryTraceSink) => TurnTrace) | undefined;
  return create?.(sink) ?? {
    record: (event) => sink.record(event),
    list: (id) => sink.list(id),
    run: (_observer, operation) => operation(),
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function capture(columns = 80, json = false) {
  let text = "";
  const updates: unknown[] = [];
  const io = { stdout: { isTTY: true, columns, write: (chunk: string) => { text += chunk; return true; } }, env: { NO_COLOR: "1" } };
  const active = createChatActiveTurnActivity({
    io, enabled: !json, turn: 1, model: "held-fixture", maxAttempts: 1,
    getQueueSnapshot: emptyChatActiveTurnQueueSnapshot,
    interruptHint: "Ctrl-C, /stop, or /cancel to interrupt", maxWidth: columns,
  });
  const activity = { ...active, set: (next: Parameters<typeof active.set>[0]) => { updates.push(next); active.set(next); } };
  activity.start();
  return { io, activity, updates, text: () => text };
}

function frame(text: string): string {
  return text.split("\r").at(-1)!.replace(/\u001b\[K/g, "");
}

const result: RunOutput = {
  id: "run", traceId: "trace", agentId: "agent", sessionId: "session", content: "accepted",
  messages: [], toolResults: [], learningItems: [], memoriesWritten: [],
};

const options = {
  turnRich: false, turnLiveStream: false, verboseTools: false, maxRetries: 0,
  sleep: async () => undefined,
};

afterEach(() => { vi.useRealTimers(); });

describe("held-stream turn activity", () => {
  it("never publishes a provisional draft, including as interrupted output", async () => {
    const controller = new AbortController(), model = vi.fn();
    const turn = await turnRuntime.runChatCommandTurnRuntime({
      ...options, ...capture(80, true), json: true, controller,
      eventStream: { beginAttempt: vi.fn(), retried: vi.fn(), askedAgain: vi.fn(), trace: vi.fn(), model, heldBack: vi.fn(), close: vi.fn() },
      run: async hooks => {
        hooks.onTraceEvent(traceEvent("trace", "run", "run.started", {}));
        hooks.onModelStreamEvent({ kind: "model.stream.delta", content: "private draft" },
          { runId: "run", streaming: true, provisional: true });
        controller.abort();
        throw new Error("interrupted");
      }
    });
    expect(model).not.toHaveBeenCalled();
    expect(turn.streamed).toBe("");
  });

  it("does not project late callbacks from a failed attempt sharing the retry's run ID", async () => {
    const eventStream = { beginAttempt: vi.fn(), retried: vi.fn(), askedAgain: vi.fn(), trace: vi.fn(), model: vi.fn(), heldBack: vi.fn(), close: vi.fn() };
    let first: turnRuntime.ChatCommandTurnRuntimeHooks | undefined;
    const context = { runId: "run", streaming: true };
    const turn = await turnRuntime.runChatCommandTurnRuntime({
      ...options, ...capture(80, true), controller: new AbortController(), json: true, maxRetries: 1, eventStream,
      run: async hooks => {
        hooks.onTraceEvent(traceEvent("trace", "run", "run.started", {}));
        if (!first) {
          first = hooks;
          throw Object.assign(new Error("transient"), { retryable: true });
        }
        first.onModelStreamEvent({ kind: "model.stream.delta", content: "old" }, context);
        hooks.onModelStreamEvent({ kind: "model.stream.delta", content: "current" }, context);
        return result;
      },
    });
    expect(eventStream.beginAttempt.mock.calls).toEqual([[1], [2]]);
    expect(eventStream.close).toHaveBeenCalledTimes(2);
    expect(eventStream.model).toHaveBeenCalledTimes(1);
    expect(turn.streamed).toBe("current");
  });

  it.each([80, 120])("ticks during generation and a real held check, and announces repair at %i columns", async (columns) => {
    vi.useFakeTimers();
    const out = capture(columns);
    const modelEntered = [deferred(), deferred()];
    const modelRelease = [deferred(), deferred()];
    const checkEntered = [deferred(), deferred()];
    const checkRelease = [deferred(), deferred()];
    let models = 0;
    let checks = 0;
    const sink = new InMemoryTraceSink();
    const trace = traceAdapter(sink);
    const runtime = new OmegaRuntime({
      autoTracing: false, trace,
      providers: new ProviderRegistry().register({
        id: "held-fixture",
        supports: ["text"],
        generate: async () => ({ content: "unused" }),
        async *stream(): AsyncIterable<ModelStreamEvent> {
          const index = models++;
          modelEntered[index]!.resolve();
          yield { kind: "model.stream.started" };
          await modelRelease[index]!.promise;
          const content = index === 0 ? "PRIVATE DRAFT" : "accepted";
          yield { kind: "model.stream.delta", content };
          yield { kind: "model.stream.completed", response: { content } };
        },
      }),
      adversarialVerify: {
        maxRetries: 1,
        verifier: { verify: async () => {
          const index = checks++;
          checkEntered[index]!.resolve();
          await checkRelease[index]!.promise;
          return {
            protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
            verdict: index === 0 ? "likely_wrong" as const : "likely_correct" as const,
            accept: index !== 0,
            ...(index === 0 ? { refutation: "PRIVATE CHECK DETAIL" } : {}),
          };
        } },
      },
    });
    const running = turnRuntime.runChatCommandTurnRuntime({
      ...options, ...out, json: false, controller: new AbortController(),
      run: (hooks) => trace.run(
        (hooks as typeof hooks & { onTraceEvent?: (event: TraceEvent) => void }).onTraceEvent ?? (() => undefined),
        () => runtime.run({ id: "agent", name: "Fixture", model: "held-fixture", instructions: "Return a fixture answer.", tools: [] }, { input: "fixture", sessionId: "session" }, hooks),
      ),
    });
    const frames: Record<string, string> = {};
    try {
      await modelEntered[0]!.promise;
      await vi.advanceTimersByTimeAsync(1200);
      frames.generating = frame(out.text());
      modelRelease[0]!.resolve();
      await checkEntered[0]!.promise;
      await vi.advanceTimersByTimeAsync(1200);
      frames.check1 = frame(out.text());
      await vi.advanceTimersByTimeAsync(1200);
      frames.check2 = frame(out.text());
      checkRelease[0]!.resolve();
      await modelEntered[1]!.promise;
      await vi.advanceTimersByTimeAsync(1200);
      frames.repair = frame(out.text());
      const beforeRelease = out.text();
      modelRelease[1]!.resolve();
      await checkEntered[1]!.promise;
      checkRelease[1]!.resolve();
      const completed = await running;
      if (process.env.CHAT_THINKING_CAPTURE === "1") {
        console.log(`CHAT_HOLD_FRAMES ${JSON.stringify({ columns, frames, transcript: out.text() })}`);
      }
      expect(completed.runError).toBeUndefined();
      expect(completed.streamed).toBe("accepted");
      expect(beforeRelease).not.toContain("accepted");
      expect(out.text()).not.toMatch(/PRIVATE DRAFT|PRIVATE CHECK DETAIL/);
      expect(frames.generating).toContain("turn 1 generating 1s");
      // Core emits model.responded before the check, but has no verifier-start event. Never claim
      // the verifier is running from that boundary: the honest, ticking fallback is "working".
      expect(frames.check1).toContain("turn 1 working 1s");
      expect(frames.check2).toContain("turn 1 working 2s");
      expect(frames.repair).toContain("turn 1 generating 1s");
      for (const line of Object.values(frames)) {
        expect(line.length).toBeLessThanOrEqual(columns);
        expect(line).toContain("Ctrl-C, /stop, or /cancel to interrupt");
      }
      expect(out.text().match(/Check objected; starting a repair round\./g)).toHaveLength(1);
      const waitingAt = out.text().indexOf("[queued] turn 1 queued: waiting for model");
      expect(waitingAt).toBeGreaterThanOrEqual(0);
      expect(out.text().indexOf("[running] turn 1 thinking")).toBeGreaterThan(waitingAt);
    } finally {
      modelRelease.forEach((gate) => gate.resolve());
      checkRelease.forEach((gate) => gate.resolve());
      await running;
      out.activity.stop();
    }
  });

  it("starts thinking before any event and makes a later live started event a no-op", async () => {
    vi.useFakeTimers();
    const out = capture(180);
    try {
      await turnRuntime.runChatCommandTurnRuntime({
        ...options, ...out, json: false, controller: new AbortController(),
        run: async (hooks) => {
          expect(out.updates).toEqual([{ phase: "thinking", attempt: 1 }]);
          await vi.advanceTimersByTimeAsync(1200);
          const before = out.text();
          hooks.onModelStreamEvent({ kind: "model.stream.started" });
          expect(out.text()).toBe(before);
          await vi.advanceTimersByTimeAsync(1200);
          expect(frame(out.text())).toContain("thinking 2s");
          hooks.onModelStreamEvent({ kind: "model.stream.delta", content: "accepted" });
          return result;
        },
      }).then((completed) => { expect(completed.runError).toBeUndefined(); });
    } finally { out.activity.stop(); }
  });

  it("keeps activity live after a held retraction while the next request is prepared", async () => {
    vi.useFakeTimers();
    const out = capture();
    try {
      const completed = await turnRuntime.runChatCommandTurnRuntime({
        ...options, ...out, json: false, controller: new AbortController(),
        run: async (hooks) => {
          // runtime-stream-hold.discard emits this before the refutation trace and before the
          // next model.requested. Preparing that request must not leave a cleared, frozen row.
          hooks.onModelStreamEvent({ kind: "model.stream.retracted", metadata: { reason: "adversarial_verify_refuted" } });
          await vi.advanceTimersByTimeAsync(1200);
          expect(frame(out.text())).toContain("turn 1 working 1s");
          expect(frame(out.text())).toContain("Ctrl-C, /stop, or /cancel to interrupt");
          return result;
        },
      });
      expect(completed.runError).toBeUndefined();
    } finally { out.activity.stop(); }
  });

  it.each([
    { how: "a reply that stalled", metadata: { code: "MODEL_STREAM_STALLED", status: "sent again" }, printed: "First. Last." },
    { how: "a reply the runtime changed", metadata: { reason: "canonical_response_changed", verdict: "replaced" }, printed: "First. Draft. Last." },
    { how: "a reply that wrote it all again", metadata: { reason: "output_truncation", verdict: "replaced" }, turn: 0, printed: "Draft. Last." },
  ])("keeps the right text of a held answer after $how is withdrawn", async ({ metadata, turn = 1, printed }) => {
    const out = capture();
    const held = holdAnswer(out.io);
    try {
      const completed = await turnRuntime.runChatCommandTurnRuntime({
        ...options, ...out, io: held.io, held, json: false, controller: new AbortController(),
        run: async (hooks) => {
          const say = (at: number, content: string) => hooks.onModelStreamEvent({ kind: "model.stream.delta", content }, { runId: "run", turn: at });
          hooks.onTraceEvent(traceEvent("trace", "run", "model.requested", { turn: 0 }));
          say(0, "First. ");
          hooks.onTraceEvent(traceEvent("trace", "run", "model.requested", { turn: 1 }));
          say(1, "Draft. ");
          hooks.onModelStreamEvent({ kind: "model.stream.retracted", metadata }, { runId: "run", turn });
          say(1, "Last.");
          return result;
        },
      });
      expect(completed.runError).toBeUndefined();
      const before = out.text();
      held.accept();
      expect(out.text().slice(before.length)).toBe(printed);
    } finally { out.activity.stop(); }
  });

  it("does not emit activity, repair notices, or extra stream events in JSON mode", async () => {
    const out = capture(80, true);
    const events: ModelStreamEvent[] = [
      { kind: "model.stream.started" },
      { kind: "model.stream.delta", content: "accepted" },
      { kind: "model.stream.completed", response: { content: "accepted" } },
    ];
    const completed = await turnRuntime.runChatCommandTurnRuntime({
      ...options, ...out, json: true, controller: new AbortController(),
      run: async (hooks) => {
        const observe = (hooks as typeof hooks & { onTraceEvent?: (event: TraceEvent) => void }).onTraceEvent;
        observe?.(traceEvent("trace", "run", "model.adversarial_verify.refuted", { exhausted: false, turn: 0 }));
        observe?.(traceEvent("trace", "run", "model.requested", { turn: 1 }));
        for (const event of events) hooks.onModelStreamEvent(event);
        return result;
      },
    });
    expect(out.text()).toBe("");
    expect(out.updates).toEqual([]);
    expect(completed.events).toHaveLength(3);
    expect(completed.streamed).toBe("accepted");
  });

  it("observes only the foreground run, preserves trace reads, and detaches on settlement", async () => {
    const sink = new InMemoryTraceSink();
    const trace = traceAdapter(sink);
    const seen: TraceEvent[] = [];
    const delayed = deferred();
    let late!: Promise<void>;
    await trace.run((event) => { seen.push(event); }, async () => {
      await trace.record(traceEvent("root", "root", "run.started", {}));
      await trace.record(traceEvent("child", "child", "run.started", {}));
      await trace.record(traceEvent("child", "child", "model.adversarial_verify.refuted", { exhausted: false }));
      await trace.record(traceEvent("root", "root", "model.requested", { turn: 0 }));
      late = delayed.promise.then(async () => { await trace.record(traceEvent("root", "root", "model.responded", {})); });
    });
    delayed.resolve();
    await late;
    await trace.record(traceEvent("other", "other", "run.started", {}));
    expect(seen.map((event) => event.kind)).toEqual(["run.started", "model.requested"]);
    expect(await trace.list("root")).toHaveLength(3);
    expect(sink.events).toHaveLength(6);
  });

  it.each([
    { exhausted: true, turn: 0 },
    { exhausted: false, unavailableCapability: "verifier_judgement", turn: 0 },
  ])("does not call exhaustion or missing evidence a repair objection: %j", async (data) => {
    const out = capture();
    try {
      const completed = await turnRuntime.runChatCommandTurnRuntime({
        ...options, ...out, json: false, controller: new AbortController(),
        run: async (hooks) => {
          const observe = (hooks as typeof hooks & { onTraceEvent?: (event: TraceEvent) => void }).onTraceEvent;
          observe?.(traceEvent("trace", "run", "model.adversarial_verify.refuted", data));
          observe?.(traceEvent("trace", "run", "model.requested", { turn: 1 }));
          return result;
        },
      });
      expect(completed.runError).toBeUndefined();
      expect(out.text()).not.toContain("Check objected");
    } finally { out.activity.stop(); }
  });
});

describe("a reply that missed its format and ends in the start of a known value", () => {
  // A made-up value, put together at run time.
  const known = ["sk", "probe", "Zq9Xw7Lm2Rt5Vb8Nc4Hd"].join("-");
  const good = '{"ok":1}';
  const retracted = { kind: "model.stream.retracted", metadata: { reason: SCHEMA_FAILURE_REASON, retry: 1 } } as ModelStreamEvent;

  /** One turn: `wrong` is withdrawn, and the good reply follows. Everything it writes is kept. */
  async function play(wrong: string, how: "held" | "piped" | "json") {
    let stdout = "";
    let stderr = "";
    const io = {
      isTty: false,
      stdout: { write: (text: string) => ((stdout += text), true) },
      stderr: { write: (text: string) => ((stderr += text), true) },
    } as unknown as Parameters<typeof holdAnswer>[0];
    const held = how === "held" ? holdAnswer(io) : undefined;
    const turn = await turnRuntime.runChatCommandTurnRuntime({
      ...options,
      activity: capture(80, true).activity,
      io: held?.io ?? io,
      ...(held !== undefined ? { held } : {}),
      controller: new AbortController(),
      json: how === "json",
      run: async (hooks) => {
        const say = (content: string) => hooks.onModelStreamEvent({ kind: "model.stream.delta", content });
        hooks.onTraceEvent(traceEvent("trace", "run", "model.requested", { turn: 0 }));
        say(wrong);
        hooks.onModelStreamEvent(retracted);
        say(good);
        hooks.onModelStreamEvent({ kind: "model.stream.completed", response: { content: good } });
        return result;
      },
    });
    held?.settle();
    expect(turn.runError).toBeUndefined();
    return { stdout, stderr, turn };
  }

  beforeEach(() => { vi.stubEnv("OPENAI_API_KEY", known); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([1, 5, 12])("a held answer is the good reply alone, after a start of %i characters", async (length) => {
    const { stdout, stderr, turn } = await play(`{"a":"${known.slice(0, length)}`, "held");
    expect(stdout).toBe(good);
    expect(stderr).toBe("");
    expect(turn).toMatchObject({ shown: good, streamed: good, completedContent: good });
  });

  it("a piped answer that is not held shows nothing of the start, on neither stream", async () => {
    const { stdout, stderr } = await play(`half ${known.slice(0, 5)}`, "piped");
    expect(stdout).toBe(`half ${good}`);
    expect(stderr).not.toContain(known.slice(0, 5));
  });

  it("--json writes nothing itself, and its turn holds the good reply", async () => {
    const { stdout, stderr, turn } = await play(`half ${known.slice(0, 5)}`, "json");
    expect([stdout, stderr]).toEqual(["", ""]);
    expect(turn).toMatchObject({ streamed: good, completedContent: good });
  });
});
