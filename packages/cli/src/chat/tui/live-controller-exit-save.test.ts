/**
 * What the saved chat holds of a turn that still ran when the chat was closed. An answer that the model had ended is a whole answer,
 * although the turn around it had not ended yet. Real controller and session store; only the model is a script.
 */
import { cpSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  LocalSandbox,
  type AgentSpec,
  type DurableRunStore,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useOwnOmegaHome } from "../own-omega-home.test-helper.js";
import {
  adoptSavedTranscript,
  CHAT_TRANSCRIPT_METADATA_KEY,
  resolveSessionRecord,
  restoreTranscript,
  withKeptSteps,
} from "../session-controls.js";
import { ChatSessionStoreV2 } from "../session-store-v2.js";
import { TURN_LOST } from "../turn-work-done.js";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiEventHandlers } from "./types.js";

useOwnOmegaHome();

const WHOLE = "a whole answer";
const READ = { id: "c1", name: "file_read", arguments: { path: "a.txt" } } as const;

/** Answers with `replies` one after the other. The chat is closed when the last one has ended, or in the middle of it. */
class Script implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  constructor(
    private readonly replies: ModelResponse[],
    private readonly close: () => void,
    private readonly isCut = false,
  ) {}
  async generate(): Promise<ModelResponse> {
    return { content: "VERDICT: CORRECT" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const reply = request.agent.id === "omega-chat" ? this.replies.shift() : undefined;
    if (reply === undefined) {
      yield { kind: "model.stream.completed", response: await this.generate() };
      return;
    }
    const isLast = this.replies.length === 0;
    for (const toolCall of reply.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (reply.content.length > 0)
      yield { kind: "model.stream.delta", content: String(reply.content) };
    if (isLast && this.isCut) {
      await new Promise((resolve) => setTimeout(resolve, 100)); // what it wrote is on the screen
      this.close();
      await new Promise(() => {});
    }
    yield { kind: "model.stream.completed", response: reply };
    if (isLast) this.close();
  }
}

describe("closing the chat while a turn runs", () => {
  let folder: string;
  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), "omega-exit-save-"));
    await writeFile(path.join(folder, "a.txt"), "something\n");
  });
  afterEach(() => rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }));

  async function savedAfter(
    replies: ModelResponse[],
    {
      isCut = false,
      args = ["--lean"],
      store = new InMemoryDurableRunStore(),
    }: { isCut?: boolean; args?: readonly string[]; store?: DurableRunStore } = {},
  ): Promise<readonly Message[]> {
    let isClosed = false;
    const nothing = (): void => {};
    const controller = createLiveTuiController({
      io: {
        provider: new Script(
          replies,
          () => {
            controller.stop();
            isClosed = true;
          },
          isCut,
        ),
        memory: new InMemoryMemoryStore(),
        sessionStore: store,
        workspace: folder,
      },
      args: ["--model", "fixture", "--brain-dir", folder, "--no-society-auto", ...args],
      workspaceRoot: folder,
    });
    await controller.start({
      onMessage: nothing,
      onStreamDelta: nothing,
      onStreamEnd: nothing,
      onTool: nothing,
      onThinking: nothing,
      onStatus: nothing,
      onApproval: ({ id }) => controller.resolveApproval(id, "once"),
      onModelOptions: nothing,
      onSocietyTree: nothing,
      onExit: nothing,
    } as TuiEventHandlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("tell me about locks");
    await vi.waitFor(() => expect(isClosed).toBe(true), { timeout: 15_000 });
    await controller.shutdown!();
    const [record] = await store.list();
    return record!.metadata![CHAT_TRANSCRIPT_METADATA_KEY] as unknown as Message[];
  }

  it.each([
    ["", ["--lean"]],
    [", also before it is checked", []],
  ])(
    "an answer that the model had ended is saved as a whole one%s",
    async (_, args) => {
      expect(await savedAfter([{ content: WHOLE }], { args })).toEqual([
        { role: "user", content: "tell me about locks" },
        { role: "assistant", content: WHOLE },
      ]);
    },
    30_000,
  );

  it("the same behind a step, without what was said before it", async () => {
    const saved = await savedAfter([
      { content: "I look into the file.", toolCalls: [READ] },
      { content: WHOLE },
    ]);
    expect(saved.map(({ role, content }) => [role, content])).toEqual([
      ["user", "tell me about locks"],
      ["assistant", WHOLE],
    ]);
  }, 30_000);

  it.each<[string, ModelResponse[], boolean]>([
    ["the model was still writing", [{ content: "half an" }], true],
    [
      "the provider cut it at its limit",
      [{ content: "half an", truncation: { kind: "max_tokens", providerReason: "length" } }],
      false,
    ],
    ["the model had asked for a step", [{ content: "I look.", toolCalls: [READ] }], false],
    [
      "the next answer had not begun",
      [{ content: "I look.", toolCalls: [READ] }, { content: "" }],
      true,
    ],
  ])(
    "it is still said that the chat ended before the answer when %s",
    async (_, replies, isCut) => {
      const saved = await savedAfter(replies, { isCut });
      expect(saved[0]).toMatchObject({ role: "user", content: "tell me about locks" });
      expect(JSON.stringify(saved.slice(1))).toContain(TURN_LOST);
    },
    30_000,
  );

  it("a command stands on the disk before it runs, for a chat whose process ends in its first moment", async () => {
    const file = (at: string): string => path.join(at, ".omega", "chat-sessions.json");
    const killed = path.join(folder, "killed");
    let isCopied = false;
    const run = vi.spyOn(LocalSandbox.prototype, "run").mockImplementation(async (command) => {
      if (!isCopied && JSON.stringify(command).includes("deploy")) {
        isCopied = true;
        cpSync(path.dirname(file(folder)), path.dirname(file(killed)), { recursive: true });
      }
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    });
    try {
      const command = { command: "echo deploy now" };
      await savedAfter(
        [
          { content: "", toolCalls: [{ id: "c1", name: "terminal_exec", arguments: command }] },
          { content: WHOLE },
        ],
        { store: new ChatSessionStoreV2(file(folder)), args: ["--lean", "--session", "s1"] },
      );
    } finally {
      run.mockRestore();
    }
    expect(isCopied).toBe(true);
    const store = new ChatSessionStoreV2(file(killed));
    const spec = { id: "omega-chat", name: "Omega", instructions: "", model: "fixture", tools: [] };
    const [saved] = await store.list();
    const record = await resolveSessionRecord(
      store,
      spec as unknown as AgentSpec,
      "s1",
      String(saved!.metadata?.["projectId"] ?? "p"),
    );
    expect(record.id).toBe(saved!.id);
    const messages = restoreTranscript(record);
    adoptSavedTranscript(store, record, messages);
    const rows = withKeptSteps(store, record, messages);
    expect(rows[0]).toMatchObject({ role: "user", content: "tell me about locks" });
    const sent = JSON.stringify(rows.slice(1));
    expect(sent).toContain("deploy now");
    expect(sent).toContain("it may have run");
  }, 30_000);
});

/** A store whose transcript writes always fail. */
class FailingTranscriptStore extends InMemoryDurableRunStore {
  override async update(
    ...args: Parameters<InMemoryDurableRunStore["update"]>
  ): ReturnType<InMemoryDurableRunStore["update"]> {
    const [, patch] = args;
    if (patch.metadata !== undefined && Object.hasOwn(patch.metadata, CHAT_TRANSCRIPT_METADATA_KEY)) {
      throw new Error("disk full");
    }
    return super.update(...args);
  }
}

/** Streams a partial reply and then holds the turn open until it is aborted. */
class HoldUntilAbort implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private noteStarted!: () => void;
  readonly started = new Promise<void>((resolve) => {
    this.noteStarted = resolve;
  });
  async generate(): Promise<ModelResponse> {
    return { content: "VERDICT: CORRECT" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (request.agent.id !== "omega-chat") {
      yield { kind: "model.stream.completed", response: await this.generate() };
      return;
    }
    yield { kind: "model.stream.delta", content: "partial" };
    this.noteStarted();
    await new Promise<void>((resolve) => {
      const signal = request.signal;
      if (signal === undefined || signal.aborted) return resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  }
}

describe("closing the chat when its save fails", () => {
  it("does not call the chat saved", async () => {
    const nothing = (): void => {};
    const provider = new HoldUntilAbort();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), sessionStore: new FailingTranscriptStore(), workspace: process.cwd() },
      args: ["--model", "fixture", "--session", "exit-write-fails", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: process.cwd(),
    });
    await controller.start({
      onMessage: nothing, onStreamDelta: nothing, onStreamEnd: nothing, onTool: nothing, onThinking: nothing,
      onStatus: nothing, onApproval: nothing, onModelOptions: nothing, onSocietyTree: nothing, onExit: nothing,
    } as TuiEventHandlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("ECHO question");
    await provider.started;

    controller.stop();
    const save = controller.savedOnExit?.();
    expect(save?.now).toBe(false);
    expect(await save?.done).toBe(false);
    await controller.shutdown!();
  }, 30_000);
});
