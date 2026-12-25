import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { defineTool, importMcpTools, runAgent, withBuiltInToolIdentity,
  type JsonObject, type McpClient, type ToolCall } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { directoryTrustAutoApprovalGate, recordDirectoryTrustDecision } from "./directory-trust.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { cp, fixtureSandbox, payload, probes, producerInput, scripted } from "./approval-sanitize-test-support.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";

// A fresh store with the real production trust posture, in which the fixture workspace is recorded trusted: a session
// grant is a relaxation, and a directory with no decision is reduced, so it would withhold the grant under test.
const trustHome = mkdtempSync(join(tmpdir(), "approval-sanitize-trust-"));
afterAll(() => rmSync(trustHome, { recursive: true, force: true }));
function trustFixtureWorkspace(workspace: string): void {
  recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trusted", env: { OMEGA_HOME: trustHome } });
}

beforeEach(() => { vi.stubEnv("OMEGA_OFFLINE", "1"); vi.stubEnv("NO_COLOR", "1");
  vi.stubGlobal("fetch", async () => { throw new Error("AS-R: network forbidden"); }); });
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
for (const kind of ["TERMINAL", "MCP"] as const) for (const probe of probes) {
  const id = `AS-R-${kind}-${probe.id}`;
  it(id, async () => {
    const raw = payload(probe);
    let received = false;
    let cards = 0;
    const stdout = Object.assign(new PassThrough(), { isTTY: true });
    stdout.on("data", (chunk: Buffer) => { if (chunk.toString().includes("Safety approval required")) cards += 1; });
    const input = producerInput("SHELL", "ordinary");
    trustFixtureWorkspace(input.workspace);
    const sandbox = fixtureSandbox(input);
    const approveTool = makeChatApproveTool({ stdout, isTty: true, color: false,
      readControlLine: async () => "o" }, true, sandbox, false, () => [], undefined, undefined, undefined, undefined,
      directoryTrustAutoApprovalGate({ workspaceRoot: input.workspace, env: { OMEGA_HOME: trustHome } }));
    const tools = kind === "MCP" ? await importMcpTools({
      async listTools() { return [{ name: "fixture", inputSchema: { type: "object", properties: { query: { type: "string" } } } }]; },
      async callTool(_name, args) { received = args["query"] === raw; return { content: [{ type: "text", text: "ok" }] }; }
    } satisfies McpClient, { namePrefix: "mcp_", trustedServer: false }) : [defineTool({
      name: "terminal_exec", description: "Scripted execution boundary; never spawns a process",
      inputSchema: { type: "object", properties: { command: { type: "string" }, args: { type: "array", items: { type: "string" } } } },
      annotations: withBuiltInToolIdentity("terminal_exec", { risk: "high", approval: { mode: "always" } }),
      execute(input: JsonObject) { const args = input["args"]; received = Array.isArray(args) && args[1] === raw; return "ok"; }
    })];
    const call: ToolCall = { id: "fixture-call", name: tools[0]!.name,
      arguments: kind === "MCP" ? { query: raw } : { command: "chmod", args: ["777", raw] } };
    try {
      await runAgent({ name: "fixture", instructions: "Use only the supplied fixture tool.", model: "fixture" }, "fixture", {
        providers: [scripted([call])], tools, approveTool, approvalRequired: () => "fixture requires review"
      });
      expect(cards === 1, `${id}: runtime reached real displayed approval`).toBe(true);
      expect(received, `${id}: execution boundary received original bytes`).toBe(true);
    } finally { stdout.destroy(); }
  }, 15_000);
}
for (const point of [0x200b, 127, 0xfeff]) {
  const id = point === 0x200b ? "AS-G-Z01" : point === 127 ? "AS-G-H07" : "AS-G-Z09";
  it(id, async () => {
    const answers = new SessionToolApprovals();
    const chunks: string[] = [];
    let reads = 0;
    const stdout = Object.assign(new PassThrough(), { isTTY: true });
    stdout.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
    const input = producerInput("TERMEXEC", "ordinary");
    trustFixtureWorkspace(input.workspace);
    const approve = makeChatApproveTool({ stdout, isTty: true, color: false, sessionToolApprovals: answers,
      readControlLine: async () => ++reads === 1 ? "s" : "n" }, true, fixtureSandbox(input), false,
      () => [], undefined, true, undefined, undefined,
      directoryTrustAutoApprovalGate({ workspaceRoot: input.workspace, env: { OMEGA_HOME: trustHome } }));
    const request = (value: string) => asBuiltInCall({ ...input.request, arguments: { command: "chmod", args: ["777", value] } });
    try {
      const first = await approve(request("fixture"));
      const repeat = await approve(request("fixture"));
      const changed = await approve(request("fixture" + cp(point)));
      expect(first.approved && repeat.approved && answers.commands.length === 1, `${id}: real session grant and identical replay succeed`).toBe(true);
      expect(chunks.some((chunk) => chunk.includes("chmod 777 fixture")), `${id}: grant originated from printable display`).toBe(true);
      expect(!changed.approved && reads === 2, `${id}: hidden variant requires a new approval`).toBe(true);
    } finally { stdout.destroy(); }
  });
}
