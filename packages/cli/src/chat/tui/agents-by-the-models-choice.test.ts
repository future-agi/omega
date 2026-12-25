/**
 * In the full-screen chat no word of a message starts agents. A question about the society is one ordinary model request
 * with the same tools as any other message, and an order in plain words runs a task tree because the model calls it.
 *
 * Before, "using socity, cn u run 1500 agents at once?" matched the patterns for an order: Omega called `run_task_tree`
 * itself, asked for approval and started a background researcher. The model here is an in-process scripted provider.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { STARTS_AGENTS } from "../tool-surface.js";
import type {
  ChatTuiController,
  TuiApprovalRequest,
  TuiEventHandlers,
  TuiStatus,
  TuiTool,
} from "./types.js";

const QUESTIONS = [
  "using socity, cn u run 1500 agents at once?",
  "can you use background agents for this kind of thing or not",
  "puedes usar sub-agents?",
];
/** The three tools that start agents. Each says so first, and that a question about agents is answered in words. */
const STARTERS = ["run_task_tree", "start_background_task", "delegate_to_society"];
const ORDER = "use the society to compare these five libraries";

/** Answers in words, or, for the order, looks the tool up and calls it as a model would. */
class ScriptedProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly chat: ModelRequest[] = [];
  readonly others: string[] = [];
  private response(request: ModelRequest): ModelResponse {
    if (request.agent.id !== "omega-chat") {
      this.others.push(request.agent.id);
      return { content: '{"mode":"single","rationale":"one step"}' };
    }
    this.chat.push(request);
    const text = request.messages.map((message) => String(message.content)).join("\n");
    const called = request.messages
      .flatMap((message) => message.toolCalls ?? [])
      .map((call) => call.name);
    if (!text.includes(ORDER) || called.includes("run_task_tree"))
      return { content: "answered in words" };
    return {
      content: "",
      toolCalls: [
        called.includes("tool_search")
          ? {
              id: "order-2",
              name: "run_task_tree",
              arguments: { task: ORDER, route: "elastic", maxMembers: 5 },
            }
          : { id: "order-1", name: "tool_search", arguments: { names: [...STARTERS] } },
      ],
    };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: String(response.content) };
    yield { kind: "model.stream.completed", response };
  }
}

describe("agents start by the model's choice in the full-screen chat", () => {
  let workspace: string;
  let home: string;
  const controllers: ChatTuiController[] = [];
  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), "omega-model-choice-"));
    writeFileSync(path.join(workspace, "index.ts"), "export const answer = 42;\n", "utf8");
    home = mkdtempSync(path.join(tmpdir(), "omega-model-choice-home-"));
    vi.stubEnv("OMEGA_HOME", home);
    vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, "brain"));
    vi.stubEnv("OMEGA_CHAT_ORGANISM_AUTO", undefined);
    vi.stubEnv("OMEGA_CHAT_TOOL_SURFACE", undefined);
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "fixture-trusted",
      env: process.env,
    });
  });
  afterEach(async () => {
    for (const controller of controllers.splice(0))
      await (controller.shutdown?.() ?? controller.stop());
    vi.unstubAllEnvs();
    await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  const send = async (text: string) => {
    const provider = new ScriptedProvider();
    const deltas: string[] = [];
    const status: Partial<TuiStatus>[] = [];
    const tools: TuiTool[] = [];
    const approvals: string[] = [];
    const handlers: TuiEventHandlers = {
      onMessage: () => {},
      onStreamDelta: (delta) => deltas.push(delta),
      onStreamEnd: () => {},
      onTool: (tool) => tools.push(tool),
      onThinking: () => {},
      onStatus: (next) => status.push(next),
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
      onApproval: (request: TuiApprovalRequest) => {
        approvals.push(request.command);
        void controller.resolveApproval(request.id, "once");
      },
    };
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace },
      args: ["--model", "fixture"],
      workspaceRoot: workspace,
    });
    controllers.push(controller);
    await controller.start(handlers);
    controller.submit(text);
    await vi.waitFor(() => expect(deltas.join("")).toContain("answered in words"), {
      timeout: 60_000,
    });
    await vi.waitFor(() => expect(status.some((entry) => entry.settledTurn === true)).toBe(true), {
      timeout: 60_000,
    });
    return { provider, tools, approvals, status };
  };
  const offered = (request: ModelRequest) => (request.tools ?? []).map((tool) => tool.name);

  it("answers a question about agents in words: one request, the tools of any other message, nothing planned or started", async () => {
    const plain = await send("what does index.ts export?");
    for (const question of QUESTIONS) {
      const run = await send(question);
      expect(run.provider.chat.length, question).toBe(1);
      const system = run.provider.chat[0]!.messages.find((message) => message.role === "system");
      expect(String(system?.content).match(/^# Agents$/gmu), question).toHaveLength(1);
      expect(run.provider.others, question).toEqual(plain.provider.others);
      expect(offered(run.provider.chat[0]!), question).toEqual(offered(plain.provider.chat[0]!));
      expect(
        run.provider.chat[0]!.messages.filter((message) => message.role === "developer"),
        question,
      ).toEqual(plain.provider.chat[0]!.messages.filter((message) => message.role === "developer"));
      expect(run.tools, question).toEqual([]);
      expect(run.approvals, question).toEqual([]);
      expect(
        run.status.map((entry) => entry.workflow?.suggestedTool).filter(Boolean),
        question,
      ).toEqual([]);
    }
  }, 240_000);

  it("runs an order in plain words when the model calls the tool, which it finds with tool_search", async () => {
    const run = await send(ORDER);
    expect(offered(run.provider.chat[0]!)).toContain("tool_search");
    expect(offered(run.provider.chat[0]!).filter((name) => STARTERS.includes(name))).toEqual([]);
    const found = run.provider.chat[1]!.tools.filter((tool) => STARTERS.includes(tool.name));
    expect(found.map((tool) => tool.name).sort()).toEqual([...STARTERS].sort());
    for (const tool of found)
      expect(tool.description.startsWith(STARTS_AGENTS), tool.name).toBe(true);
    // A default must not read like a ceiling: a model took "6 unless set" for the largest team.
    const members = JSON.stringify(
      found.find((tool) => tool.name === "run_task_tree")?.inputSchema,
    );
    expect(members).toContain("How many members the team may have. No limit");
    expect(run.tools.some((tool) => tool.id === "order-2" && tool.state === "ok")).toBe(true);
  }, 240_000);
});
