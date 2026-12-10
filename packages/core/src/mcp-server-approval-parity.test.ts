import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createMcpToolServer,
  type ModelProvider,
  type ModelResponse,
  type ToolAnnotations,
  type ToolApprovalPolicy,
  type ToolDefinition,
  type ToolRiskLevel
} from "./index.js";

/**
 * The MCP server keeps its own copy of the runtime's approval rule (mcp-server.ts `approvalReason`,
 * runtime.ts `toolApprovalReason`). A drift between the two would let a served tool skip the approval a
 * run asks for, so this runs both on the same tools, `approvalRiskThreshold` and `unannotatedTools`: the
 * server with no `approveTool` withholds a tool exactly when a runtime with no `approveTool` asks for
 * approval of its call, with the same reason.
 */

/** Calls the tool `probe` once, then answers. */
class CallsProbe implements ModelProvider {
  readonly id = "calls-probe";
  readonly supports = ["text"] as const;
  private called = false;
  async generate(): Promise<ModelResponse> {
    if (this.called) return { content: "Done." };
    this.called = true;
    return { content: "Calling probe.", toolCalls: [{ id: "call_1", name: "probe", arguments: {} }] };
  }
}

const POLICIES: ReadonlyArray<ToolApprovalPolicy | undefined> = [
  undefined,
  { mode: "never" },
  { mode: "always" },
  { mode: "always", reason: "Ask a person first." },
  { mode: "on-risk" },
  { mode: "on-risk", reason: "Risky enough to ask." }
];
const RISKS: ReadonlyArray<ToolRiskLevel | undefined> = [undefined, "low", "medium", "high", "critical"];
const DESTRUCTIVE: ReadonlyArray<boolean | undefined> = [undefined, false, true];
const THRESHOLDS: readonly ToolRiskLevel[] = ["medium", "high"];
const UNANNOTATED: ReadonlyArray<"allow" | "ask"> = ["allow", "ask"];

function probe(annotations: ToolAnnotations | undefined, executed: { count: number }): ToolDefinition {
  return {
    name: "probe",
    description: "Records that it ran.",
    inputSchema: { type: "object", properties: {} },
    ...(annotations !== undefined ? { annotations } : {}),
    execute: () => {
      executed.count += 1;
      return "ran";
    }
  };
}

/** What a runtime with no approval handler does with one call of the tool: the approval reason it records, and whether the tool ran. */
async function runtimeDecision(annotations: ToolAnnotations | undefined, threshold: ToolRiskLevel, unannotatedTools: "allow" | "ask") {
  const executed = { count: 0 };
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(new CallsProbe()),
    tools: new ToolRegistry().register(probe(annotations, executed)),
    trace,
    approvalRiskThreshold: threshold,
    unannotatedTools
  });
  await runtime.run(
    { id: "parity", name: "Parity", instructions: "Call probe.", model: "calls-probe", tools: ["probe"], sandbox: { mode: "none" } },
    { input: "go" }
  );
  const requested = trace.events.find((event) => event.kind === "tool.approval.requested");
  return { reason: requested?.data.reason as string | undefined, ran: executed.count > 0 };
}

/** What the MCP server with no `approveTool` does with the same tool: the reason it withholds it, and whether a call ran it. */
async function serverDecision(annotations: ToolAnnotations | undefined, threshold: ToolRiskLevel, unannotatedTools: "allow" | "ask") {
  const executed = { count: 0 };
  const server = createMcpToolServer({ tools: [probe(annotations, executed)], approvalRiskThreshold: threshold, unannotatedTools });
  await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "probe", arguments: {} } });
  return { reason: server.withheld.find((entry) => entry.name === "probe")?.reason, ran: executed.count > 0 };
}

describe("MCP server approval rule matches the runtime's", () => {
  it("withholds exactly the tools a run would ask approval for, with the same reason", async () => {
    const cases: Array<{ annotations: ToolAnnotations | undefined; threshold: ToolRiskLevel; unannotatedTools: "allow" | "ask" }> = [];
    for (const unannotatedTools of UNANNOTATED) {
      for (const threshold of THRESHOLDS) {
        cases.push({ annotations: undefined, threshold, unannotatedTools });
        for (const approval of POLICIES) {
          for (const risk of RISKS) {
            for (const destructive of DESTRUCTIVE) {
              cases.push({
                threshold,
                unannotatedTools,
                annotations: {
                  ...(approval !== undefined ? { approval } : {}),
                  ...(risk !== undefined ? { risk } : {}),
                  ...(destructive !== undefined ? { destructive } : {})
                }
              });
            }
          }
        }
      }
    }

    const mismatches: string[] = [];
    let gated = 0;
    for (const { annotations, threshold, unannotatedTools } of cases) {
      const runtime = await runtimeDecision(annotations, threshold, unannotatedTools);
      const server = await serverDecision(annotations, threshold, unannotatedTools);
      if (runtime.reason !== undefined) gated += 1;
      // The runtime runs the tool exactly when it asked for no approval; the server must agree on both.
      if (runtime.ran !== (runtime.reason === undefined) || server.reason !== runtime.reason || server.ran !== runtime.ran) {
        mismatches.push(`${JSON.stringify({ annotations, threshold, unannotatedTools })}: runtime ${JSON.stringify(runtime)}, server ${JSON.stringify(server)}`);
      }
    }

    expect(mismatches).toEqual([]);
    expect(cases).toHaveLength(UNANNOTATED.length * THRESHOLDS.length * (1 + POLICIES.length * RISKS.length * DESTRUCTIVE.length));
    // Both outcomes are exercised, so an always-on or always-off rule could not pass.
    expect(gated).toBeGreaterThan(0);
    expect(gated).toBeLessThan(cases.length);
    // 364 cases (2 unannotated x 2 thresholds x (1 + 6 policies x 5 risks x 3 destructive)), each with its own runtime run and
    // server call: the tool's annotations and both rule options are fixed when the runtime and server are built, so the cases
    // cannot share one. About 3 to 8 s on a loaded machine, so the default 5 s is too small for the whole matrix.
  }, 30_000);
});
