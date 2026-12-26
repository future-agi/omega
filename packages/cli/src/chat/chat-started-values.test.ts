import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers, TuiMessage } from "./tui/types.js";

// Made-up values with no provider prefix, so only the exact-value rule can hide them.
let count = 0;
const nextValue = (): string => `Fixture${++count}Started9With3This5Key`;

describe("the values a chat started with stay known until it ends", () => {
  let home: string;
  let value: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-started-with-"));
    value = nextValue();
    vi.stubEnv("OMEGA_HOME", home);
    save(value);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const save = (key: string): void =>
    writeFileSync(path.join(home, "anthropic.key"), `${key}\n`, { mode: 0o600 });

  /** Answers with the value the chat started with, after another one was saved in its place. */
  class Replaced implements ModelProvider {
    readonly id = "fixture";
    readonly supports = ["text"] as const;
    async generate(_request: ModelRequest): Promise<{ content: string }> {
      save(nextValue());
      return { content: `Value ${value} ok.` };
    }
    async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      const response = await this.generate(request);
      for (const content of [
        "Thinking ",
        value.slice(0, 9),
        value.slice(9, 10),
        value.slice(10),
        " done.",
      ])
        yield { kind: "model.stream.reasoning", content } as unknown as ModelStreamEvent;
      for (const text of ["Value ", value.slice(0, 12), value.slice(12), " ok."])
        yield { kind: "model.stream.delta", text } as unknown as ModelStreamEvent;
      yield { kind: "model.stream.completed", response };
    }
  }
  const io = () => ({
    provider: new Replaced(),
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    workspace: home,
    env: process.env,
  });

  it("in the full screen", async () => {
    const shown: string[] = [];
    const thoughts: string[] = [];
    const nothing = (): void => {};
    const handlers = {
      onMessage: (message: TuiMessage) => {
        shown.push(message.text);
      },
      onStreamDelta: (text: string) => {
        shown.push(text);
      },
      onStreamEnd: nothing,
      onTool: nothing,
      onThinking: (thinking: { text: string }) => {
        thoughts.push(thinking.text);
      },
      onStatus: nothing,
      onApproval: nothing,
      onModelOptions: nothing,
      onSocietyTree: nothing,
      onExit: nothing,
    } as unknown as TuiEventHandlers;
    const controller = createLiveTuiController({
      io: io(),
      args: ["--model", "fixture", "--project", "started-with", "--brain-dir", home],
      workspaceRoot: home,
    });
    try {
      await controller.start(handlers);
      controller.submit("hi");
      await vi.waitFor(() => {
        expect(shown.join("")).toContain(" ok.");
      }, 20_000);
      expect(shown.join("")).toContain("Value [redacted] ok.");
      expect(shown.join("")).not.toContain(value.slice(0, 12));
      expect(shown.join("")).not.toContain(value.slice(12));
      expect(thoughts).toContain("Thinking [redacted] done.");
      expect(thoughts.filter((thought) => thought.includes(value.slice(0, 4)))).toEqual([]);
    } finally {
      if (controller.shutdown !== undefined) await controller.shutdown();
      else controller.stop();
    }
  }, 60_000);

  it("in line mode", async () => {
    const chunks: string[] = [];
    const stdout = {
      write: (text: string) => {
        chunks.push(text);
        return true;
      },
    } as never;
    await chatCommand(["--workspace", home, "--model", "fixture", "hi"], {
      ...io(),
      oneShot: true,
      stdout,
    } as never);
    expect(chunks.join("")).toContain("Value [redacted] ok.");
    expect(chunks.join("")).not.toContain(value.slice(12));
  }, 60_000);
});
