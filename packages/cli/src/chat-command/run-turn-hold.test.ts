import { afterEach, describe, expect, it, vi } from "vitest";
import { SHOWN_BEFORE_CHECK } from "../chat/answer-check-wait.js";
import { createRefusedAnswers, type RefusedAnswers } from "../chat/refused-answer.js";
import { renderRefusedAnswer } from "../chat/turn-output.js";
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
      expect(out.text().match(/Checking the answer once more\./g)).toHaveLength(1);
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

  it.each([
    { how: "was cut and other words come", reason: "output_truncation", tries: ["Made 3 files, and", "Made 3 files."], goesOn: true },
    { how: "was cut and the same words come, twice", reason: "output_truncation", tries: ["Made 3 files, and", "Made 3 files, and", "Made 3 files, and"], goesOn: true },
    { how: "named a file that is not there", reason: "completion_contract_unmet", tries: ["See a.html.", "I have made a.html now."], goesOn: true },
    { how: "was refused, which has a line of its own", reason: "adversarial_verify_refuted", tries: ["Made 3 files.", "Made 4 files."], goesOn: false },
  ])("an answer that stands there before its check and $how: each once, on rows of their own", async ({ reason, tries, goesOn }) => {
    const out = capture(180);
    const refusedAnswers = createRefusedAnswers(() => undefined);
    const turn = await turnRuntime.runChatCommandTurnRuntime({
      ...options, ...out, json: false, controller: new AbortController(), refusedAnswers,
      run: async (hooks) => {
        const context = { runId: "run", streaming: true, provisional: true };
        hooks.onTraceEvent(traceEvent("trace", "run", "run.started", {}));
        for (const [index, content] of tries.entries()) {
          hooks.onTraceEvent(traceEvent("trace", "run", "model.requested", { turn: index }));
          hooks.onModelStreamEvent({ kind: "model.stream.started" }, context);
          hooks.onModelStreamEvent({ kind: "model.stream.delta", content }, context);
          hooks.onModelStreamEvent({ kind: "model.stream.completed", response: { content } }, context);
          if (index < tries.length - 1) hooks.onModelStreamEvent({ kind: "model.stream.retracted", metadata: { reason, verdict: "x" } }, context);
        }
        return result;
      },
    });
    out.activity.stop();
    const text = out.text(), last = tries.at(-1)!, isSame = last === tries[0];
    expect(text.split(tries[0]!), "the first, once").toHaveLength(tries[0] !== last && last.startsWith(tries[0]!) ? 3 : 2);
    expect(text).not.toMatch(/↻|goes on|went on/u);
    if (!isSame && goesOn) {
      const rows = text.split("\n");
      const first = rows.findIndex((row) => row.includes(tries[0]!));
      const next = rows.findIndex((row, index) => index > first && row.includes(last));
      expect(next, "a row of its own").toBeGreaterThan(first);
      expect(rows[next - 1], "behind an empty one").toBe("");
    }
    expect(refusedAnswers.isPrinted(last), "the end of the turn does not print it again").toBe(true);
    const told = refusedAnswers.takeRows().map(({ content }) => String(content).split("\n\n")[0]);
    expect(told, "the next message knows what stands there").toEqual(goesOn ? [tries[0]] : []);
    expect(turn.streamed).toBe(isSame ? "" : last);
  });

  it("a one-shot without a person gets the same bytes as ever when its answer is sent back", async () => {
    const out = capture(180, true);
    const turn = await turnRuntime.runChatCommandTurnRuntime({
      ...options, ...out, json: false, controller: new AbortController(),
      run: async (hooks) => {
        hooks.onTraceEvent(traceEvent("trace", "run", "run.started", {}));
        const context = { runId: "run", streaming: true, provisional: true };
        for (const content of ["Run ./test to see them.", "nothing more"]) {
          hooks.onModelStreamEvent({ kind: "model.stream.started" }, context);
          hooks.onModelStreamEvent({ kind: "model.stream.delta", content }, context);
          hooks.onModelStreamEvent({ kind: "model.stream.completed", response: { content } }, context);
        }
        return result;
      },
    });
    expect(out.text()).toContain("Run ./test to see them.nothing more");
    expect(turn.streamed).toBe("Run ./test to see them.nothing more");
  });

  it("prints an answer while it is written when its check comes afterwards, and never a second time", async () => {
    const three = "Made 3 files.", four = "Made 4 files.";
    for (const course of [[three, four], [three, three], [three, three, four], [three, four, three, four]]) {
      const out = capture(180);
      const refusedAnswers: RefusedAnswers = createRefusedAnswers((refused) =>
        renderRefusedAnswer(out.io, refused, false, refusedAnswers.isPrinted(refused.answer)));
      const answers = [...course];
      let duringCheck = "";
      let checks = 0;
      const trace = traceAdapter(new InMemoryTraceSink());
      const runtime = new OmegaRuntime({
        autoTracing: false, trace,
        providers: new ProviderRegistry().register({
          id: "live-fixture",
          supports: ["text"],
          generate: async () => ({ content: "unused" }),
          async *stream(): AsyncIterable<ModelStreamEvent> {
            const content = answers.shift()!;
            yield { kind: "model.stream.started" };
            for (const part of content.split(/(?= )/u)) yield { kind: "model.stream.delta", content: part };
            yield { kind: "model.stream.completed", response: { content } };
          },
        }),
        adversarialVerify: {
          maxRetries: course.length - 1,
          exhaustion: "deliver_refuted",
          verifier: { verify: async ({ claimedSolution }) => {
            checks += 1;
            if (checks === course.length) return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct" as const, accept: true };
            if (checks === 1) duringCheck = out.text();
            refusedAnswers.refused({ answer: claimedSolution, flaw: "one is missing" });
            return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong" as const, accept: false, refutation: "one is missing" };
          } },
        },
      });
      const turn = await turnRuntime.runChatCommandTurnRuntime({
        ...options, ...out, json: false, controller: new AbortController(), refusedAnswers,
        run: (hooks) => trace.run(hooks.onTraceEvent, () => runtime.run(
          { id: "agent", name: "Fixture", model: "live-fixture", instructions: "Answer.", tools: [] },
          { input: "make files", sessionId: "session" },
          { ...hooks, ...SHOWN_BEFORE_CHECK },
        )),
      });
      out.activity.stop();
      expect(turn.runError).toBeUndefined();
      expect(checks).toBe(course.length);
      expect(duringCheck, "the answer stands there before its check is over").toContain("Made 3 files.\n");
      // Each answer once, with what was found below it. One that is the same as the one above it is not printed again.
      const last = course.at(-1)!, isOther = (answer: string, at: number) => answer !== course[at - 1];
      const found = "A second look sees this differently: one is missing.";
      const expected = course.flatMap((answer, at) => (!isOther(answer, at) ? [] : at === course.length - 1 ? [answer] : [answer, found]));
      expect(out.text().match(/Made \d files\.|A second look sees this differently: one is missing\./gu), course.join(" ")).toEqual(expected);
      const isSame = !isOther(last, course.length - 1);
      expect(refusedAnswers.onScreen(), "Omega stays with it only when it is this one").toBe(course.at(-2));
      expect(refusedAnswers.isPrinted(last), "the end of the turn prints it only when nobody has").toBe(!isSame);
      expect(turn.streamed).toBe(isSame ? "" : last);
    }
  });

  it("shows a refused answer before the repair round, in place of the line that says another check follows", async () => {
    for (const isShown of [true, false]) {
      const out = capture(180);
      const seen: unknown[] = [];
      await turnRuntime.runChatCommandTurnRuntime({
        ...options, ...out, json: false, controller: new AbortController(),
        refusedAnswers: { newTurn: () => undefined, onScreen: () => undefined, printed: () => undefined, wentOn: () => undefined, observe: (event) => { seen.push(event.data); return isShown; } },
        run: async (hooks) => {
          const event = (kind: string, data: object) => hooks.onTraceEvent({ kind, runId: "r", traceId: "t", data } as never);
          event("model.adversarial_verify.refuted", { turn: 0, exhausted: false, refutation: "no" });
          event("model.requested", { turn: 1 });
          event("model.adversarial_verify.refuted", { turn: 1, exhausted: true, refutation: "no" });
          return result;
        },
      });
      out.activity.stop();
      expect(seen).toEqual([{ turn: 0, exhausted: false, refutation: "no" }]);
      expect(out.text().includes("Checking the answer once more.")).toBe(!isShown);
    }
  });

  it("does not write a last answer that is the refused one above it, and writes any other one", async () => {
    for (const [end, printed] of [["ne.", ""], ["ne!", "Done!"]] as const) {
      const refusedAnswers = createRefusedAnswers(() => undefined);
      const out = capture(180);
      const turn = await turnRuntime.runChatCommandTurnRuntime({
        ...options, ...out, json: false, controller: new AbortController(), refusedAnswers,
        run: async (hooks) => {
          refusedAnswers.refused({ answer: "Done.", flaw: "no" });
          hooks.onTraceEvent({ kind: "model.adversarial_verify.refuted", runId: "r", traceId: "t", data: { turn: 0, exhausted: false, refutation: "no" } } as never);
          hooks.onModelStreamEvent({ kind: "model.stream.started" });
          for (const content of ["Do", end]) hooks.onModelStreamEvent({ kind: "model.stream.delta", content });
          hooks.onModelStreamEvent({ kind: "model.stream.completed" });
          return result;
        },
      });
      out.activity.stop();
      expect(turn.streamed).toBe(printed);
      expect(out.text().includes("Do")).toBe(printed !== "");
    }
  });

  it("shows the same refused answer again in the next turn", async () => {
    const shown: string[] = [];
    const refusedAnswers = createRefusedAnswers(({ answer }) => { shown.push(answer); });
    for (const turn of [1, 2]) {
      const out = capture(180);
      await turnRuntime.runChatCommandTurnRuntime({
        ...options, ...out, json: false, controller: new AbortController(), refusedAnswers,
        run: async (hooks) => {
          for (const round of [0, 1]) {
            refusedAnswers.refused({ answer: "Done.", flaw: "no" });
            hooks.onTraceEvent({ kind: "model.adversarial_verify.refuted", runId: "r", traceId: "t", data: { turn: round, exhausted: false, refutation: "no" } } as never);
          }
          return result;
        },
      });
      out.activity.stop();
      expect(shown).toHaveLength(turn);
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
