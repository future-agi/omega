/** What a person types on a card in place of a yes is a new order: the whole full-screen chat, with a model that obeys its notes. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import { CHAT_AGENT_ID } from "../agent-runtime.js";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createLiveTuiController } from "./live-controller.js";
import type {
  ChatTuiController,
  TuiApprovalRequest,
  TuiEventHandlers,
  TuiStatus,
} from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
const ends: Array<() => unknown> = [];
afterEach(async () => {
  cleanup();
  while (ends.length > 0) await ends.pop()!();
});

const WISH = "run only the cart test please";

/** Asks for all tests; after a no with words for what they say, after a plain no for nothing. */
class Obedient implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly heard: string[] = [];
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.agent.id !== CHAT_AGENT_ID) return { content: "VERDICT: CORRECT\n{}" };
    const text = JSON.stringify(request.messages);
    this.heard.push(text);
    const calls = request.messages.flatMap(({ toolCalls }) => toolCalls ?? []).length;
    const shell = (command: string): ModelResponse => ({
      content: "",
      toolCalls: [{ id: `c${calls}`, name: "shell", arguments: { command } }],
    });
    if (calls === 0) return shell("npm test");
    if (calls === 1 && text.includes("Do now what they wrote"))
      return shell("npm test -- test/cart.test.js");
    return { content: "That is all." };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content !== "")
      yield { kind: "model.stream.delta", content: String(response.content) };
    yield { kind: "model.stream.completed", response };
  }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

it("the words reach the model as an order, and the call they ask for gets a card of its own", async () => {
  const folder = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-no-with-words-")));
  const workspace = path.join(folder, "shop");
  vi.stubEnv("OMEGA_HOME", path.join(folder, "omega"));
  ends.push(
    () => rmSync(folder, { recursive: true, force: true }),
    () => vi.unstubAllEnvs(),
  );
  execFileSync("git", ["init", "--quiet", workspace]);
  writeFileSync(path.join(workspace, "package.json"), '{"scripts":{"test":"echo tested"}}\n');
  recordDirectoryTrustDecision({
    workspaceRoot: workspace,
    decision: "reduced",
    sessionId: "ceremony",
    env: process.env,
  });
  const provider = new Obedient();
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace, env: process.env },
    args: ["--model", "fixture", "--session", "s", "--max-retries", "0", "--no-society-auto"],
    workspaceRoot: workspace,
  });
  ends.push(() => controller.stop());
  const cards: TuiApprovalRequest[] = [];
  let ready = false;
  const counted = Object.create(controller) as ChatTuiController;
  counted.start = (handlers: TuiEventHandlers) =>
    controller.start({
      ...handlers,
      onApproval: (request) => {
        cards.push(request);
        handlers.onApproval(request);
      },
      onStatus: (status) => {
        handlers.onStatus(status);
        ready ||= status.sessionReady === true;
      },
    });
  const ui = render(
    <ChatApp
      controller={counted}
      initialStatus={{ model: "fixture", busy: false, statusLabel: "ready" } as TuiStatus}
      columns={120}
    />,
  );
  const send = async (text: string): Promise<void> => {
    for (const sign of text) {
      ui.stdin.write(sign);
      await pause(15);
    }
    await pause(400);
  };
  const frame = (): string => ui.lastFrame()?.replace(/\s+/gu, " ") ?? "";
  await vi.waitFor(() => expect(ready).toBe(true), { timeout: 30_000 });
  await send("run the tests\r");
  await vi.waitFor(() => expect(frame()).toContain("npm test"), { timeout: 30_000 });
  await vi.waitFor(() => expect(cards).toHaveLength(1));
  expect(frame()).not.toContain("foreground");
  await pause(700);
  await send(`${WISH}\r`);
  await vi.waitFor(() => expect(cards).toHaveLength(2), { timeout: 30_000 });
  expect(cards.map(({ command }) => command)).toEqual([
    "npm test",
    "npm test -- test/cart.test.js",
  ]);
  const last = provider.heard.at(-1)!;
  expect(last).toContain(`In place of a yes they wrote: \\\\\\"${WISH}\\\\\\"`);
  expect(last).not.toContain("without new operator authorization");
  await vi.waitFor(() => expect(ui.frames.join("\n")).toContain("Your words went to Omega."));
}, 120_000);
