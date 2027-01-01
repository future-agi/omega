/**
 * The work of a start and of a message has turns of the event loop in its middle, where keys are read. So Esc, another message and the end of
 * the chat can come at any of them. Here they come after 0, 1, 2 ... turns, on a real session with a provider that answers at once.
 */
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { loopTurn } from "../../loop-turn.js";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

class Answers implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  async generate(request: ModelRequest): Promise<{ content: string }> {
    const said = request.messages.filter(({ role }) => role === "user").at(-1)?.content;
    return { content: `answered: ${typeof said === "string" ? said : JSON.stringify(said)}` };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

let root: string;
let home: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-gaps-ws-"));
  home = await mkdtemp(path.join(tmpdir(), "omega-gaps-home-"));
  execFileSync("git", ["-C", root, "init", "--quiet"], { stdio: "ignore" });
  await writeFile(path.join(home, "config.json"), "{}");
  recordDirectoryTrustDecision({
    workspaceRoot: root,
    decision: "trusted",
    sessionId: "fixture",
    env: { OMEGA_HOME: home },
  });
});
afterAll(async () => {
  for (const dir of [root, home])
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function open() {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (message) => void messages.push(message),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (next) => void status.push(next),
    onApproval: () => {},
    onModelOptions: () => {},
    onExit: () => {},
    onTextReturned: () => {},
  };
  const live = createLiveTuiController({
    io: {
      provider: new Answers(),
      memory: new InMemoryMemoryStore(),
      workspace: root,
      env: { ...process.env, OMEGA_HOME: home, OMEGA_BRAIN_DIR: path.join(home, "brain") },
    },
    args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
    workspaceRoot: root,
  });
  const isBusy = (): boolean =>
    status.filter((one) => one.busy !== undefined).at(-1)?.busy === true;
  return { live, messages, status, isBusy, started: live.start(handlers) };
}
const turns = async (count: number): Promise<void> => {
  for (let turn = 0; turn < count; turn += 1) await loopTurn();
};

it("Esc at each point of a message ends it, and the next message is answered", {
  timeout: 240_000,
}, async () => {
  const chat = open();
  await chat.started;
  for (const after of [0, 1, 2, 3, 4, 5, 6, 8, 10, 13, 17, 22, 28]) {
    const before = chat.messages.length;
    chat.live.submit(`first ${after}`);
    await turns(after);
    await chat.live.interrupt();
    await vi.waitFor(() => expect(chat.isBusy(), `Esc after ${after}`).toBe(false), {
      timeout: 15_000,
    });
    chat.live.submit(`second ${after}`);
    await vi.waitFor(
      () =>
        expect(
          chat.messages
            .slice(before)
            .some(({ role, text }) => role === "assistant" && text.includes(`second ${after}`)),
          `next after ${after}`,
        ).toBe(true),
      { timeout: 15_000 },
    );
    await vi.waitFor(() => expect(chat.isBusy()).toBe(false), { timeout: 15_000 });
    const late = chat.messages
      .slice(before)
      .filter(({ role, text }) => role === "assistant" && text.includes(`second ${after}`));
    expect(late, `answered once after ${after}`).toHaveLength(1);
  }
  await chat.live.shutdown?.();
});

it("a chat that ends at any point of its start ends, and says nothing more", {
  timeout: 240_000,
}, async () => {
  for (const after of [0, 1, 3, 6, 10, 15, 25, 40, 60, 90]) {
    const chat = open();
    await turns(after);
    chat.live.stop();
    await Promise.race([
      Promise.all([chat.started, chat.live.shutdown?.()]),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`still there after ${after}`)), 20_000),
      ),
    ]);
    expect(
      chat.messages.filter(({ text }) => /failed|unhandled/iu.test(text)),
      `after ${after}`,
    ).toEqual([]);
  }
});

it("a message that is sent at any point of the start goes out once", {
  timeout: 240_000,
}, async () => {
  for (const after of [0, 2, 5, 12, 30, 70]) {
    const chat = open();
    await turns(after);
    chat.live.submit(`early ${after}`);
    await chat.started;
    await vi.waitFor(
      () =>
        expect(
          chat.messages.filter(
            ({ role, text }) => role === "assistant" && text.includes(`early ${after}`),
          ),
          `after ${after}`,
        ).toHaveLength(1),
      { timeout: 20_000 },
    );
    await turns(30);
    expect(
      chat.messages.filter(
        ({ role, text }) => role === "assistant" && text.includes(`early ${after}`),
      ),
    ).toHaveLength(1);
    await chat.live.shutdown?.();
  }
});
