import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage } from "./tui/types.js";

const SEARCH_CALL: ToolCall = {
  id: "react-search-1",
  name: "file_read",
  arguments: { path: "needle.txt" },
};

function toolCallingCapabilities(value: "yes" | "no"): NonNullable<ModelProvider["capabilities"]> {
  return { toolCalling: { value, source: "builtin" } } as NonNullable<
    ModelProvider["capabilities"]
  >;
}

class TextToolFixtureProvider implements ModelProvider {
  readonly id = "text-tool-fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  streamCalls = 0;

  constructor(capability: "no" | "unknown" = "unknown") {
    if (capability === "no") {
      Object.defineProperty(this, "capabilities", {
        value: toolCallingCapabilities("no"),
        enumerable: true,
      });
    }
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const hasObservation = request.messages.some(
      (message) =>
        message.role !== "system" &&
        typeof message.content === "string" &&
        message.content.includes("Observation:"),
    );
    return hasObservation
      ? { content: "Thought: the search found the marker.\nFinal Answer: Found needle." }
      : {
          content:
            'Thought: read the marker file.\nAction: file_read\nAction Input: {"path":"needle.txt"}',
        };
  }

  async *stream(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.streamCalls += 1;
    throw new Error("text tool-calling must use generate, not stream");
  }
}

class NativeToolFixtureProvider implements ModelProvider {
  readonly id = "native-tool-fixture";
  readonly supports = ["text"] as const;
  readonly capabilities = toolCallingCapabilities("yes");
  readonly requests: ModelRequest[] = [];
  streamCalls = 0;

  private reply(request: ModelRequest): ModelResponse {
    this.requests.push(request);
    const hasToolResult = request.messages.some((message) => message.role === "tool");
    return hasToolResult ? { content: "Found needle." } : { content: "", toolCalls: [SEARCH_CALL] };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.reply(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.streamCalls += 1;
    const response = this.reply(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content !== "") yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

function tuiHandlers(messages: TuiMessage[]): TuiEventHandlers {
  return {
    onMessage: (message) => messages.push(message),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onExit: () => {},
  };
}

const controllers: ChatTuiController[] = [];
const workspaces: string[] = [];

afterEach(async () => {
  await Promise.allSettled(
    controllers.splice(0).map(async (controller) => {
      if (controller.shutdown !== undefined) await controller.shutdown();
      else controller.stop();
    }),
  );
  await Promise.all(workspaces.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function startTui(provider: ModelProvider, args: readonly string[]) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-ome-2868-"));
  workspaces.push(root);
  execFileSync("git", ["-C", root, "init", "--quiet"], { stdio: "ignore" });
  await writeFile(path.join(root, "needle.txt"), "needle\n", "utf8");
  const messages: TuiMessage[] = [];
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace: root },
    args: ["--model", provider.id, "--lean", "--no-society-auto", ...args],
    workspaceRoot: root,
  });
  controllers.push(controller);
  await controller.start(tuiHandlers(messages));
  controller.submit("Find the needle in the workspace.");
  return { messages, root };
}

describe("OME-2868 TUI text tool-calling", () => {
  it("executes a ReAct text tool call and reaches the final answer with one notice", async () => {
    const provider = new TextToolFixtureProvider("no");
    const { messages } = await startTui(provider, []);

    await vi.waitFor(
      () =>
        expect(
          messages.some(
            (message) => message.role === "assistant" && message.text.includes("Found needle."),
          ),
        ).toBe(true),
      { timeout: 15_000 },
    );
    expect(provider.requests.length).toBeGreaterThanOrEqual(2);
    expect(provider.streamCalls).toBe(0);
    expect(
      messages
        .filter((message) => message.text.includes("Text tool-calling active"))
        .map((message) => message.text),
    ).toEqual(["Text tool-calling active for text-tool-fixture; responses will not stream."]);
    expect(
      provider.requests.some((request) =>
        request.messages.some(
          (message) =>
            message.role !== "system" &&
            typeof message.content === "string" &&
            message.content.includes("Observation:"),
        ),
      ),
    ).toBe(true);
  }, 60_000);

  it("opts an unknown injected route into ReAct text tool-calling explicitly", async () => {
    const provider = new TextToolFixtureProvider("unknown");
    const { messages } = await startTui(provider, ["--text-tool-calling"]);

    await vi.waitFor(
      () =>
        expect(
          messages.some(
            (message) => message.role === "assistant" && message.text.includes("Found needle."),
          ),
        ).toBe(true),
      { timeout: 15_000 },
    );
    expect(provider.streamCalls).toBe(0);
    expect(messages.some((message) => message.text.includes("Text tool-calling active"))).toBe(
      true,
    );
  }, 60_000);

  it("passes through a native tool-calling provider and keeps streaming", async () => {
    const provider = new NativeToolFixtureProvider();
    const { messages } = await startTui(provider, []);

    await vi.waitFor(
      () =>
        expect(
          messages.some(
            (message) => message.role === "assistant" && message.text.includes("Found needle."),
          ),
        ).toBe(true),
      { timeout: 15_000 },
    );
    expect(provider.requests[0]?.tools.map((tool) => tool.name)).toContain("file_read");
    expect(provider.streamCalls).toBeGreaterThan(0);
    expect(messages.some((message) => message.text.includes("Text tool-calling active"))).toBe(
      false,
    );
  }, 60_000);
});
