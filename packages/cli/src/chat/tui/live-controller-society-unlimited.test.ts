/**
 * `/society-config agents unlimited` and `/society-config depth unlimited`: the messages after them are answered, and a
 * number set later holds. The settings are written into each turn's record, which takes no number that is not finite.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiEventHandlers, TuiMessage } from "./types.js";

const ANSWER = "A monad is a way to chain steps.";
const provider: ModelProvider = {
  id: "fixture",
  supports: ["text"],
  async generate() {
    return { content: ANSWER };
  },
  async *stream(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: ANSWER };
    yield { kind: "model.stream.completed", response: { content: ANSWER } };
  },
};

describe("a chat whose society has no limit set", () => {
  let home: string;
  let workspace: string;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "omega-tui-unlimited-brain-"));
    workspace = await mkdtemp(path.join(tmpdir(), "omega-tui-unlimited-ws-"));
    vi.stubEnv("OMEGA_HOME", home);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const directory of [home, workspace])
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("answers after agents and depth are set to unlimited, and after a number is set again", async () => {
    const messages: TuiMessage[] = [];
    const ignore = () => {};
    const handlers = {
      onMessage: (message: TuiMessage) => messages.push(message),
      onStreamDelta: ignore,
      onStreamEnd: ignore,
      onTool: ignore,
      onThinking: ignore,
      onStatus: ignore,
      onApproval: ignore,
      onModelOptions: ignore,
      onSocietyTree: ignore,
      onExit: ignore,
    } as unknown as TuiEventHandlers;
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace },
      args: ["--model", "fixture", "--brain-dir", home],
      workspaceRoot: workspace,
    });
    const answers = () =>
      messages.filter(({ role, text }) => role === "assistant" && text.includes(ANSWER)).length;
    const ask = async (count: number) => {
      controller.submit("say in one line what a monad is");
      await vi.waitFor(() => expect(answers()).toBe(count), { timeout: 20_000, interval: 50 });
    };
    try {
      await controller.start(handlers);
      expect(controller.setSocietyAgents!(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
      await ask(1);
      expect(controller.setSocietyDepth!(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
      await ask(2);
      controller.setSocietyAgents!(9);
      controller.setSocietyDepth!(2);
      await ask(3);
      expect(JSON.stringify(messages)).not.toContain("TUI-TURN-001");
    } finally {
      if (controller.shutdown !== undefined) await controller.shutdown();
      else controller.stop();
    }
  }, 60_000);
});
