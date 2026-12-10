// Agents asking agents in an Omega agent: with askAgents, the main agent is offered ask_agent and ask_agent_result over the
// host's directory; an asked agent's approval wait surfaces as an approval naming it and suspends a durable session at the
// ask call, and the resume's decision reaches the asked agent. Deterministic: a function model and an in-test directory;
// the agents are invented.
import { afterEach, describe, expect, it } from "vitest";
import { AskAgentApprovalPending, type AskAgentDirectory, type AskAgentRunRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { call, cleanup, toolText, workspace } from "./phase3.fixture.js";
import type { CreateOmegaAgentOptions, OmegaAgentEvent, OmegaAgentHandle, OmegaAgentRunResult } from "./types.js";

const dirs: string[] = [];
const handles: OmegaAgentHandle[] = [];
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); await cleanup(dirs); });
async function open(options: CreateOmegaAgentOptions) {
  const handle = await createOmegaAgent(options); handles.push(handle); return handle;
}
async function collect(stream: AsyncIterable<OmegaAgentEvent>): Promise<{ events: OmegaAgentEvent[]; result: OmegaAgentRunResult }> {
  const events: OmegaAgentEvent[] = [];
  for await (const event of stream) events.push(event);
  const last = events.at(-1);
  if (last?.type !== "finish") throw new Error("no finish event");
  return { events, result: last.result };
}

/** The main agent asks `agent` once, then reports what came back. */
function asker(agent: string, request: string) {
  return functionModel({ id: "ask-agents-fixture", respond(model) {
    const answered = model.messages.some((message) => message.role === "tool" && message.toolCallId === "ask-1");
    return answered ? `parent received: ${toolText(model, "ask-1")}` : { toolCalls: [call("ask-1", "ask_agent", { agent, request })] };
  } });
}

/** A directory of one agent; the vault keeper stops at an approval until a decision comes back with its resume. */
function directory() {
  const runs: AskAgentRunRequest[] = [];
  const dir: AskAgentDirectory = {
    resolve: (ref) => ref === "ledger-keeper" ? [{ id: "ledger-keeper", name: "Ledger Keeper" }] : ref === "vault-keeper" ? [{ id: "vault-keeper", name: "Vault Keeper" }] : [],
    async run(target, request) {
      runs.push(request);
      if (target.id === "ledger-keeper") return { status: "done", answer: "The ledger shows 12 crates.", runId: "run_ledger", traceId: "trace_ledger" };
      if (request.resume === undefined) throw new AskAgentApprovalPending({ step: "open-vault" }, new Error("Vault Keeper needs approval to open the vault."));
      return { status: "done", answer: request.decision === true ? "Vault opened: 12 crates." : "Not opened: the approval was refused.", runId: "run_vault", traceId: "trace_vault" };
    }
  };
  return { dir, runs };
}

describe("createOmegaAgent({ askAgents })", () => {
  it("offers the ask tools over the host's directory and returns the asked agent's answer", async () => {
    const root = await workspace(dirs);
    const { dir, runs } = directory();
    const model = asker("ledger-keeper", "How many crates does the ledger show?");
    const handle = await open({ workspaceRoot: root, provider: model, askAgents: { directory: dir } });
    const result = await handle.run({ task: "Count the crates." });
    expect(result.status).toBe("completed");
    expect(result.output).toContain("The ledger shows 12 crates.");
    expect((model.requests[0]?.tools ?? []).map((tool) => tool.name)).toEqual(expect.arrayContaining(["ask_agent", "ask_agent_result"]));
    expect(runs[0]?.caller).toMatchObject({ agentId: "omega-agents-application", depth: 0 });
  });

  it("without askAgents, an agent with handoff specialists is offered no ask tools", async () => {
    const root = await workspace(dirs);
    const model = functionModel({ id: "plain-fixture", respond: () => "done" });
    const handle = await open({ workspaceRoot: root, provider: model,
      handoffs: { specialists: [{ name: "reviewer", description: "Reviews files.", instructions: "Review the files." }] } });
    await handle.run({ task: "Say done." });
    expect((model.requests[0]?.tools ?? []).map((tool) => tool.name)).not.toContain("ask_agent");
  });

  it("an asked agent's approval wait suspends the durable session at the ask call, and the decision reaches the asked agent", async () => {
    const root = await workspace(dirs);
    const { dir, runs } = directory();
    const handle = await open({ workspaceRoot: root, provider: asker("vault-keeper", "Open the vault and count the crates."), durableApprovals: true, askAgents: { directory: dir } });
    const { events, result } = await collect(handle.stream({ task: "Count the crates in the vault.", sessionId: "asks" }));
    expect(result.status, result.error).toBe("suspended");
    expect(result.pendingApproval?.requests).toEqual([expect.objectContaining({ callId: "ask-1", toolName: "ask_agent" })]);
    expect(events).toContainEqual(expect.objectContaining({ type: "approval", agent: "vault-keeper", request: expect.objectContaining({ callId: "ask-1", toolName: "ask_agent" }) }));

    expect(result.session?.execution).toBe("suspended");
    const resumed = await handle.run({ sessionId: "asks", resume: { approvalId: result.pendingApproval!.approvalId, decisions: { "ask-1": true } } });
    expect(resumed.status, resumed.error).toBe("completed");
    expect(resumed.output).toContain("Vault opened: 12 crates.");
    expect(runs.at(-1)).toMatchObject({ resume: { step: "open-vault" }, decision: true });
  });

  it("a refused decision reaches the asked agent as decision false", async () => {
    const root = await workspace(dirs);
    const { dir, runs } = directory();
    const handle = await open({ workspaceRoot: root, provider: asker("vault-keeper", "Open the vault."), durableApprovals: true, askAgents: { directory: dir } });
    const first = await handle.run({ task: "Open the vault.", sessionId: "asks-refused" });
    expect(first.status, first.error).toBe("suspended");
    const resumed = await handle.run({ sessionId: "asks-refused", resume: { approvalId: first.pendingApproval!.approvalId, decisions: { "ask-1": false } } });
    expect(resumed.status, resumed.error).toBe("completed");
    expect(resumed.output).toContain("Not opened");
    expect(runs.at(-1)).toMatchObject({ decision: false });
  });

  it("without durableApprovals the ask fails with ask_needs_approval", async () => {
    const root = await workspace(dirs);
    const { dir } = directory();
    const handle = await open({ workspaceRoot: root, provider: asker("vault-keeper", "Open the vault."), askAgents: { directory: dir } });
    const result = await handle.run({ task: "Open the vault." });
    expect(result.status).toBe("completed");
    expect(result.output).toContain("ask_needs_approval");
  });
});
