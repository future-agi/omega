/**
 * What a chat recalls for a message is not kept with that message, and a message that an earlier version kept with it is read
 * without it: in the full screen and in the line chat, with a scripted model that writes down what it is given.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  InMemoryDurableRunStore,
  type MemoryRecord,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { CHAT_AGENT_ID } from "./agent-runtime.js";
import { unfilteredChatMemory, withChatUserMemory } from "./chat-user-memory.js";
import { forgetUserFactsReport } from "./memory-operator.js";
import { withOwnWordsOnly } from "./own-words-memory.js";
import { AT_A_PROVIDER, RAN_AT } from "./places-of-words.js";
import { recalledFactsBlock } from "./recalled-facts.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiStatus } from "./tui/types.js";

const FACT = "The weekly files start with three stars";
const ASKED = "Write the weekly files with their stars.";
const PROJECT = "own-words";
const SESSION = "own-words-session";

class Scripted implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  private answer(request: ModelRequest): ModelResponse {
    if (request.agent.id === CHAT_AGENT_ID) this.requests.push(request);
    return { content: "Noted." };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.answer(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.answer(request);
    yield { kind: "model.stream.delta", content: response.content as string };
    yield { kind: "model.stream.completed", response };
  }
}

let root: string;
let workspace: string;
let file: string;
const open: ChatTuiController[] = [];
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-own-words-"));
  workspace = path.join(root, "workspace");
  file = path.join(root, "memory.json");
  await mkdir(workspace);
  await mkdir(path.join(root, "home"));
  vi.stubEnv("HOME", path.join(root, "home"));
  vi.stubEnv("OMEGA_HOME", path.join(root, "omega-home"));
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(root, "brain"));
});
afterEach(async () => {
  for (const controller of open.splice(0)) {
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
  }
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

const fact = (store: FileMemoryStore) =>
  store.put({
    scope: "workspace",
    workspaceId: PROJECT,
    agentId: CHAT_AGENT_ID,
    content: FACT,
    tags: ["user-fact", "conversation"],
    importance: 0.9,
  });
/** What a chat up to 1.13.1 kept of a message of this session. */
const oldCopy = (store: FileMemoryStore) =>
  store.put({
    scope: "session",
    sessionId: SESSION,
    workspaceId: PROJECT,
    agentId: CHAT_AGENT_ID,
    content: `${recalledFactsBlock([FACT])}Write the weekly files as last week.`,
    tags: ["conversation"],
    importance: 0.3,
    // The place of its model, so that a chat at a provider is given it (words-of-chats.ts).
    metadata: { runId: "old", turnRole: "user", [RAN_AT]: AT_A_PROVIDER },
  });
const kept = async (): Promise<readonly MemoryRecord[]> => new FileMemoryStore(file).list();
const given = (request: ModelRequest | undefined): string =>
  JSON.stringify(request?.messages ?? []);

/** A chat in the full screen; `turn` sends a message and waits for the end of the turn. */
async function openFullScreen(provider: Scripted, sessionStore = new InMemoryDurableRunStore()) {
  const status: Partial<TuiStatus>[] = [];
  const nothing = () => undefined;
  const controller = createLiveTuiController({
    io: { provider, memory: new FileMemoryStore(file), sessionStore, workspace },
    args: [
      "--model",
      "fixture",
      "--project",
      PROJECT,
      "--session",
      SESSION,
      "--brain-dir",
      path.join(root, "brain"),
    ],
    workspaceRoot: workspace,
  });
  open.push(controller);
  await controller.start({
    onStatus: (next) => status.push(next),
    onMessage: nothing,
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onApproval: nothing,
    onModelOptions: nothing,
    onSocietyTree: nothing,
    onExit: nothing,
  });
  const settled = () => status.filter((one) => one.settledTurn === true).length;
  return {
    turn: async (text: string) => {
      const before = settled();
      controller.submit(text);
      await vi.waitFor(() => expect(settled()).toBeGreaterThan(before), { timeout: 20_000 });
    },
  };
}
const fullScreen = async (provider: Scripted): Promise<void> =>
  (await openFullScreen(provider)).turn(ASKED);
/** The same in the line chat. */
async function lineChat(provider: Scripted): Promise<void> {
  const quiet = { write: () => true };
  await chatCommand(
    ["--no-tui", "--model", "fixture", "--project", PROJECT, "--session", SESSION, ASKED],
    {
      stdout: quiet,
      stderr: quiet,
      provider,
      memory: new FileMemoryStore(file),
      sessionStore: new InMemoryDurableRunStore(),
      workspace,
    } as unknown as Parameters<typeof chatCommand>[1],
  );
}

it("the full screen keeps the person's words of a message, and gives the model the fact with them", async () => {
  await fact(new FileMemoryStore(file));
  const provider = new Scripted();
  await fullScreen(provider);
  expect(given(provider.requests[0])).toContain(FACT);
  await vi.waitFor(async () => {
    const messages = (await kept()).filter((record) => record.metadata?.turnRole === "user");
    expect(messages.map((record) => record.content)).toEqual([ASKED]);
  });
  expect((await kept()).filter((record) => JSON.stringify(record).includes(FACT))).toHaveLength(1);
}, 60_000);

it.each([
  ["the full screen", fullScreen],
  ["the line chat", lineChat],
] as const)(
  "%s does not give the model a fact out of what an earlier version kept of a message",
  async (_name, turn) => {
    await oldCopy(new FileMemoryStore(file));
    const provider = new Scripted();
    await turn(provider);
    expect(provider.requests.length).toBeGreaterThan(0);
    for (const request of provider.requests) expect(given(request)).not.toContain(FACT);
    // The message itself is still recalled.
    expect(given(provider.requests[0])).toContain("Write the weekly files as last week.");
  },
  60_000,
);

it("a chat that is open while the fact is erased elsewhere does not get it any more, and not when it is opened again", async () => {
  await fact(new FileMemoryStore(file));
  const provider = new Scripted();
  const sessionStore = new InMemoryDurableRunStore();
  const chat = await openFullScreen(provider, sessionStore);
  await chat.turn(ASKED);
  expect(given(provider.requests.at(-1))).toContain(FACT);
  // Another chat of the project, with its own look at the file.
  await vi.waitFor(async () =>
    expect((await kept()).some((record) => record.metadata?.turnRole === "user")).toBe(true),
  );
  const other = withOwnWordsOnly(withChatUserMemory(new FileMemoryStore(file), undefined));
  await forgetUserFactsReport(other, "weekly files three stars", {
    projectId: PROJECT,
    sessionId: "another",
    agentId: CHAT_AGENT_ID,
  });
  const before = provider.requests.length;
  await chat.turn("Write the weekly files of May with their stars.");
  await (await openFullScreen(provider, sessionStore)).turn(
    "Write the weekly files of June with their stars.",
  );
  const later = provider.requests.slice(before);
  expect(later.length).toBeGreaterThanOrEqual(2);
  for (const request of later) {
    expect(given(request)).toContain(ASKED);
    expect(given(request)).not.toContain(FACT);
  }
}, 60_000);

it("reads and writes messages without what was recalled, and an erase still finds the stored copy", async () => {
  const raw = new FileMemoryStore(file);
  const chat = withOwnWordsOnly(withChatUserMemory(raw, undefined));
  await fact(raw);
  await oldCopy(raw);
  await raw.put({
    scope: "session",
    sessionId: SESSION,
    workspaceId: PROJECT,
    content: recalledFactsBlock([FACT]),
    tags: [],
    importance: 0.3,
  });
  const saved = await chat.put({
    scope: "session",
    sessionId: SESSION,
    workspaceId: PROJECT,
    content: `${recalledFactsBlock(["A"])}New words.`,
    tags: [],
    importance: 0.3,
  });
  expect(saved.content).toBe("New words.");
  expect((await chat.list()).map((record) => record.content).sort()).toEqual(
    ["New words.", FACT, "Write the weekly files as last week."].sort(),
  );
  const hits = await chat.search({
    text: "weekly files stars",
    scopes: ["session"],
    sessionId: SESSION,
    workspaceId: PROJECT,
  });
  expect(hits.map((hit) => hit.record.content)).toContain("Write the weekly files as last week.");
  expect(JSON.stringify(hits)).not.toContain(FACT);
  expect(
    (await unfilteredChatMemory(chat).list()).filter((record) =>
      String(record.content).includes(FACT),
    ),
  ).toHaveLength(3);
  const report = await forgetUserFactsReport(chat, "weekly files three stars", {
    projectId: PROJECT,
    sessionId: "another",
    agentId: CHAT_AGENT_ID,
  });
  expect(report.erased.every(({ verified }) => verified)).toBe(true);
  expect((await kept()).map((record) => record.content).sort()).toEqual([
    "New words.",
    "Write the weekly files as last week.",
  ]);
});
