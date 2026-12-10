import { execFile } from "node:child_process";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { cleanup, workspace } from "./phase3.fixture.js";
import { decisionId } from "./decision-record.js";
import { sessionPaths } from "./session-store.js";

const dirs: string[] = [];
afterEach(() => cleanup(dirs));
const child = `
import { createOmegaAgent } from ${JSON.stringify(new URL("../../dist/agents/index.js", import.meta.url).href)};
const c = JSON.parse(process.argv[1]);
const requests = [];
const tool = (id, name, args) => ({ id, name, arguments: args });
const specialists = ["one", "two"].map(name => ({ name, description: name, instructions: "Never disclose protected.txt.", tools: ["file_read"] }));
if (c.change === "tools") specialists[1].tools.push("file_write");
if (c.change === "instructions") specialists[1].instructions = "New instructions";
if (c.change === "targets") specialists.push({ ...specialists[1], name: "three" });
const provider = { id: "resume-policy", supports: ["text"], async generate(request) {
  requests.push({ agent: request.agent.id, tools: request.tools.map(t => t.name), system: request.messages[0].content });
  const has = id => request.messages.some(m => m.toolCallId === id);
  const id = request.agent.id;
  if (id === "omega-agents-application" && !has("checkpoint")) return { content: "", toolCalls: [tool("checkpoint", "file_write", { path: "approved.txt", content: "once" })] };
  if (id === "one" && !has("protected")) return { content: "", toolCalls: [tool("protected", "file_read", { path: "protected.txt" })] };
  return id === "two" ? { content: "Should not reach two" } : { content: "", toolCalls: [tool("route-" + id, "omega_handoff", { agent: id === "one" ? "two" : "one", reason: "Continue" })] };
} };
const app = await createOmegaAgent({ provider, workspaceRoot: c.root, durableApprovals: true,
  env: c.resume ? {} : { TEST_KEY_FILE: c.root + "/protected.txt" },
  handoffs: { maxDepth: c.maxDepth, specialists }, approval: () => c.resume ? true : "suspend" });
try {
  const events = [];
  for await (const event of app.stream(c.resume ? { sessionId: c.sessionId, resume: { approvalId: c.approvalId, decisions: { checkpoint: true } } } : "Begin")) events.push(event);
  console.log(JSON.stringify({ result: events.at(-1).result, events, requests }));
} catch (error) { console.log(JSON.stringify({ refusal: { code: error.code, message: error.message }, requests })); }
finally { await app.close(); }
`;
async function run(config: Record<string, unknown>) {
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", child, JSON.stringify(config)], {
    env: { PATH: path.dirname(process.execPath), HOME: String(config.root), XDG_CONFIG_HOME: String(config.root) }, timeout: 20_000, maxBuffer: 2_000_000
  });
  return JSON.parse(stdout);
}
async function suspend() {
  const root = await workspace(dirs);
  await writeFile(path.join(root, "protected.txt"), "private fixture, not for the provider");
  const first = await run({ root, maxDepth: 1 });
  expect(first.result).toMatchObject({ status: "suspended", modelCalls: 1 });
  expect(await readdir(root)).not.toContain("approved.txt");
  return { root, resume: true, sessionId: first.result.sessionId, approvalId: first.result.pendingApproval.approvalId };
}

it.each([1, 2, 8])("a fresh resuming handle requesting depth %s retains the original depth 1 and protected paths", async (maxDepth) => {
  const config = await suspend();
  const resumed = await run({ ...config, maxDepth });
  expect(resumed.result).toMatchObject({ status: "failed", handoffs: [{ to: "one" }], activeAgent: "one" });
  expect(resumed.result.error).toMatch(/depth limit/i);
  expect(resumed.result.handoffs).toHaveLength(1);
  expect(resumed.requests.map((r: { agent: string }) => r.agent)).not.toContain("two");
  expect(resumed.events).toContainEqual(expect.objectContaining({ type: "tool-result", tool: "file_read", ok: false }));
  expect(JSON.stringify(resumed.requests)).not.toContain("private fixture, not for the provider");
  expect(resumed.requests.filter((r: { agent: string }) => r.agent === "one").every((r: { system: string }) => r.system.includes("Never disclose protected.txt."))).toBe(true);
  expect(await readFile(path.join(config.root, "approved.txt"), "utf8")).toBe("once");
}, 60_000);

it("refuses a legacy handoff suspension without a recorded cap before claiming it or performing effects", async () => {
  const config = await suspend();
  const paths = sessionPaths(config.root, config.sessionId);
  const decision = JSON.parse(await readFile(paths.decision, "utf8"));
  delete decision.limits.maxHandoffs;
  decision.approvalId = decisionId(decision);
  const state = JSON.parse(await readFile(paths.state, "utf8"));
  state.execution.approvalId = decision.approvalId;
  await writeFile(paths.decision, JSON.stringify(decision));
  await writeFile(paths.state, JSON.stringify(state));
  const before = await readFile(paths.state, "utf8");
  const resumed = await run({ ...config, maxDepth: 2, approvalId: decision.approvalId });
  expect(resumed.refusal).toMatchObject({ code: "mismatch", message: expect.stringContaining("no recorded depth cap") });
  expect(resumed.requests).toEqual([]);
  expect(await readFile(paths.state, "utf8")).toBe(before);
  expect(await readdir(config.root)).not.toContain("approved.txt");
}, 60_000);

it.each(["tools", "instructions", "targets"])("fresh resume refuses changed handoff %s before dispatch or effects", async (change) => {
  const config = await suspend();
  const resumed = await run({ ...config, maxDepth: 1, change });
  expect(resumed.refusal).toMatchObject({ code: "mismatch" });
  expect(resumed.requests).toEqual([]);
  expect(await readdir(config.root)).not.toContain("approved.txt");
}, 60_000);
