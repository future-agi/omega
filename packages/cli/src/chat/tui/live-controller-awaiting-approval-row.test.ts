import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type {
  ChatTuiController,
  TuiApprovalRequest,
  TuiEventHandlers,
  TuiStatus,
  TuiTool,
} from "./types.js";

const SKEPTIC_AGENT_IDS = new Set([
  "harness-skeptic",
  "omega-executed-spec-verifier",
  "chat-model-skeptic-verifier",
]);
const SKEPTIC_RESPONSE: ModelResponse = {
  content:
    'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
};

/** Asks for one tool call, then answers once it sees the tool result. */
class CallOnceProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;

  constructor(private readonly call: { readonly name: string; readonly arguments: JsonObject }) {}

  private respond(request: ModelRequest): ModelResponse {
    if (SKEPTIC_AGENT_IDS.has(request.agent.id)) return SKEPTIC_RESPONSE;
    if (
      request.messages.some((message) => message.role === "tool" && message.toolCallId === "del-1")
    ) {
      return { content: "done." };
    }
    return {
      content: "",
      toolCalls: [{ id: "del-1", name: this.call.name, arguments: this.call.arguments }],
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

describe("live controller — the tool row while its approval card is open", () => {
  let ws: string | undefined;
  let controller: ChatTuiController | undefined;
  afterEach(async () => {
    if (controller !== undefined) {
      await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
      controller = undefined;
    }
    if (ws !== undefined) {
      await rm(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
      ws = undefined;
    }
  });

  const deleteNote = { name: "file_delete", arguments: { path: "note.txt" } };
  const inlineShell = { name: "shell", arguments: { command: "python3 -c 'print(1)'" } };
  it.each([
    ["deny", deleteNote],
    ["once", deleteNote],
    ["deny", inlineShell],
  ] as const)(
    "reads awaiting approval, not queued, until the card is answered (%s, %j)",
    async (answer, call) => {
      ws = await mkdtemp(path.join(tmpdir(), "omega-awaiting-row-"));
      execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
      await writeFile(path.join(ws, "note.txt"), "x\n");
      const tools: TuiTool[] = [];
      const status: Partial<TuiStatus>[] = [];
      const statesAtCard: string[] = [];
      const live = createLiveTuiController({
        io: {
          provider: new CallOnceProvider(call),
          memory: new InMemoryMemoryStore(),
          workspace: ws,
        },
        args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
        workspaceRoot: ws,
      });
      controller = live;
      const h: TuiEventHandlers = {
        onMessage: () => {},
        onStreamDelta: () => {},
        onStreamEnd: () => {},
        onTool: (tool) => {
          tools.push(tool);
        },
        onThinking: () => {},
        onStatus: (next) => status.push(next),
        onApproval: (request: TuiApprovalRequest) => {
          setTimeout(() => {
            statesAtCard.push(
              ...tools.filter((tool) => tool.id === "del-1").map((tool) => tool.state),
            );
            live.resolveApproval(request.id, answer);
          }, 20);
        },
        onModelOptions: () => {},
        onSocietyTree: () => {},
        onExit: () => {},
      };
      await live.start(h);
      live.setWorkflowMode?.("direct");
      live.submit("delete note.txt");

      await vi.waitFor(
        () => {
          expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(
            true,
          );
        },
        { timeout: 20_000 },
      );

      expect(statesAtCard.at(-1)).toBe("awaiting-approval");
      const states = tools.filter((tool) => tool.id === "del-1").map((tool) => tool.state);
      const held = states.indexOf("awaiting-approval");
      expect(held).toBeGreaterThan(-1);
      // Answered: back to queued, then a terminal state; never left awaiting.
      expect(states[held + 1]).toBe("queued");
      expect(["ok", "failed"]).toContain(states.at(-1));
    },
  );
});
