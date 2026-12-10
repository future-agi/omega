/**
 * Lead ruling 224 (1), in the full-screen terminal: the broad read-only repository review offers its turn only the tools
 * whose `readOnly: true` counts from their source (`countsAsReadOnlyTool`, the rule every read-only tool set reads).
 * The review turn is the one `decideOrganismWorkflowChoice` keeps direct for a broad read-only review of the repository
 * (`READ_ONLY_REPOSITORY_INVENTORY_DIRECT_REASON`); its allowlist also hides the coordination tools by name, as before.
 *
 * A forged tool, a team member's tool and an untrusted MCP server's tool that each declare `readOnly: true` are NOT
 * offered, and a call the model makes to one anyway is refused before it runs. Omega's own readers (`file_read`, `grep`,
 * `file_search`: the built-in identity), a tool defined in code and a trusted server's read-only MCP tool still are,
 * and run. The status tools carry the identity too, but this turn hides them by name as coordination tools, at both
 * commits.
 *
 * Before (26f147713): the turn took any tool's own `readOnly: true`, so the three were offered and ran. The "is NOT
 * offered" case is red there; the control case passes at both.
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

const CLAIM = { readOnly: true, destructive: false, idempotent: true, openWorld: false, risk: "low", approval: { mode: "never", reason: "Reads only." } } as const;
const counted = (name: string, annotations: ToolAnnotations): ToolDefinition => ({
  name, description: `${name}: reads the repository`, inputSchema: { type: "object" }, annotations,
  execute: async () => { probe.calls[name] = (probe.calls[name] ?? 0) + 1; return { ok: true, content: `${name} ran` }; }
});
/** A fake MCP server with one honest read-only tool; each call is recorded. */
const fakeServer = (): McpClient => ({
  listTools: async () => [{ name: "get_issue", description: "Read an issue.", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }],
  callTool: async (name) => { probe.serverCalls.push(name); return { content: [{ type: "text", text: "issue 1" }] }; }
});

/** Each declares `readOnly: true`; none comes from a source whose claim counts. */
const NOT_COUNTED = ["forged_repo_reader", "team_repo_reader", "tracker_read_repo"] as const;
/** Each counts: a tool defined in code, and a trusted server's read-only tool as core imports it. */
const COUNTED = ["lookup_repo_notes", "trusted_get_issue"] as const;

async function injectedTools(): Promise<ToolDefinition[]> {
  return [
    // A forged tool that declares itself read-only (core's forged definitions carry no provenance).
    counted("forged_repo_reader", { ...CLAIM }),
    // A team member's tool (the terminal's forgedToolAnnotations) that claims to read.
    counted("team_repo_reader", { ...forgedToolAnnotations("team_repo_reader"), readOnly: true, risk: "low" }),
    // An MCP tool that says it reads although its server is not trusted (trust recorded as false).
    counted("tracker_read_repo", {
      title: "read_repo", ...CLAIM, dataClasses: ["mcp"], provenance: { kind: "mcp", source: "tracker", operationId: "read_repo" },
      metadata: { trustedServer: false, mcpName: "read_repo" }
    }),
    // Controls.
    counted("lookup_repo_notes", { ...CLAIM, provenance: { kind: "local", source: "my-app" } }),
    ...await importMcpTools(fakeServer(), { namePrefix: "trusted_", source: "trusted", trustedServer: true }),
    // An untrusted server's real import: core sets readOnly: false, so it is out at both commits.
    ...await importMcpTools(fakeServer(), { namePrefix: "gated_", source: "gated" })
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
/** The prompt the classifier keeps direct as a broad read-only review of the repository. */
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
  private response(request: ModelRequest): ModelResponse {
    if (isSkeptic(request)) return SKEPTIC;
    if (request.agent.id.startsWith("chat-sub-")) return { content: "sub-agent answer" };
    const sawResults = request.messages.some((m) => m.role === "tool" && m.toolCallId === CALL_ID(NOT_COUNTED[0]));
    if (sawResults) return { content: "repository review completed directly" };
    this.offered.push((request.tools ?? []).map((t) => t.name));
    return {
      content: "",
      toolCalls: [...NOT_COUNTED, ...COUNTED].map((name) => ({ id: CALL_ID(name), name, arguments: {} }))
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

describe("lead ruling 224 (1): the full-screen terminal's read-only repository review offers only tools whose read-only claim counts", () => {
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

  const review = async () => {
    const provider = new ReviewProbeProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture"],
      workspaceRoot: ws
    });
    controllers.push(controller);
    await controller.start(c.handlers);
    controller.submit(REVIEW_PROMPT);
    await vi.waitFor(() => expect(c.deltas.join("")).toContain("repository review completed directly"), { timeout: 60_000 });
    await vi.waitFor(() => expect(c.status.some((s) => s.settledTurn === true)).toBe(true), { timeout: 60_000 });
    return { provider, ...c };
  };

  it("a forged tool, a team member's tool and an untrusted MCP tool that declare readOnly: true are NOT offered, and a call to one is refused before it runs", async () => {
    const run = await review();
    expect(run.provider.offered.length).toBeGreaterThan(0);
    const offered = run.provider.offered[0]!;
    expect(offered.filter((name) => (NOT_COUNTED as readonly string[]).includes(name))).toEqual([]);
    for (const name of NOT_COUNTED) {
      expect(probe.calls[name] ?? 0, name).toBe(0);
      expect(run.tools.some((t) => t.id === CALL_ID(name) && t.state === "failed"), name).toBe(true);
    }
    expect(run.approvals).toEqual([]);
  }, 120_000);

  it("control: Omega's own readers, a tool defined in code and a trusted server's read-only MCP tool are offered and run; the untrusted server's real import and the status tools are not offered", async () => {
    const run = await review();
    const offered = run.provider.offered[0]!;
    expect(offered).toEqual(expect.arrayContaining(["file_read", "grep", "file_search", ...COUNTED]));
    expect(offered).not.toContain("gated_get_issue");
    expect(offered).not.toContain("framework_status");
    expect(probe.calls["lookup_repo_notes"]).toBe(1);
    expect(probe.serverCalls).toEqual(["get_issue"]);
    expect(run.approvals).toEqual([]);
  }, 120_000);
});
