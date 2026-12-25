import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  InMemoryDurableRunStore, InMemoryMemoryStore, OmegaRuntime,
  type ModelProvider, type ModelRequest, type ModelResponse
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";
import type { SocietyMemberToolEvent } from "../../society/tool-member-runner.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";

// Inject a deterministic member event at the actual controller's member-result sink, not at
// buildChatWorkflowTurnReceipt: the regression must exercise resolveFinalPresentation's merge.
const member = vi.hoisted(() => ({ emit: undefined as ((event: SocietyMemberToolEvent) => void) | undefined }));
vi.mock("../chat-autonomy-tools.js", async (original) => {
  const actual = await original<typeof import("../chat-autonomy-tools.js")>();
  return {
    ...actual,
    createChatAutonomyTools: (options: Parameters<typeof actual.createChatAutonomyTools>[0]) => {
      member.emit = options.onSocietyMemberToolResult;
      return actual.createChatAutonomyTools(options);
    }
  };
});

function response(request: ModelRequest): ModelResponse {
  if (JSON.stringify(request.messages).includes("VERDICT:")) {
    return { content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}' };
  }
  return { content: "cut answer", usage: { inputTokens: 60, outputTokens: 16, reasoningTokens: 1008, totalTokens: 1084 }, raw: { finishReason: "MAX_TOKENS" } };
}

describe("live TUI output-limit signal", () => {
  it("shows a capped first reply without sending its notice in the second turn's history", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "omega-tui-output-limit-history-"));
    execFileSync("git", ["-C", workspace, "init", "--quiet"]);
    const env = { HOME: workspace, OMEGA_HOME: path.join(workspace, ".omega"), OMEGA_BRAIN_DIR: path.join(workspace, "brain") };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    member.emit = undefined;
    const secondPrompt = "Explain the next idea.";
    const requests: ModelRequest[] = [];
    const respond = (request: ModelRequest): ModelResponse => {
      requests.push({ ...request, messages: structuredClone(request.messages) });
      if (!JSON.stringify(request.messages).includes("VERDICT:")
        && JSON.stringify(request.messages).includes(secondPrompt)) {
        return { content: "complete second answer", raw: { finishReason: "STOP" } };
      }
      // The first answer uses 1,008 reasoning + 16 visible tokens and ends at the output cap.
      return response(request);
    };
    const provider: ModelProvider = {
      id: "fixture", supports: ["text"],
      async generate(request) { return respond(request); },
      async *stream(request) {
        const answer = respond(request);
        yield { kind: "model.stream.delta", content: answer.content };
        yield { kind: "model.stream.completed", response: answer };
      }
    };
    // Observe the real runtime boundary without substituting its execution or output.
    const run = vi.spyOn(OmegaRuntime.prototype, "run");
    const messages: TuiMessage[] = [];
    const status: Partial<TuiStatus>[] = [];
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(), workspace, env },
      args: ["--model", "fixture", "--session", "output-limit-history", "--no-society-auto", "--max-retries", "0"],
      workspaceRoot: workspace
    });
    const handlers: TuiEventHandlers = {
      onMessage: (message) => { messages.push(message); }, onStreamDelta: () => {}, onStreamEnd: () => {},
      onTool: () => {}, onThinking: () => {}, onStatus: (next) => { status.push(next); }, onApproval: () => {},
      onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {}
    };
    try {
      await controller.start(handlers);
      controller.setWorkflowMode?.("direct");
      controller.submit("Explain the idea.");
      await vi.waitFor(() => {
        expect(messages.some((message) => message.role === "assistant"
          && message.text.startsWith("cut answer".repeat(3) + "\n\ntruncated: output limit\nThis answer is not complete."))).toBe(true);
        expect([...status].reverse().find((next) => next.busy !== undefined)?.busy).toBe(false);
        expect([...status].reverse().find((next) => next.workflowReceipt !== undefined)?.workflowReceipt?.outputTruncation)
          .toEqual({ reason: "output_limit", providerStopReason: "MAX_TOKENS" });
      }, { timeout: 20_000 });

      const firstTurnMessageCount = messages.length;
      const firstTurnRequestCount = requests.length;
      controller.submit(secondPrompt);
      await vi.waitFor(() => {
        expect(messages.slice(firstTurnMessageCount).some((message) => message.role === "assistant"
          && message.text === "complete second answer")).toBe(true);
        expect([...status].reverse().find((next) => next.busy !== undefined)?.busy).toBe(false);
      }, { timeout: 20_000 });
      const secondInput = run.mock.calls.map(([, input]) => input)
        .find((input) => JSON.stringify(input.input).includes(secondPrompt));
      expect(secondInput).toBeDefined();
      expect(secondInput?.history).toContainEqual({ role: "assistant", content: "cut answer".repeat(3) });
      expect(JSON.stringify(secondInput?.history)).not.toContain("truncated: output limit");
      const secondRequests = requests.slice(firstTurnRequestCount);
      expect(secondRequests.length).toBeGreaterThan(0);
      expect(secondRequests.some((request) => request.messages.some((message) => message.role === "assistant"
        && message.content === "cut answer".repeat(3)))).toBe(true);
      expect(JSON.stringify(secondRequests)).not.toContain("truncated: output limit");
      expect(messages.filter((message) => message.role === "assistant"
        && message.text.includes("truncated: output limit"))).toHaveLength(1);
      expect([...status].reverse().find((next) => next.workflowReceipt !== undefined)?.workflowReceipt?.outputTruncation)
        .toBeUndefined();
    } finally {
      await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
      run.mockRestore();
      vi.unstubAllEnvs();
      await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    }
  }, 60_000);

  it("keeps a cut answer on screen while the model goes on with it, and when it calls a tool instead", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "omega-tui-cut-answer-"));
    execFileSync("git", ["-C", workspace, "init", "--quiet"]);
    const env = { HOME: workspace, OMEGA_HOME: path.join(workspace, ".omega"), OMEGA_BRAIN_DIR: path.join(workspace, "brain") };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const length = { finishReason: "length" }, stop = { finishReason: "stop" };
    const replies: ModelResponse[] = [
      { content: "The keeper li", raw: length }, { content: "t the lamp.", raw: stop },
      { content: "I will look at the wor", raw: length },
      { content: "One moment.", toolCalls: [{ id: "list", name: "list_dir", arguments: { path: "." } }], raw: { finishReason: "tool_calls" } },
      { content: "Nothing there.", raw: stop }
    ];
    const respond = (request: ModelRequest): ModelResponse => JSON.stringify(request.messages).includes("VERDICT:")
      ? response(request) : replies.shift() ?? { content: "Unexpected.", raw: stop };
    const provider: ModelProvider = {
      id: "fixture", supports: ["text"],
      async generate(request) { return respond(request); },
      async *stream(request) {
        const answer = respond(request);
        yield { kind: "model.stream.delta", content: answer.content };
        yield { kind: "model.stream.completed", response: answer };
      }
    };
    const messages: TuiMessage[] = [];
    let live = "";
    const status: Partial<TuiStatus>[] = [];
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(), workspace, env },
      args: ["--model", "fixture", "--session", "cut-answer", "--no-society-auto", "--max-retries", "0", "--dangerously-allow-all-tools"],
      workspaceRoot: workspace
    });
    const handlers: TuiEventHandlers = {
      onMessage: (message) => { messages.push(message); if (message.liveStream === "discard") live = ""; }, onStreamDelta: (text) => { live += text; }, onStreamEnd: () => {},
      onTool: () => {}, onThinking: () => {}, onStatus: (next) => { status.push(next); }, onApproval: () => {},
      onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {}
    };
    const answered = async (text: string): Promise<void> => vi.waitFor(() => {
      expect(messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(text);
      expect([...status].reverse().find((next) => next.busy !== undefined)?.busy).toBe(false);
    }, { timeout: 20_000 });
    try {
      await controller.start(handlers);
      controller.setWorkflowMode?.("direct");
      controller.submit("Write one line.");
      await answered("The keeper lit the lamp.");
      expect(live).toBe("The keeper lit the lamp.");
      expect(messages.filter((message) => message.liveStream === "discard")).toEqual([]);
      live = "";
      controller.submit("What is in this folder?");
      await answered("Nothing there.");
      expect(live + messages.map((message) => message.text).join("\n")).toContain("I will look at the wor");
      expect(live).toContain("I will look at the wor");
    } finally {
      await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
      vi.unstubAllEnvs();
      await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    }
  }, 60_000);

  it.each([false, true])("qualifies the display and durable receipt (member tools=%s)", async (withMemberTools) => {
    const workspace = await mkdtemp(path.join(tmpdir(), "omega-tui-output-limit-"));
    execFileSync("git", ["-C", workspace, "init", "--quiet"]);
    const env = { HOME: workspace, OMEGA_HOME: path.join(workspace, ".omega"), OMEGA_BRAIN_DIR: path.join(workspace, "brain") };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    member.emit = undefined;
    let emitted = false;
    const respond = (request: ModelRequest): ModelResponse => {
      if (withMemberTools && !emitted && member.emit !== undefined) {
        emitted = true;
        member.emit({
          memberId: "worker", subtaskId: "inspect", objective: "Inspect design",
          result: { id: "member-result", name: "file_read", ok: true, content: "design notes" }
        });
      }
      return response(request);
    };
    const provider: ModelProvider = {
      id: "fixture", supports: ["text"],
      async generate(request) { return respond(request); },
      async *stream(request) {
        const answer = respond(request);
        yield { kind: "model.stream.delta", content: answer.content };
        yield { kind: "model.stream.completed", response: answer };
      }
    };
    const messages: TuiMessage[] = [];
    const status: Partial<TuiStatus>[] = [];
    const sessionStore = new InMemoryDurableRunStore();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), sessionStore, workspace, env },
      args: ["--model", "fixture", "--session", "output-limit", "--no-society-auto", "--max-retries", "0"],
      workspaceRoot: workspace
    });
    const handlers: TuiEventHandlers = {
      onMessage: (message) => { messages.push(message); }, onStreamDelta: () => {}, onStreamEnd: () => {},
      onTool: () => {}, onThinking: () => {}, onStatus: (next) => { status.push(next); }, onApproval: () => {},
      onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {}
    };
    const outcome = { reason: "output_limit", providerStopReason: "MAX_TOKENS" };
    try {
      await controller.start(handlers);
      controller.setWorkflowMode?.("direct");
      controller.submit("Explain the idea.");
      await vi.waitFor(async () => {
        const answer = messages.filter((message) => message.role === "assistant").map((message) => message.text).join("\n");
        expect(answer).toContain("cut answer");
        expect(answer).toContain("truncated: output limit");
        const receipt = [...status].reverse().find((next) => next.workflowReceipt !== undefined)?.workflowReceipt;
        expect(receipt?.outputTruncation).toEqual(outcome);
        const record = (await sessionStore.list()).find((item) => item.metadata?.chatSessionId === "output-limit");
        const persisted = record?.metadata?.workflowReceipt as unknown as ChatWorkflowTurnReceipt | undefined;
        expect(persisted?.outputTruncation).toEqual(outcome);
        if (withMemberTools) {
          expect(emitted).toBe(true);
          expect(receipt?.execution.memberTools?.length).toBeGreaterThan(0);
          expect(persisted?.execution.memberTools).toEqual(receipt?.execution.memberTools);
        }
      }, { timeout: 20_000 });
    } finally {
      await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
      vi.unstubAllEnvs();
      await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    }
  }, 45_000);
});
