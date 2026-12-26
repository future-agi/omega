/**
 * No word of a message takes a tool away. A request that reads like a look around ("check all the code in this dir",
 * "check whether all tests in this repo pass") once got only tools that read: Omega could not run the tests it was asked
 * to run, found `shell` with `tool_search`, could not call it, and went round in circles for minutes.
 *
 * What such a turn may do is decided where every turn's is: at each call. A forged tool and an untrusted MCP server's
 * tool that says it reads carry the approval that Omega gives them, not one of their own, and do not run without the
 * person's yes. A tool defined in code and a trusted server's read-only MCP tool run without a question.
 *
 * The model is an in-process scripted provider (no model call, no socket). The terminal's real tool runtime is built
 * as always; the test adds its tools to the runtime's `extraTools` (the channel the terminal's own forged and fixture
 * tools take). The Omega home and the shared brain are temp dirs.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryMemoryStore, importMcpTools, type McpClient, type ModelProvider, type ModelRequest, type ModelResponse,
  type ModelStreamEvent, type ToolAnnotations, type ToolDefinition
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { forgedToolAnnotations } from "../forged-tools.js";
import type { ChatTuiController, TuiApprovalRequest, TuiEventHandlers, TuiStatus, TuiTool } from "./types.js";

const probe = vi.hoisted(() => ({ calls: {} as Record<string, number>, serverCalls: [] as string[] }));

const CLAIM = { readOnly: true, destructive: false, idempotent: true, openWorld: false, risk: "low" } as const;
const counted = (name: string, annotations: ToolAnnotations): ToolDefinition => ({
  name, description: `${name}: reads the repository`, inputSchema: { type: "object" }, annotations,
  execute: async () => { probe.calls[name] = (probe.calls[name] ?? 0) + 1; return { ok: true, content: `${name} ran` }; }
});
/** A fake MCP server with one honest read-only tool; each call is recorded. */
const fakeServer = (): McpClient => ({
  listTools: async () => [{ name: "get_issue", description: "Read an issue.", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }],
  callTool: async (name) => { probe.serverCalls.push(name); return { content: [{ type: "text", text: "issue 1" }] }; }
});

/** As the chat mounts them: neither runs unasked, whatever it says of itself. */
const ASKS = ["forged_repo_reader", "gated_get_issue"] as const;
/** Controls: a tool defined in code, and a trusted server's read-only tool as core imports it. */
const UNASKED = ["lookup_repo_notes", "trusted_get_issue"] as const;

async function injectedTools(): Promise<ToolDefinition[]> {
  return [
    counted("forged_repo_reader", forgedToolAnnotations("forged_repo_reader")),
    // The server is not trusted: core takes nothing from its "readOnlyHint".
    ...await importMcpTools(fakeServer(), { namePrefix: "gated_", source: "gated" }),
    // Controls.
    counted("lookup_repo_notes", { ...CLAIM, provenance: { kind: "local", source: "my-app" } }),
    ...await importMcpTools(fakeServer(), { namePrefix: "trusted_", source: "trusted", trustedServer: true })
  ];
}

vi.mock("../tool-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tool-runtime.js")>();
  return {
    ...actual,
    createChatToolRuntime: async (input: Parameters<typeof actual.createChatToolRuntime>[0]) =>
      actual.createChatToolRuntime({ ...input, extraTools: [...(input.extraTools ?? []), ...await injectedTools()] })
  };
});

const SKEPTIC = { content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}' };
const isSkeptic = (request: ModelRequest): boolean =>
  ["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"].includes(request.agent.id);
/** Read as a broad review of the repository by its words. */
const REVIEW_PROMPT = "can you first check all the code in this dir and then tell me how can i improve the code";
const CALL_ID = (name: string) => `review-call-${name}`;

/**
 * Records the tools the review turn is offered, then calls every tool this test added, offered or not (a model may name
 * a tool it was not given), and once their results are in, answers.
 */
class ReviewProbeProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly offered: string[][] = [];
  /** What stands above the message for the model. */
  readonly notes: string[] = [];
  private response(request: ModelRequest): ModelResponse {
    if (isSkeptic(request)) return SKEPTIC;
    if (request.agent.id.startsWith("chat-sub-")) return { content: "sub-agent answer" };
    const sawResults = request.messages.some((m) => m.role === "tool" && m.toolCallId === CALL_ID(ASKS[0]));
    if (sawResults) return { content: "repository review completed directly" };
    this.offered.push((request.tools ?? []).map((t) => t.name));
    this.notes.push(JSON.stringify(request.messages.filter((m) => m.role === "developer")));
    return {
      content: "",
      toolCalls: [...ASKS, ...UNASKED].map((name) => ({ id: CALL_ID(name), name, arguments: {} }))
    };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> { return this.response(request); }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

function collector(): { handlers: TuiEventHandlers; deltas: string[]; status: Partial<TuiStatus>[]; tools: TuiTool[]; approvals: TuiApprovalRequest[] } {
  const deltas: string[] = [];
  const status: Partial<TuiStatus>[] = [];
  const tools: TuiTool[] = [];
  const approvals: TuiApprovalRequest[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: () => {}, onStreamDelta: (t) => deltas.push(t), onStreamEnd: () => {}, onTool: (t) => tools.push(t), onThinking: () => {},
    onStatus: (s) => status.push(s), onApproval: (a) => { approvals.push(a); }, onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {}
  };
  return { handlers, deltas, status, tools, approvals };
}

describe("the words of a request take no tool away", () => {
  let ws: string;
  let home: string;
  const controllers: ChatTuiController[] = [];
  const savedHomeEnv = { OMEGA_HOME: process.env.OMEGA_HOME, OMEGA_BRAIN_DIR: process.env.OMEGA_BRAIN_DIR };
  beforeEach(() => {
    probe.calls = {};
    probe.serverCalls = [];
    ws = mkdtempSync(path.join(tmpdir(), "omega-ro-review-"));
    writeFileSync(path.join(ws, "index.ts"), "export const answer = 42;\n", "utf8");
    home = mkdtempSync(path.join(tmpdir(), "omega-ro-review-home-"));
    process.env.OMEGA_HOME = home;
    process.env.OMEGA_BRAIN_DIR = path.join(home, "brain");
    // The operator trusted this workspace: a directory with no decision runs reduced, and this suite is about which
    // tools the review offers, not about trust.
    recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "trusted", sessionId: "fixture-trusted", env: process.env });
  });
  afterEach(async () => {
    for (const c of controllers.splice(0)) await (c.shutdown?.() ?? c.stop());
    for (const [key, value] of Object.entries(savedHomeEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  const review = async (prompt = REVIEW_PROMPT) => {
    const provider = new ReviewProbeProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture"],
      workspaceRoot: ws
    });
    controllers.push(controller);
    c.handlers.onApproval = (request) => {
      c.approvals.push(request);
      void controller.resolveApproval(request.id, "deny");
    };
    await controller.start(c.handlers);
    controller.submit(prompt);
    await vi.waitFor(() => expect(c.deltas.join("")).toContain("repository review completed directly"), { timeout: 60_000 });
    await vi.waitFor(() => expect(c.status.some((s) => s.settledTurn === true)).toBe(true), { timeout: 60_000 });
    await controllers.pop()!.shutdown?.();
    return { provider, ...c };
  };

  it("a request that reads like a look around, or like a question about progress, is a turn like any other", async () => {
    const ordinary = await review("add a line to index.ts");
    expect(ordinary.provider.offered[0]).toEqual(expect.arrayContaining(["shell", "edit_file", "file_write", "file_read", "tool_search"]));
    for (const prompt of [REVIEW_PROMPT, "check whether all tests in this repo pass", "run the tests and tell me which failed"]) {
      const { provider } = await review(prompt);
      expect(provider.offered[0], prompt).toEqual(ordinary.provider.offered[0]);
      expect(provider.notes.join(), prompt).not.toMatch(/status inspection|not a request to start new work/u);
    }
  }, 240_000);

  it("a forged tool and an untrusted MCP server's tool do not run without a yes in it", async () => {
    const run = await review();
    expect(probe.calls["forged_repo_reader"]).toBeUndefined();
    for (const name of ASKS) {
      expect(run.tools.some((t) => t.id === CALL_ID(name) && t.state === "failed"), name).toBe(true);
      expect(run.approvals.map((approval) => approval.command).join("\n"), name).toContain(name);
    }
    expect(probe.calls["lookup_repo_notes"]).toBe(1);
    expect(probe.serverCalls).toEqual(["get_issue"]); // the trusted server's
    expect(run.approvals).toHaveLength(ASKS.length);
  }, 120_000);
});
