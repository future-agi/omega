import { execFile } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent, readOmegaAgentSession, type CreateOmegaAgentOptions } from "./index.js";
import { agentId, call, cleanup, workspace } from "./phase3.fixture.js";

const dirs: string[] = [];
afterEach(() => cleanup(dirs));
const root = fileURLToPath(new URL("../../../..", import.meta.url));
const agents = pathToFileURL(path.join(root, "packages/agent-harness/dist/agents/index.js")).href;
const testing = pathToFileURL(path.join(root, "packages/core/dist/testing.js")).href;
const script = `
import { createOmegaAgent, readOmegaAgentSession } from ${JSON.stringify(agents)};
import { functionModel } from ${JSON.stringify(testing)};
const config = JSON.parse(process.argv[1]);
const call = (id, name, args) => ({ id, name, arguments: args });
const target = { name: "writer", description: "Writes the report", instructions: "Finish the report.", tools: ["file_read", "file_write", "omega_todo"] };
let historySeen = false;
const provider = functionModel({ respond(request) {
  const has = id => request.messages.some(m => m.toolCallId === id);
  if (config.mode === "continue") {
    historySeen = has("report") && has("route") && has("plan");
    return "Continued without replaying the write.";
  }
  if (config.dimension) {
    if (request.agent.id === "omega-agents-application") {
      if (!has("checkpoint")) return { toolCalls: [call("checkpoint", "file_write", { path: "checkpoint.txt", content: "approved once" })] };
      return { toolCalls: [call("route", "omega_handoff", { agent: "writer", reason: "Finish the report" })] };
    }
    return { toolCalls: [call("overflow", "file_write", { path: "overflow.txt", content: "must never write" })] };
  }
  if (request.agent.id === "omega-agents-application") {
    if (!has("plan")) return { toolCalls: [call("plan", "omega_todo", { action: "add", title: "Verify report.txt" })] };
    return { toolCalls: [call("route", "omega_handoff", { agent: "writer", reason: "Finish the report" })] };
  }
  if (!has("private")) return { toolCalls: [call("private", "file_read", { path: ".omega/agents/sessions" })] };
  if (!has("report")) return { toolCalls: [call("report", "file_write", { path: "report.txt", content: "One durable report" })] };
  return "The writer finished the report.";
} });
const suspendedRun = config.dimension && !config.resume;
const handle = await createOmegaAgent({ provider, workspaceRoot: config.workspaceRoot,
  handoffs: { specialists: [target] }, durableApprovals: Boolean(config.dimension),
  // maxTurns is explicit: with only maxModelCalls 2, createOmegaAgent derives maxTurns 1, which makes call 2 the
  // tool-free final-response call, so the handoff this case transfers on would never run.
  ...(config.dimension ? { maxTurns: 12, maxModelCalls: suspendedRun && config.dimension === "model_calls" ? 2 : 100,
    maxToolCalls: suspendedRun && config.dimension === "tool_calls" ? 2 : 100 } : {}),
  approval: () => config.dimension ? "suspend" : true });
try {
  const input = config.resume ? { sessionId: config.sessionId, resume: { approvalId: config.approvalId, decisions: { checkpoint: true } } }
    : config.sessionId ? { sessionId: config.sessionId, task: "Continue" } : "Prepare the report";
  const events = [];
  for await (const event of handle.stream(input)) events.push(event);
  const result = events.at(-1).result;
  console.log(JSON.stringify({ handleId: handle.sessionId, result, events, historySeen,
    providerAgents: provider.requests.map(r => r.agent.id),
    snapshot: await readOmegaAgentSession(config.workspaceRoot, result.sessionId) }));
} finally { await handle.close(); }
`;

async function processRun(config: Record<string, unknown>) {
  const home = await workspace(dirs, "omega-composition-home-");
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(config)], {
    env: { PATH: path.dirname(process.execPath), HOME: home, XDG_CONFIG_HOME: home }, timeout: 25_000, maxBuffer: 4_000_000
  });
  return JSON.parse(stdout);
}

it("an automatic session spans native handoffs, private storage, todos and artifact history across a fresh process", async () => {
  const workspaceRoot = await workspace(dirs);
  const first = await processRun({ workspaceRoot });
  expect(first.handleId).toEqual(expect.any(String));
  expect(first.result).toMatchObject({ status: "completed", persistence: "local", sessionId: first.handleId,
    session: { id: first.handleId, durable: true }, activeAgent: "writer", handoffs: [{ to: "writer" }] });
  expect(first.events).toContainEqual(expect.objectContaining({ type: "tool-result", agent: "writer", tool: "file_read", ok: false }));
  expect(first.result.todos.items).toHaveLength(1);
  expect(first.result.todos.items[0].title).toBe("Verify report.txt");
  expect(await readdir(path.join(workspaceRoot, ".omega", "agents", "sessions"))).toHaveLength(1);
  expect(await readFile(path.join(workspaceRoot, "report.txt"), "utf8")).toBe("One durable report");
  const continued = await processRun({ workspaceRoot, mode: "continue", sessionId: first.handleId });
  expect(continued.result).toMatchObject({ status: "completed", sessionId: first.handleId,
    session: { durable: true, restoredMessages: first.result.session.messages } });
  expect(continued.historySeen).toBe(true);
  expect(continued.result.todos).toEqual(first.result.todos);
  expect(continued.result.toolCalls).toBe(0);
  expect(continued.snapshot.transcript.filter((m: { toolCallId?: string }) => m.toolCallId === "report")).toHaveLength(1);
  expect(await readdir(path.join(workspaceRoot, ".omega", "agents", "sessions"))).toHaveLength(1);
}, 60_000);

it.each(["model_calls", "tool_calls"])("an automatic suspended session retains its %s budget across fresh-process resume and native transfer", async (dimension) => {
  const workspaceRoot = await workspace(dirs);
  const first = await processRun({ workspaceRoot, dimension });
  expect(first.handleId).toEqual(expect.any(String));
  expect(first.result).toMatchObject({ status: "suspended", persistence: "local", sessionId: first.handleId, modelCalls: 1 });
  expect(await readdir(workspaceRoot)).not.toContain("checkpoint.txt");
  // The new handle asks for 100 calls; the persisted invocation must still enforce its original cap of two.
  const resumed = await processRun({ workspaceRoot, dimension, resume: true, sessionId: first.handleId,
    approvalId: first.result.pendingApproval.approvalId });
  expect(resumed.result).toMatchObject({ status: "budget_exhausted", sessionId: first.handleId,
    activeAgent: "writer", handoffs: [{ to: "writer" }], budget: { dimension, limit: 2 } });
  expect(await readFile(path.join(workspaceRoot, "checkpoint.txt"), "utf8")).toBe("approved once");
  expect(await readdir(workspaceRoot)).not.toContain("overflow.txt");
  expect(resumed.providerAgents).toEqual(dimension === "model_calls" ? ["omega-agents-application"] : ["omega-agents-application", "writer"]);
  expect(resumed.result.modelCalls).toBe(dimension === "model_calls" ? 2 : 3);
  expect(resumed.snapshot.transcript.filter((m: { toolCallId?: string }) => m.toolCallId === "checkpoint")).toHaveLength(1);
  expect(await readdir(path.join(workspaceRoot, ".omega", "agents", "sessions"))).toHaveLength(1);
}, 60_000);

it("delegated children and a handoff target consume the same model-call ledger in the default durable session", async () => {
  const workspaceRoot = await workspace(dirs);
  const provider = functionModel({ respond(request) {
    if (agentId(request) !== "omega-agents-application") return "Child result";
    if (!request.messages.some((m) => m.toolCallId === "east")) return { toolCalls: [
      call("east", "omega_delegate", { agent: "east", task: "Inspect east" }),
      call("west", "omega_delegate", { agent: "west", task: "Inspect west" })] };
    return { toolCalls: [call("route", "omega_handoff", { agent: "writer", reason: "Finish" })] };
  } });
  // Keep the test executable at B2: the old API ignores the handoffs property rather than failing import/type loading.
  const options = { provider, workspaceRoot, maxModelCalls: 4,
    delegation: { subagents: ["east", "west"].map((name) => ({ name, description: name, instructions: "Inspect", tools: [] })) },
    handoffs: { specialists: [{ name: "writer", description: "Writer", instructions: "Finish", tools: [] }] } } as CreateOmegaAgentOptions;
  const handle = await createOmegaAgent(options);
  try {
    const result = await handle.run("Delegate, then transfer");
    expect(result).toMatchObject({ status: "budget_exhausted", persistence: "local", session: { durable: true },
      modelCalls: 4, activeAgent: "writer", handoffs: [{ to: "writer" }], budget: { dimension: "model_calls", limit: 4 } });
    expect(provider.calls).toBe(4);
    expect(provider.requests.map(agentId)).not.toContain("writer");
    expect(result.delegations?.map((record) => record.status)).toEqual(["completed", "completed"]);
    expect(JSON.stringify(await readOmegaAgentSession(workspaceRoot, result.sessionId))).toContain("omega_delegate");
    expect(await readdir(path.join(workspaceRoot, ".omega", "agents", "sessions"))).toHaveLength(1);
  } finally { await handle.close(); }
});
