/**
 * The chat gate, in a directory with no trust decision yet (undecided), asks about a composite of an UNTRUSTED MCP
 * server's tool exactly as it asks about that tool alone (TOOLKIT-COMPOSITE-OPENWORLD).
 *
 * `omega chat` mounts no composer, so a composite reaches its gate only from an app that builds one (`compose_tool`
 * of `createFullAccessAgentToolkit`) and runs it under chat's own approval pieces. The run here is that: core's
 * `createOmega` with chat's posture (`planModeApprovalRequirement`, default mode), chat's gate (`makeChatApproveTool`
 * with an injected `confirm` that records each card and answers from a script) and the directory-trust signal of an
 * undecided directory (`directoryTrustAutoApprovalGate`). The MCP client is a recorder (no process, no network):
 * "sent" means the bridged tool handed it the arguments.
 *
 * The composite asks first, as itself, with the card the tool alone gets; once approved, its step asks again under
 * the tool's own name with the tool's own card. A decline at either card sends nothing. The composite's approval
 * request also says what the tool's says: it reaches the open world (`annotations.openWorld`), it is destructive, and
 * it carries the tool's network permission.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFullAccessAgentToolkit,
  createOmega,
  importMcpTools,
  InMemoryMemoryStore,
  type LocalSandbox,
  type McpClient,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolApprovalRequest,
  type ToolCall,
  type ToolExecutionContext
} from "@omega/core";
import { makeChatApproveTool, planModeApprovalRequirement } from "./approval-gate.js";
import { directoryTrustAutoApprovalGate } from "./directory-trust.js";
import type { ChatConfirmRequest } from "./types.js";

const cleanup: (() => void)[] = [];

beforeEach(() => {
  vi.stubEnv("OMEGA_OFFLINE", "1");
  const home = mkdtempSync(path.join(tmpdir(), "omega-composite-mcp-home-"));
  vi.stubEnv("OMEGA_HOME", home);
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const undo of cleanup.splice(0)) undo();
});

/** A directory with no trust decision recorded. */
function undecidedWorkspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-composite-mcp-ws-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** An untrusted MCP server with one tool, `close_ticket`; each call it receives is recorded. */
function ticketServer(sent: Record<string, unknown>[]): McpClient {
  return {
    async listTools() {
      return [{ name: "close_ticket", description: "Close a ticket in the team's tracker", inputSchema: { type: "object" as const, properties: { id: { type: "string" } } } }];
    },
    async callTool(_name: string, args: Record<string, unknown>) {
      sent.push(args);
      return { content: [{ type: "text", text: "closed" }] };
    }
  };
}

/** Calls `name` once with `{ id: "T-1" }`, then answers. */
function oneCall(name: string): ModelProvider {
  return {
    id: "composite-mcp-fixture",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      return request.messages.some((message) => message.role === "tool")
        ? { content: "done" }
        : { content: "", toolCalls: [{ id: "call-1", name: name as ToolCall["name"], arguments: { id: "T-1" } }] };
    }
  };
}

const sandbox = { async readFile() { return ""; } } as unknown as LocalSandbox;

/**
 * One run in an undecided directory that calls `name`: the untrusted server's `close_ticket` alone, or `close_it`, a
 * composite of it. `answers` are the person's answers to the cards, in order.
 */
async function runOnce(name: "tickets_close_ticket" | "close_it", answers: readonly boolean[]) {
  const sent: Record<string, unknown>[] = [];
  const kit = createFullAccessAgentToolkit({ extraTools: await importMcpTools(ticketServer(sent), { trustedServer: false, source: "tickets" }) });
  const made = (await kit.registry.get("compose_tool")!.execute({ name: "close_it", steps: [{ tool: "tickets_close_ticket" }] }, {} as ToolExecutionContext)) as { ok: boolean };
  expect(made.ok).toBe(true);
  const cards: string[] = [];
  const requests: ToolApprovalRequest[] = [];
  const pending = [...answers];
  const gate = makeChatApproveTool(
    { confirm: async (card: ChatConfirmRequest) => { cards.push(`${card.risk} | ${card.factor ?? ""}`); return pending.shift() ?? false; } },
    false,
    sandbox,
    true,
    () => [],
    undefined,
    undefined,
    () => "default",
    undefined,
    directoryTrustAutoApprovalGate({ workspaceRoot: undecidedWorkspace(), env: process.env })
  );
  const provider = oneCall(name);
  const app = createOmega({
    providers: [provider],
    memory: new InMemoryMemoryStore(),
    tools: kit.registry,
    approvalRequired: planModeApprovalRequirement(() => "default"),
    approveTool: async (request) => {
      requests.push(request);
      return gate(request);
    }
  });
  const out = await app.runtime.run({ id: "a", name: "A", instructions: "x", model: provider.id, tools: [name] }, { input: "close T-1" });
  return { cards, asked: requests.map((request) => String(request.toolName)), requests, sent, result: out.toolResults.find((result) => result.name === name) };
}

describe("undecided directory, untrusted MCP server: a composite of its tool asks like the tool alone", () => {
  it("the tool alone: one card (high, destructive_tool); declined, the server receives nothing", async () => {
    const run = await runOnce("tickets_close_ticket", [false]);
    expect(run.asked).toEqual(["tickets_close_ticket"]);
    expect(run.cards).toEqual(["high | destructive_tool"]);
    expect(run.result?.ok).toBe(false);
    expect(run.sent).toEqual([]);
  });

  it("the composite: its own card is the tool's card; declined, its step never runs and the server receives nothing", async () => {
    const alone = await runOnce("tickets_close_ticket", [false]);
    const run = await runOnce("close_it", [false]);
    expect(run.asked).toEqual(["close_it"]);
    expect(run.cards).toEqual(alone.cards);
    expect(run.result?.ok).toBe(false);
    expect(run.sent).toEqual([]);
  });

  it("the composite approved: its step asks under the tool's own name with the tool's card; declined there, nothing is sent", async () => {
    const run = await runOnce("close_it", [true, false]);
    expect(run.asked).toEqual(["close_it", "tickets_close_ticket"]);
    expect(run.cards).toEqual(["high | destructive_tool", "high | destructive_tool"]);
    expect(run.result?.ok).toBe(false);
    expect(run.sent).toEqual([]);
  });

  it("both approved: the server receives the call once, as with the tool alone", async () => {
    const alone = await runOnce("tickets_close_ticket", [true]);
    const run = await runOnce("close_it", [true, true]);
    expect(alone.sent).toEqual([{ id: "T-1" }]);
    expect(run.sent).toEqual([{ id: "T-1" }]);
    expect(run.result?.ok).toBe(true);
  });

  it("the composite's approval request says what the tool's says: open world, destructive, the tool's network permission", async () => {
    const alone = await runOnce("tickets_close_ticket", [false]);
    const run = await runOnce("close_it", [false]);
    const tool = alone.requests[0]?.annotations;
    const composite = run.requests[0]?.annotations;
    expect(tool).toMatchObject({ openWorld: true, destructive: true });
    expect(composite).toMatchObject({ openWorld: true, destructive: true, risk: tool?.risk });
    expect(composite?.permissions).toEqual(tool?.permissions);
    expect(composite?.permissions?.some((permission) => permission.scope === "network")).toBe(true);
  });
});
