/**
 * Closing the chat (a hang-up, a signal, `/exit`) while a turn runs saves that turn: the next `--continue` shows the
 * question and the reply so far, marked as cut off. These drive the real live controller and session store; the
 * signal half (the process lives until the save lands) is in entry.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
  type ToolCall,
} from "@omega/core";
import { CHAT_TRANSCRIPT_METADATA_KEY } from "../session-controls.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";
import { useOwnOmegaHome } from "../own-omega-home.test-helper.js";

useOwnOmegaHome();

const SKEPTIC = {
  content:
    'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
} as const;
const isSideCall = (request: ModelRequest): boolean =>
  ["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"].includes(
    request.agent.id,
  );

/** Streams `partial`, then never finishes; with `finish` it completes the reply at once. */
class StreamProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  constructor(
    private readonly partial: string,
    private readonly finish = false,
    /** Called when the reply has ended, before the turn goes on. */
    private readonly onEnded?: () => void,
    private readonly toolCalls?: ToolCall[],
  ) {}
  async generate(request: ModelRequest): Promise<{ content: string }> {
    return isSideCall(request) ? SKEPTIC : { content: this.partial };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isSideCall(request)) {
      yield { kind: "model.stream.completed", response: SKEPTIC };
      return;
    }
    if (this.partial.length > 0) yield { kind: "model.stream.delta", content: this.partial };
    if (!this.finish) await new Promise(() => {});
    const toolCalls = this.toolCalls;
    yield {
      kind: "model.stream.completed",
      response: { content: this.partial, ...(toolCalls !== undefined ? { toolCalls } : {}) },
    };
    this.onEnded?.();
  }
}

const MARKER = "[cut off: the chat closed before this turn finished]";

describe("closing the chat during a running turn", () => {
  let brainDir: string;
  beforeEach(async () => {
    brainDir = await mkdtemp(path.join(tmpdir(), "omega-exit-save-"));
  });
  afterEach(async () => {
    await rm(brainDir, { recursive: true, force: true });
  });

  async function ask(
    provider: ModelProvider,
    ready: (deltas: string, status: Partial<TuiStatus>[]) => boolean,
    started?: (controller: ChatTuiController) => void,
    mode: readonly string[] = ["--lean"],
  ): Promise<unknown> {
    const deltas: string[] = [];
    const status: Partial<TuiStatus>[] = [];
    const nothing = (): void => {};
    const handlers: TuiEventHandlers = {
      onMessage: nothing,
      onStreamDelta: (text) => {
        deltas.push(text);
      },
      onStreamEnd: nothing,
      onTool: nothing,
      onThinking: nothing,
      onStatus: (next) => {
        status.push(next);
      },
      onApproval: nothing,
      onModelOptions: nothing,
      onSocietyTree: nothing,
      onExit: nothing,
    };
    const store = new InMemoryDurableRunStore();
    const controller: ChatTuiController = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), sessionStore: store, workspace: brainDir },
      args: ["--model", "fixture", "--brain-dir", brainDir, ...mode],
      workspaceRoot: brainDir,
    });
    await controller.start(handlers);
    started?.(controller);
    controller.submit("tell me about locks");
    await vi.waitFor(() => expect(ready(deltas.join(""), status)).toBe(true), { timeout: 8_000 });
    await controller.shutdown!();
    const records = await store.list();
    expect(records).toHaveLength(1);
    return records[0]!.metadata?.[CHAT_TRANSCRIPT_METADATA_KEY];
  }

  it("saves the question and the reply so far, marked as cut off", async () => {
    const saved = await ask(new StreamProvider("half an answer about LOCKS"), (deltas) =>
      deltas.includes("LOCKS"),
    );
    expect(saved).toEqual([
      { role: "user", content: "tell me about locks" },
      { role: "assistant", content: `half an answer about LOCKS\n\n${MARKER}` },
    ]);
  }, 30_000);

  it("saves the question when nothing was answered yet", async () => {
    const saved = await ask(new StreamProvider(""), (_deltas, status) =>
      status.some((next) => next.busy === true),
    );
    expect(saved).toEqual([
      { role: "user", content: "tell me about locks" },
      { role: "assistant", content: MARKER },
    ]);
  }, 30_000);

  /** Closes the chat in the moment the model has ended its reply; the turn itself has not. */
  async function closeWhenEnded(toolCalls?: ToolCall[], mode?: string[]): Promise<unknown> {
    let close = (): void => {};
    let closed = false;
    const provider = new StreamProvider("a whole answer", true, () => close(), toolCalls);
    return ask(
      provider,
      () => closed,
      (controller) => {
        close = () => {
          if (!closed) controller.stop();
          closed = true;
        };
      },
      mode,
    );
  }

  it.each([
    ["", ["--lean"]],
    [", also before it is checked", []],
  ])(
    "does not call an answer cut off that the model had ended%s",
    async (_name, mode) => {
      expect(await closeWhenEnded(undefined, mode)).toEqual([
        { role: "user", content: "tell me about locks" },
        { role: "assistant", content: "a whole answer" },
      ]);
    },
    30_000,
  );

  it("still calls it cut off when the model had asked for a tool", async () => {
    const call: ToolCall = { id: "c1", name: "read_file", arguments: { path: "a.txt" } };
    expect(await closeWhenEnded([call])).toEqual([
      { role: "user", content: "tell me about locks" },
      { role: "assistant", content: `a whole answer\n\n${MARKER}` },
    ]);
  }, 30_000);

  it("adds nothing to a turn that had finished", async () => {
    const saved = await ask(new StreamProvider("a whole answer", true), (_deltas, status) =>
      status.some((next) => next.settledTurn === true),
    );
    expect(saved).toEqual([
      { role: "user", content: "tell me about locks" },
      { role: "assistant", content: "a whole answer" },
    ]);
  }, 30_000);
});
