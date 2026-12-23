// What a chat writes by itself (see automatic-records.ts in @omega/memory). A chat keeps every turn; a store whose owner set
// a limit stays at it. The records here come from the real writers, the runtime, the TUI's accepted-turn write and the task
// episode, so a field one of them starts to add shows here before it changes either. A scripted model; no network.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DreamingEngine,
  FileMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  type MemoryStore,
  type ModelProvider,
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { CHAT_AGENT_ID, chatAgent, chatMemoryPolicy } from "./agent-runtime.js";
import { CHAT_MEMORY_STORE_OPTIONS } from "./chat-memory-policy.js";
import { createDreamSlashCommand } from "./dream-slash-command.js";
import { createLivingMemoryCoordinator } from "./living-memory-bridge.js";
import { rememberVerifiedUserFact } from "./memory-operator.js";
import { createChatOmegaRuntime } from "./omega-runtime.js";
import { persistAcceptedConversationMemory } from "./tui/live-controller.js";

const PROJECT = "proj",
  SESSION = "long",
  LIMIT = 6,
  TURNS = 8;
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function chatStore(automaticRecordLimit: number): Promise<FileMemoryStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-chat-memory-growth-"));
  dirs.push(dir);
  return new FileMemoryStore(path.join(dir, "chat-memory.json"), {
    ...CHAT_MEMORY_STORE_OPTIONS,
    automaticRecordLimit,
  });
}

let answers = 0;
const provider: ModelProvider = {
  id: "growth-scripted",
  supports: ["text"],
  generate: async () => ({
    content: `Answer number ${(answers += 1)}. Mail ada.lovelace@example.com for more.`,
  }),
};
const selected = chatAgent(provider.id, [], undefined, { memoryPolicy: chatMemoryPolicy() });

/** Each writer: `n` further turns written to `memory` the way the product writes them. */
const writers: Record<string, (memory: MemoryStore, turns: number) => Promise<unknown>> = {
  "the runtime after a run": async (memory, turns) => {
    const chat = createChatOmegaRuntime({
      args: ["--lean"],
      cfgArgs: [],
      provider,
      model: provider.id,
      tools: [],
      memory,
      approveTool: () => ({ approved: true }),
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: false,
      json: true,
      io: { env: {} },
    });
    chat.app.registerAgent(selected);
    for (let n = 1; n <= turns; n += 1)
      await chat.app.runtime.run(selected.spec, {
        input: `Question number ${n} about the parser?`,
        sessionId: SESSION,
        workspaceId: PROJECT,
      });
  },
  "a turn the TUI accepted": async (memory, turns) => {
    for (let n = 1; n <= turns; n += 1) {
      await persistAcceptedConversationMemory({
        memory,
        trace: new InMemoryTraceSink(),
        agent: selected.spec,
        sessionId: SESSION,
        userText: `Question number ${n}?`,
        assistantText: `Answer number ${n}.`,
        runId: `run_${n}`,
        traceId: `trace_${n}`,
      });
    }
  },
  "a task episode": async (memory, turns) => {
    const living = createLivingMemoryCoordinator({
      memory,
      projectId: PROJECT,
      agentId: CHAT_AGENT_ID,
    });
    for (let n = 1; n <= turns; n += 1) {
      expect(
        await living.captureTaskEpisode({
          goal: `Refactor parser module number ${n}`,
          status: "completed",
          verifyVerdict: "skipped",
          toolsUsed: ["file_edit"],
          filesChanged: ["src/parser.ts"],
          sessionId: SESSION,
          runId: `run_${n}`,
          trajectoryId: `trj-${n}`,
        }),
      ).toMatchObject({ captured: true });
    }
  },
};

describe("chat records in a store with a limit", { timeout: 60_000 }, () => {
  it.each(Object.keys(writers))(
    "stays at the limit: %s",
    async (writer) => {
      const memory = await chatStore(LIMIT);
      const fact = await rememberVerifiedUserFact(
        memory,
        "The staging port is 8123.",
        { projectId: PROJECT, agentId: CHAT_AGENT_ID, sessionId: SESSION } as Parameters<
          typeof rememberVerifiedUserFact
        >[2],
        "tui-remember",
      );
      expect(fact.ok).toBe(true);
      await writers[writer]!(memory, TURNS);
      const records = await memory.list();
      expect(records).toHaveLength(LIMIT + 1);
      expect(await memory.listOperations()).toHaveLength(LIMIT + 1);
      expect(records.map((record) => record.content)).toContain("The staging port is 8123.");
      expect(records.some((record) => record.content.includes(`number ${TURNS}`))).toBe(true);
    },
    30_000,
  );

  it("takes the text of a removed record out of what /dream saved for its undo", async () => {
    const memory = await chatStore(LIMIT);
    await writers["a task episode"]!(memory, 5);
    const dream = createDreamSlashCommand({
      memory,
      json: true,
      io: { stdout: { write: () => true } as never },
    });
    await dream.run("/dream", undefined as never);
    const saved = async () =>
      JSON.stringify(await new DreamingEngine({ store: memory }).history({ includeUndo: true }));
    expect(await saved()).toContain("Refactor parser module number 1");
    await writers["the runtime after a run"]!(memory, TURNS);
    expect((await memory.list()).some((r) => r.metadata?.via === "living-memory")).toBe(false);
    expect(await saved()).not.toContain("Refactor parser module");
  });
});

describe("the memory of a chat", { timeout: 180_000 }, () => {
  const TYPED = 300;
  const accept = async (memory: MemoryStore, n: number): Promise<void> => {
    await persistAcceptedConversationMemory({
      memory,
      trace: new InMemoryTraceSink(),
      agent: selected.spec,
      sessionId: SESSION,
      userText: n === 1 ? "The deployment codeword is BLUEFISH-7." : `Question number ${n}?`,
      assistantText: `Answer number ${n}. ${"It reads the next token. ".repeat(90)}`,
      runId: `run_${n}`,
      traceId: `trace_${n}`,
    });
  };

  it("keeps every turn typed in the full screen, and still finds the first one", async () => {
    expect(CHAT_MEMORY_STORE_OPTIONS).not.toHaveProperty("automaticRecordLimit");
    const dir = await mkdtemp(path.join(tmpdir(), "omega-chat-memory-typed-"));
    dirs.push(dir);
    const file = path.join(dir, "chat-memory.json");
    const memory = new FileMemoryStore(file, CHAT_MEMORY_STORE_OPTIONS);
    for (let n = 1; n <= TYPED; n += 1) await accept(memory, n);
    const reopened = new FileMemoryStore(file, CHAT_MEMORY_STORE_OPTIONS);
    const texts = (await reopened.list()).map((record) => record.content);
    expect(texts).toHaveLength(2 * TYPED);
    for (let n = 2; n <= TYPED; n += 1) expect(texts).toContain(`Question number ${n}?`);
    const found = await reopened.search({
      text: "what is the deployment codeword",
      scopes: ["session"],
      sessionId: SESSION,
      agentId: CHAT_AGENT_ID,
      limit: 5,
    });
    expect(found.map((row) => row.record.content)).toContain(
      "The deployment codeword is BLUEFISH-7.",
    );
    // The text of an answer is in the log no second time: a turn costs its records, not twice that.
    expect(JSON.stringify(await reopened.listOperations())).not.toContain("Answer number");
  });
});
