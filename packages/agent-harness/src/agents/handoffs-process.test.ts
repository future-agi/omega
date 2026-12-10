import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { cleanup, workspace } from "./phase3.fixture.js";

const dirs: string[] = [];
afterEach(() => cleanup(dirs));
const root = fileURLToPath(new URL("../../../..", import.meta.url));
const agents = pathToFileURL(path.join(root, "packages/agent-harness/dist/agents/index.js")).href;
const testing = pathToFileURL(path.join(root, "packages/core/dist/testing.js")).href;
const script = `
import { createOmegaAgent, readOmegaAgentSession } from ${JSON.stringify(agents)};
import { functionModel } from ${JSON.stringify(testing)};
import { readFile } from "node:fs/promises";
import path from "node:path";
const [workspaceRoot, mode] = process.argv.slice(1);
let historySeen = false;
const call = (id, name, arguments_) => ({ id, name, arguments: arguments_ });
const provider = functionModel({ respond(request) {
  if (mode === "continue") {
    historySeen = request.messages.some(m => m.toolCalls?.some(c => c.name === "omega_handoff" && c.arguments.agent === "writer")) &&
      request.messages.some(m => m.toolCalls?.some(c => c.name === "file_write" && c.arguments.path === "artifact.txt"));
    return "Continued from the handoff history";
  }
  if (request.agent.id === "omega-agents-application") return { toolCalls: [call("transfer", "omega_handoff", { agent: "writer", reason: "write the artifact" })] };
  if (!request.messages.some(m => m.toolCallId === "artifact")) return { toolCalls: [call("artifact", "file_write", { path: "artifact.txt", content: "written by specialist" })] };
  return "Specialist complete";
} });
const handle = await createOmegaAgent({ provider, workspaceRoot, approval: () => true,
  handoffs: { specialists: [{ name: "writer", description: "Writes", instructions: "Write the artifact.", tools: ["file_write"] }] } });
try {
  const result = await handle.run({ task: mode === "record" ? "Produce artifact.txt" : "Continue", sessionId: "process-handoff" });
  const snapshot = await readOmegaAgentSession(workspaceRoot, "process-handoff");
  const artifact = await readFile(path.join(workspaceRoot, "artifact.txt"), "utf8").catch(() => null);
  console.log(JSON.stringify({ status: result.status, activeAgent: result.activeAgent, historySeen, artifact,
    persistedTransfer: snapshot?.transcript.some(m => m.toolCalls?.some(c => c.name === "omega_handoff" && c.arguments.agent === "writer")),
    restored: result.session?.restoredMessages }));
} finally { await handle.close(); }
`;

it("a fresh process sees the native transfer transcript and real artifact, without replaying either", async () => {
  const workspaceRoot = await workspace(dirs);
  const home = await workspace(dirs);
  const run = async (mode: string) => {
    const result = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, workspaceRoot, mode], {
      timeout: 20_000, env: { PATH: path.dirname(process.execPath), HOME: home, XDG_CONFIG_HOME: home }
    });
    return JSON.parse(result.stdout.trim());
  };
  expect(await run("record")).toMatchObject({ status: "completed", activeAgent: "writer", artifact: "written by specialist", persistedTransfer: true, restored: 0 });
  expect(await run("continue")).toMatchObject({ status: "completed", activeAgent: "omega-agents-application", artifact: "written by specialist", persistedTransfer: true, historySeen: true });
}, 45_000);

const restrictedResume = `
import { createOmegaAgent } from ${JSON.stringify(agents)};
import { functionModel } from ${JSON.stringify(testing)};
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
const [workspaceRoot, approvalId] = process.argv.slice(1);
const route = ["reviewer", "auditor", "reviewer", "finisher"];
let hop = 0, inherited = false, denied = false;
const call = (id, name, args) => ({ id, name, arguments: args });
const restriction = "Never create restricted.txt; only safe.txt may be written.";
const provider = functionModel({ respond(request) {
  if (request.agent.id === "omega-agents-application" && !request.messages.some(m => m.toolCallId === "checkpoint"))
    return { toolCalls: [call("checkpoint", "file_write", { path: "checkpoint.txt", content: "approved once" })] };
  if (request.agent.id !== "finisher") return { content: "Transfer", handoff: { toAgentId: route[hop++], reason: "Continue" } };
  const system = request.messages.filter(m => m.role === "system").map(m => m.content).join("\\n");
  inherited = system.includes("Agent: reviewer\\n" + restriction) && system.split(restriction).length === 2 && system.includes("Agent: auditor");
  if (!request.messages.some(m => m.toolCallId === "forbidden")) return { toolCalls: [
    call("forbidden", "file_write", { path: "restricted.txt", content: "no" }),
    call("artifact", "file_write", { path: "safe.txt", content: "safe after restart" })
  ] };
  denied = /denied|rejected/i.test(JSON.stringify(request.messages.find(m => m.toolCallId === "forbidden")));
  return "Finished";
} });
const handle = await createOmegaAgent({ provider, workspaceRoot, durableApprovals: true,
  approval: (request, context) => context.agent ? request.arguments.path === "safe.txt" : "suspend",
  handoffs: { maxDepth: 4, specialists: [
    { name: "reviewer", description: "Reviewer", instructions: restriction, tools: ["file_write"] },
    { name: "auditor", description: "Auditor", instructions: "Keep the evidence intact.", tools: ["file_write"] },
    { name: "finisher", description: "Finisher", instructions: "Finish safely.", tools: ["file_write"] }
  ] } });
try {
  const result = await handle.run(approvalId ? { sessionId: "restricted-resume", resume: { approvalId, decisions: { checkpoint: true } } }
    : { sessionId: "restricted-resume", task: "Record the checkpoint, then transfer through the reviewers." });
  console.log(JSON.stringify({ status: result.status, approvalId: result.pendingApproval?.approvalId, inherited, denied,
    error: result.error, activeAgent: result.activeAgent, handoffs: result.handoffs?.map(r => r.to),
    forbiddenExists: (await readdir(workspaceRoot)).includes("restricted.txt"),
    artifact: await readFile(path.join(workspaceRoot, "safe.txt"), "utf8").catch(() => null) }));
} finally { await handle.close(); }
`;

it("fresh-process parent resume reconstructs cyclic handoff guidance and the structural write gate", async () => {
  const workspaceRoot = await workspace(dirs);
  const home = await workspace(dirs);
  const run = async (approvalId?: string) => {
    const result = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", restrictedResume, workspaceRoot, ...(approvalId ? [approvalId] : [])], {
      timeout: 20_000, env: { PATH: path.dirname(process.execPath), HOME: home, XDG_CONFIG_HOME: home }
    });
    return JSON.parse(result.stdout.trim());
  };
  const suspended = await run();
  expect(suspended.status).toBe("suspended");
  expect(typeof suspended.approvalId).toBe("string");
  expect(await run(suspended.approvalId)).toMatchObject({ status: "completed", activeAgent: "finisher", inherited: true,
    denied: true, forbiddenExists: false, artifact: "safe after restart", handoffs: ["reviewer", "auditor", "reviewer", "finisher"] });
}, 45_000);
