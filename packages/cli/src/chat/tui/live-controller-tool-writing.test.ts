/** While the model writes a long file the chat hears of it, also when its answer is held back until it is checked. */
import { mkdtemp, readFile } from "node:fs/promises";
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  collector,
  createLiveTuiController,
  isHarnessSkeptic,
  removeTestWorkspace,
  useLiveControllerHooks,
} from "./live-controller.test-helper.js";
import type { TuiToolWriting } from "./types.js";

useLiveControllerHooks();

const PAGE = '<p class="row">a row of the page</p>\n'.repeat(30);

/** Runs a command first, because after that the runtime holds the next answers back; then writes a file in pieces. */
class WritesAPage implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly calls: readonly ToolCall[] = [
    { id: "one", name: "shell", arguments: { command: "true" } },
    { id: "two", name: "file_write", arguments: { path: "index.html", content: PAGE } },
  ];
  async generate(): Promise<ModelResponse> {
    return { content: "VERDICT: CORRECT" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const said = isHarnessSkeptic(request) ? "VERDICT: CORRECT" : "The page is written.";
    const done = request.messages.filter((message) => message.role === "tool").length;
    const call = isHarnessSkeptic(request) ? undefined : this.calls[done];
    yield { kind: "model.stream.started" };
    if (call === undefined) {
      yield { kind: "model.stream.completed", response: { content: said } };
      return;
    }
    const text = JSON.stringify(call.arguments);
    for (let at = 0; at < text.length; at += 50)
      yield {
        kind: "model.stream.tool_call_delta",
        toolCallDelta: {
          index: 0,
          id: call.id!,
          name: call.name,
          argumentsDelta: text.slice(at, at + 50),
        },
      };
    yield { kind: "model.stream.tool_call", toolCall: call };
    yield { kind: "model.stream.completed", response: { content: "", toolCalls: [call] } };
  }
}

describe("a long file while it is written", () => {
  let ws: string;
  beforeEach(async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-writes-"));
  });
  afterEach(async () => {
    await removeTestWorkspace(ws);
  });

  it("the chat hears its name and how much came, before the step begins", async () => {
    const c = collector();
    const heard: (TuiToolWriting | undefined | string)[] = [];
    const { onTool } = c.handlers;
    c.handlers.onTool = (tool) => {
      heard.push(`${tool.name} ${tool.state}`);
      onTool(tool);
    };
    c.handlers.onToolWriting = (writing) => heard.push(writing);
    const controller = createLiveTuiController({
      io: { provider: new WritesAPage(), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    c.handlers.onApproval = (req) => {
      controller.resolveApproval(req.id, "once");
    };
    await controller.start(c.handlers);
    controller.submit("write the page");
    await vi.waitFor(() => expect(heard).toContain("file_write ok"), { timeout: 25_000 });
    const written = heard.filter(
      (it): it is TuiToolWriting => typeof it === "object" && it.name === "file_write",
    );
    expect(written.length).toBeGreaterThan(10);
    expect(written.at(-1)).toMatchObject({ file: "index.html", chars: PAGE.length });
    expect(written.map(({ chars }) => chars)).toEqual(
      written.map(({ chars }) => chars).sort((a, b) => a - b),
    );
    expect(new Set(written.map(({ id }) => id)).size).toBe(1);
    expect(heard.indexOf(written.at(-1))).toBeLessThan(heard.indexOf("file_write running"));
    expect(await readFile(path.join(ws, "index.html"), "utf8")).toBe(PAGE);
  }, 40_000);
});
