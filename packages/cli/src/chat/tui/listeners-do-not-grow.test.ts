import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";

let ws: string | undefined;
let controller: ChatTuiController | undefined;
afterEach(async () => {
  if (controller !== undefined)
    await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
  if (ws !== undefined)
    await rm(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

let settled = 0;
const events: TuiEventHandlers = {
  onMessage: () => {},
  onStreamDelta: () => {},
  onStreamEnd: () => {},
  onTool: () => {},
  onThinking: () => {},
  onStatus: (status) => {
    if (status.settledTurn === true) settled += 1;
  },
  onApproval: () => {},
  onModelOptions: () => {},
  onSocietyTree: () => {},
  onExit: () => {},
};

/** Each message: one file, one command, then the answer. */
let call = 0;
const provider: ModelProvider = {
  id: "fixture",
  supports: ["text"],
  async generate() {
    return { content: "VERDICT: CORRECT" };
  },
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const since = request.messages.map((message) => message.role).lastIndexOf("user") + 1;
    const step = request.messages.slice(since).filter((message) => message.role === "tool").length;
    const id = `c${(call += 1)}`;
    const toolCall =
      step === 0
        ? { id, name: "file_write", arguments: { path: `page${call}.html`, content: "a page" } }
        : { id, name: "terminal_exec", arguments: { command: "echo made" } };
    if (step > 1 || request.agent.id.includes("skeptic")) {
      const content = step > 1 ? "The page is made." : "VERDICT: CORRECT";
      yield { kind: "model.stream.delta", content };
      yield { kind: "model.stream.completed", response: { content } };
      return;
    }
    yield { kind: "model.stream.tool_call", toolCall };
    yield { kind: "model.stream.completed", response: { content: "", toolCalls: [toolCall] } };
  },
};

/** How many listeners each event of the process has. */
const listeners = (): Record<string, number> =>
  Object.fromEntries(
    process.eventNames().map((name) => [String(name), process.listenerCount(name)]),
  );

it("a message leaves no listener behind on the process, so a chat of any length has as many as a short one", async () => {
  ws = await mkdtemp(path.join(tmpdir(), "omega-listeners-"));
  const env = { ...process.env, HOME: path.join(ws, "home"), OMEGA_HOME: path.join(ws, "omega") };
  const live = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace: ws, env },
    args: ["--model", "fixture", "--no-society-auto", "--yolo"],
    workspaceRoot: ws,
  });
  controller = live;
  await live.start(events);
  const say = async (count: number): Promise<void> => {
    for (let i = 0; i < count; i += 1) {
      const before = settled;
      live.submit(`make page ${i}`);
      await vi.waitFor(() => expect(settled).toBe(before + 1), { timeout: 20_000 });
    }
  };
  await say(3);
  const afterThree = listeners();
  await say(9);
  expect(listeners()).toEqual(afterThree);
  expect(call).toBeGreaterThanOrEqual(24); // the messages did use tools
}, 120_000);
