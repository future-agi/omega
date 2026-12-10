import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { defineTool, importMcpTools, runAgent, type McpClient } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { directoryTrustAutoApprovalGate } from "./directory-trust.js";
import { assertMeasurement, emitMeasurements, fixtureSandbox, lineProducers, measure, payload, probes, producerInput, scripted } from "./approval-sanitize-test-support.js";

// Use a fresh undecided store with the real production trust posture.
const trustHome = mkdtempSync(join(tmpdir(), "approval-sanitize-trust-"));
afterAll(() => rmSync(trustHome, { recursive: true, force: true }));

beforeEach(() => { vi.stubEnv("OMEGA_OFFLINE", "1"); vi.stubEnv("NO_COLOR", "1");
  vi.stubGlobal("fetch", async () => { throw new Error("AS-MODEL: network forbidden"); }); });
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
afterAll(emitMeasurements);
for (const producer of lineProducers) for (const probe of probes) {
  const id = `AS-MODEL-${producer}-${probe.id}`;
  it(id, async () => {
    const input = producerInput(producer, payload(probe));
    let ran = false;
    let reads = 0;
    let rendered = "";
    const stdout = Object.assign(new PassThrough(), { isTTY: true });
    stdout.on("data", (chunk: Buffer) => { rendered += chunk.toString(); });
    const approveTool = makeChatApproveTool({ stdout, isTty: true, color: false, workspace: input.workspace,
      readControlLine: async () => { reads += 1; return "n"; } }, true, fixtureSandbox(input), false, () => [], undefined, undefined, undefined, undefined,
      directoryTrustAutoApprovalGate({ workspaceRoot: input.workspace, env: { OMEGA_HOME: trustHome } }));
    const tools = producer.startsWith("MCP") ? await importMcpTools({
      async listTools() { return [{ name: String(input.request.toolName),
        ...(producer === "MCPTITLE" ? { title: payload(probe) } : {}),
        inputSchema: { type: "object", additionalProperties: true } }]; },
      async callTool() { ran = true; return { content: [{ type: "text", text: "fixture" }] }; }
    } satisfies McpClient, { trustedServer: false }) : [defineTool({ name: input.request.toolName,
      description: "Scripted execution boundary; all calls must be denied", inputSchema: { type: "object", additionalProperties: true },
      annotations: { ...input.request.annotations, approval: { mode: "always" }, risk: "high" },
      execute() { ran = true; return "fixture"; }
    })];
    try {
      // Only provider transport and the execution body/filesystem are scripted. Runtime approval
      // construction, MCP import annotations, dispatcher and actual output are production code.
      await runAgent({ name: "fixture", instructions: "Use the supplied fixture tool.", model: "fixture" }, "fixture", {
        providers: [scripted([{ id: "fixture-call", name: tools[0]!.name, arguments: input.request.arguments }])],
        tools, approveTool, approvalRequired: () => "fixture requires review"
      });
      expect(reads === 1 && !ran, `${id}: model proposal reached real gate and remained denied`).toBe(true);
      assertMeasurement(measure(id, producer.startsWith("WRITE") ? "edit-diff-model-runtime" : "line-model-runtime", producer, probe, rendered));
    } finally { stdout.destroy(); }
  }, 15_000);
}
