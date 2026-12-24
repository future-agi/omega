/**
 * `/exit` while a turn is still running: stop() must checkpoint the turn the way interrupt() does
 * (question, plus any streamed partial with a cut-off marker), and the controller must report
 * whether that write landed so the exit line never claims a save that did not happen.
 */
import { describe, expect, it, vi } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import { collector } from "./settle-fixture.test-helper.js";
import type { TuiEventHandlers } from "./types.js";

const SKEPTIC_RESPONSE = {
  content:
    'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
} as const;

const isSideCall = (request: ModelRequest): boolean =>
  request.agent.id === "harness-skeptic" ||
  request.agent.id === "omega-executed-spec-verifier" ||
  request.agent.id === "chat-model-skeptic-verifier" ||
  request.agent.id === "chat-metacognition-monitor";

/** Streams `partial` (or nothing) and then holds the turn open until it is aborted. */
class HoldUntilAbortProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private noteStarted!: () => void;
  readonly started = new Promise<void>((resolve) => {
    this.noteStarted = resolve;
  });
  constructor(private readonly partial: string) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return isSideCall(request) ? SKEPTIC_RESPONSE : { content: "unused" };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isSideCall(request)) {
      yield { kind: "model.stream.completed", response: SKEPTIC_RESPONSE };
      return;
    }
    if (this.partial.length > 0) {
      yield { kind: "model.stream.delta", content: this.partial };
    }
    this.noteStarted();
    await new Promise<void>((resolve) => {
      const signal = request.signal;
      if (signal === undefined || signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  }
}

/** Streams and completes a fixed reply. */
class CompletingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  constructor(private readonly reply: string) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return isSideCall(request) ? SKEPTIC_RESPONSE : { content: this.reply };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isSideCall(request)) {
      yield { kind: "model.stream.completed", response: SKEPTIC_RESPONSE };
      return;
    }
    yield { kind: "model.stream.delta", content: this.reply };
    yield { kind: "model.stream.completed", response: { content: this.reply } };
  }
}

/** A store whose transcript writes always fail. */
class FailingTranscriptStore extends InMemoryDurableRunStore {
  override async update(
    ...args: Parameters<InMemoryDurableRunStore["update"]>
  ): ReturnType<InMemoryDurableRunStore["update"]> {
    const [, patch] = args;
    if (patch.metadata !== undefined && Object.hasOwn(patch.metadata, "transcript")) {
      throw new Error("disk full");
    }
    return super.update(...args);
  }
}

async function transcriptOf(
  store: InMemoryDurableRunStore,
): Promise<Array<{ role: string; content: string }>> {
  const records = await store.list();
  const record = records.find((candidate) => Array.isArray(candidate.metadata?.transcript));
  return (record?.metadata?.transcript ?? []) as Array<{ role: string; content: string }>;
}

async function startTurn(
  store: InMemoryDurableRunStore,
  provider: ModelProvider,
  sessionId: string,
  inner?: TuiEventHandlers,
) {
  const c = collector(inner);
  const controller = createLiveTuiController({
    io: {
      provider,
      memory: new InMemoryMemoryStore(),
      sessionStore: store,
      workspace: process.cwd(),
    },
    args: ["--model", "fixture", "--session", sessionId, "--max-retries", "0", "--no-society-auto"],
    workspaceRoot: process.cwd(),
  });
  await controller.start(c.handlers);
  controller.setWorkflowMode?.("direct");
  return { controller, c };
}

describe("/exit while a turn runs — stop() saves the turn", () => {
  it("keeps the question and the streamed partial", async () => {
    const store = new InMemoryDurableRunStore();
    const provider = new HoldUntilAbortProvider("PARTIAL_REPLY_CANARY so far");
    const { controller } = await startTurn(store, provider, "exit-mid-stream");
    controller.submit("BRAVO question that streams");
    await provider.started;
    await vi.waitFor(() => expect(controller.transcriptDurability).toBeDefined());

    controller.stop();
    await controller.shutdown!();

    const transcript = await transcriptOf(store);
    const text = JSON.stringify(transcript);
    expect(text).toContain("BRAVO question that streams");
    expect(text).toContain("PARTIAL_REPLY_CANARY so far");
    expect(transcript.filter((m) => m.content.includes("PARTIAL_REPLY_CANARY"))).toHaveLength(1);
    expect(controller.transcriptDurability!()).toEqual({
      pendingWrites: 0,
      lastWriteFailed: false,
    });
  }, 30_000);

  it("keeps the question when /exit lands before the first token", async () => {
    const store = new InMemoryDurableRunStore();
    const provider = new HoldUntilAbortProvider("");
    const { controller } = await startTurn(store, provider, "exit-before-token");
    controller.submit("CHARLIE question with no tokens yet");
    await provider.started;

    controller.stop();
    await controller.shutdown!();

    const transcript = await transcriptOf(store);
    expect(transcript.map((m) => m.content)).toContain("CHARLIE question with no tokens yet");
    expect(transcript.some((m) => m.role === "assistant")).toBe(false);
    expect(controller.transcriptDurability!()).toEqual({
      pendingWrites: 0,
      lastWriteFailed: false,
    });
  }, 30_000);

  it("reports a failed write so the exit line can say the session was not saved", async () => {
    const store = new FailingTranscriptStore();
    const provider = new HoldUntilAbortProvider("partial");
    const { controller } = await startTurn(store, provider, "exit-write-fails");
    controller.submit("ECHO question");
    await provider.started;

    controller.stop();
    await controller.shutdown!();

    expect(controller.transcriptDurability!()).toEqual({ pendingWrites: 0, lastWriteFailed: true });
  }, 30_000);

  it("an answer already accepted when /exit lands is saved once, not again as a partial", async () => {
    const store = new InMemoryDurableRunStore();
    const provider = new CompletingProvider("FINAL_ANSWER_CANARY done");
    let stopNow: (() => void) | undefined;
    const noop = (): void => {};
    const inner: TuiEventHandlers = {
      onMessage: (m) => {
        if (m.id.startsWith("a-final-")) stopNow?.();
      },
      onStreamDelta: noop,
      onStreamEnd: noop,
      onTool: noop,
      onThinking: noop,
      onStatus: noop,
      onApproval: noop,
      onModelOptions: noop,
      onSocietyTree: noop,
      onExit: noop,
    };
    const { controller } = await startTurn(store, provider, "exit-after-answer", inner);
    let stoppedAtAnswer = false;
    stopNow = () => {
      if (!stoppedAtAnswer) {
        stoppedAtAnswer = true;
        controller.stop();
      }
    };
    controller.submit("DELTA question");
    await vi.waitFor(() => expect(stoppedAtAnswer).toBe(true), { timeout: 10_000 });
    await controller.shutdown!();

    const transcript = await transcriptOf(store);
    expect(transcript.map((m) => m.content)).toContain("DELTA question");
    expect(transcript.filter((m) => m.content.includes("FINAL_ANSWER_CANARY"))).toHaveLength(1);
  }, 30_000);

  it("an idle stop writes nothing", async () => {
    const store = new InMemoryDurableRunStore();
    const provider = new HoldUntilAbortProvider("");
    const { controller } = await startTurn(store, provider, "exit-idle");
    controller.stop();
    await controller.shutdown!();
    expect(await transcriptOf(store)).toEqual([]);
    expect(controller.transcriptDurability!()).toEqual({
      pendingWrites: 0,
      lastWriteFailed: false,
    });
  }, 30_000);
});
