import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import { ChatSessionStoreV2 } from "../session-store-v2.js";
import type { TuiTurnQueue } from "./turn-queue.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";

/** The saves of the talk: `slow` makes each take 600 ms longer, `running` counts those that have not ended. */
const saves = vi.hoisted(() => ({ slow: false, running: 0 }));
vi.mock("../session-controls.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../session-controls.js")>();
  const persistTranscriptToRecord: typeof real.persistTranscriptToRecord = async (...save) => {
    saves.running += 1;
    if (saves.slow) await new Promise((resolve) => setTimeout(resolve, 600));
    return real.persistTranscriptToRecord(...save).finally(() => (saves.running -= 1));
  };
  return { ...real, persistTranscriptToRecord };
});

type Live = ChatTuiController & { readonly turnQueue: TuiTurnQueue };

let ws: string | undefined;
let controller: ChatTuiController | undefined;
async function close(): Promise<void> {
  if (controller !== undefined)
    await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
  controller = undefined;
}
afterEach(async () => {
  await close();
  if (ws !== undefined)
    await rm(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  ws = undefined;
});

let shown = "";
let settled = 0;
const events: TuiEventHandlers = {
  onMessage: () => {},
  onStreamDelta: (text) => void (shown += text),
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

/** Answers "finish" at once, and "look" with one call; anything else gets a first part and then hangs until it is stopped. */
const provider: ModelProvider = {
  id: "fixture",
  supports: ["text"],
  async generate() {
    return { content: "done" };
  },
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (JSON.stringify(request.messages.at(-1)?.content).includes("finish")) {
      yield { kind: "model.stream.delta", content: "done" };
      yield { kind: "model.stream.completed", response: { content: "done" } };
      return;
    }
    if (JSON.stringify(request.messages.at(-1)?.content).includes("look")) {
      const call = { id: "call-1", name: "file_list", arguments: { path: "." } };
      yield { kind: "model.stream.tool_call", toolCall: call };
      yield { kind: "model.stream.completed", response: { content: "", toolCalls: [call] } };
      return;
    }
    yield { kind: "model.stream.delta", content: "the first part of an answer that goes on. " };
    await new Promise<void>((resolve) => {
      if (request.signal?.aborted === true) resolve();
      request.signal?.addEventListener("abort", () => resolve(), { once: true });
    });
  },
};

async function folder(): Promise<(session: string) => Promise<Live>> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-leave-mid-answer-"));
  ws = root;
  const env = {
    ...process.env,
    HOME: path.join(root, "home"),
    OMEGA_HOME: path.join(root, "omega"),
  };
  return async (session) => {
    await close();
    shown = "";
    const live = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: root, env },
      args: ["--model", "fixture", "--no-society-auto", "--session", session],
      workspaceRoot: root,
    }) as Live;
    controller = live;
    await live.start(events);
    return live;
  };
}

const texts = async (live: Live, session: string): Promise<readonly string[]> =>
  ((await live.loadSessionTranscript?.(session)) ?? []).map((message) => message.text);

it("leaving during the first answer keeps the question, the answer so far and what waits", async () => {
  const open = await folder();
  const first = await open("session-a");
  first.submit("my first question");
  await vi.waitFor(() => expect(shown).toContain("first part"), { timeout: 20_000 });
  expect(first.turnQueue.add("a waiting message").accepted).toBe(true);
  first.stop();
  const save = first.savedOnExit?.();
  expect(save?.now).toBe(false); // the running turn is not written yet, so nothing may call it saved
  await expect(save?.done).resolves.toBe(true);

  const reopened = await open("session-a");
  const kept = await texts(reopened, "session-a");
  expect(kept[0]).toBe("my first question");
  expect(kept.join("\n")).toContain("the first part of an answer");
  // The text would look like a whole answer to the person, and to the model when it is to go on.
  expect(kept.at(-1)).toBe("The chat ended here, in the middle of the answer.");
  const listed = (await reopened.listSessions?.())?.find(({ id }) => id === "session-a");
  expect(listed).toMatchObject({ lastMessage: "my first question", wasCutOff: true });
  expect(reopened.turnQueue.snapshot().items.map((item) => item.input)).toEqual([
    "a waiting message",
  ]);
}, 90_000);

it("leaving during a later answer keeps that question too", async () => {
  const open = await folder();
  const first = await open("session-a");
  settled = 0;
  first.submit("finish this one");
  await vi.waitFor(() => expect(settled).toBe(1), { timeout: 20_000 });
  first.submit("my second question");
  await vi.waitFor(() => expect(shown).toContain("first part"), { timeout: 20_000 });

  const reopened = await open("session-a");
  const kept = await texts(reopened, "session-a");
  expect(kept.slice(0, 2)).toEqual(["finish this one", "done"]);
  expect(kept).toContain("my second question");
}, 90_000);

it("leaving right after a step leaves no file of the steps beside the chat, and the chat knows the step", async () => {
  const open = await folder();
  const live = await open("session-a");
  live.submit("take a look");
  await vi.waitFor(() => expect(shown).toContain("first part"), { timeout: 20_000 });
  await close();
  // The steps would have been written now.
  await new Promise((resolve) => setTimeout(resolve, 800));
  const files = await readdir(path.join(ws!, ".omega"), { recursive: true });
  expect(files.join("\n")).toContain("chat-sessions.v2");
  expect(files.filter((file) => path.basename(file).startsWith("steps-"))).toEqual([]);
  expect((await texts(await open("session-a"), "session-a")).join("\n")).toContain("take a look");
}, 90_000);

it("closing waits for the save that a message asks for at its end, after its receipt", async () => {
  const { update } = ChatSessionStoreV2.prototype;
  let isWriting = false;
  let writeReceipt = (): void => {};
  const receiptMayGo = new Promise<void>((resolve) => (writeReceipt = resolve));
  const held = vi.spyOn(ChatSessionStoreV2.prototype, "update").mockImplementation(async function (
    this: ChatSessionStoreV2,
    ...patch
  ) {
    if (JSON.stringify(patch[1]).includes("orkflowReceipt")) {
      isWriting = true;
      await receiptMayGo;
    }
    return update.apply(this, patch);
  });
  try {
    const live = await (await folder())("session-a");
    live.submit("finish this one");
    await vi.waitFor(() => expect(isWriting).toBe(true), { timeout: 20_000 });
    const closed = close();
    // The talk itself is being saved. What comes behind the receipt comes late, and takes long.
    setTimeout(() => {
      saves.slow = true;
      writeReceipt();
    });
    await closed;
    expect(saves.running).toBe(0);
  } finally {
    saves.slow = false;
    held.mockRestore();
  }
}, 90_000);

it("a chat without a turn has nothing to call saved", async () => {
  const open = await folder();
  const live = await open("session-a");
  live.stop();
  expect(live.savedOnExit?.()).toBeUndefined();
}, 60_000);
