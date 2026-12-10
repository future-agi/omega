import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime, type OmegaRuntimeOptions } from "./runtime.js";
import { ProviderRegistry, StructuredResponsesProvider, type StructuredResponsesOptions } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelResponse } from "./types.js";

// approveTool can deny a remote MCP call with a reason the app records (metadata.mcpApprovalDenials and the trace)
// while the model gets the denial without that reason: shareReasonWithModel false on the decision. Without it, the
// reason goes to the model as well. Deterministic fixtures: an injected fetch, no network.

const agent: AgentSpec = { id: "mcp-reason", name: "MCP reason", model: "test", instructions: "Answer.", tools: [], sandbox: { mode: "none" } };
const MESSAGE = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "rolled", annotations: [] }] };
const ASK = { type: "mcp_approval_request", id: "mcpr_1", server_label: "dice", name: "roll", arguments: "{\"sides\":6}" };
const SERVER = { label: "dice", url: "https://mcp.example.test/sse", requireApproval: "always" as const };
const SECRET = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD";
const DENIED = { type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: false };

function completed(output: readonly Record<string, unknown>[]): Response {
  return Response.json({ id: `resp_${output.length}`, model: "test", status: "completed", output, usage: { input_tokens: 5, output_tokens: 2 } });
}

function fixture(approveTool: OmegaRuntimeOptions["approveTool"]) {
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return completed(bodies.length === 1 ? [ASK] : [MESSAGE]);
  });
  const provider = new StructuredResponsesProvider({
    id: "test", model: "test", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch, retry: false, mcpServers: [SERVER]
  } as StructuredResponsesOptions);
  const generate = vi.spyOn(provider, "generate");
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(), trace, streaming: "off", maxTurns: 3, approveTool });
  return {
    trace,
    bodies,
    run: () => runtime.run(agent, { input: "Roll a die." }),
    answers: () => ((bodies[1]?.input ?? []) as Record<string, unknown>[]).filter((item) => item.type === "mcp_approval_response"),
    denials: async () => ((await (generate.mock.results[0]!.value as Promise<ModelResponse>)).metadata?.mcpApprovalDenials),
    tracedReason: async () => (await trace.list()).find((event) => event.kind === "tool.approval.resolved")?.data.reason
  };
}

// A decision object held in a variable, so the field reads the same before and after the type declares it.
const deny = (reason: string, shareReasonWithModel?: boolean) => {
  const decision = { approved: false, reason, ...(shareReasonWithModel !== undefined ? { shareReasonWithModel } : {}) };
  return () => decision;
};

describe("an approveTool denial of a remote MCP call with shareReasonWithModel false", () => {
  it("records the reason in metadata.mcpApprovalDenials and the trace, and sends the model the denial without it", async () => {
    const f = fixture(deny("billing tools are off limits", false));
    const output = await f.run();
    expect(f.answers()).toEqual([DENIED]);
    expect(JSON.stringify(f.bodies[1])).not.toContain("billing tools are off limits");
    expect(await f.denials()).toEqual([{ server: "dice", tool: "roll", reason: "billing tools are off limits" }]);
    expect(await f.tracedReason()).toBe("billing tools are off limits");
    expect(output.content).toBe("rolled");
  });

  it("cleans and redacts the recorded reason, and the model's request carries none of it", async () => {
    const f = fixture(deny(`no\u200b ${SECRET}\n${"z".repeat(300)}`, false));
    await f.run();
    expect(f.answers()).toEqual([DENIED]);
    const [listed] = (await f.denials()) as { reason: string }[];
    expect(listed!.reason.length).toBeLessThanOrEqual(200);
    expect(listed!.reason.startsWith("no [REDACTED:secret.openai-key] z")).toBe(true);
    expect(String(await f.tracedReason())).toBe(listed!.reason);
    expect(JSON.stringify([f.bodies, await f.trace.list(), await f.denials()])).not.toContain(SECRET);
    expect(JSON.stringify(f.bodies[1])).not.toContain("REDACTED");
  });
});

describe("an approveTool denial of a remote MCP call without the opt-out", () => {
  it("sends the reason to the model when shareReasonWithModel is absent", async () => {
    const f = fixture(deny("billing tools are off limits"));
    await f.run();
    expect(f.answers()).toEqual([{ ...DENIED, reason: "billing tools are off limits" }]);
    expect(await f.denials()).toEqual([{ server: "dice", tool: "roll", reason: "billing tools are off limits" }]);
  });

  it("sends the reason to the model when shareReasonWithModel is true", async () => {
    const f = fixture(deny("billing tools are off limits", true));
    await f.run();
    expect(f.answers()).toEqual([{ ...DENIED, reason: "billing tools are off limits" }]);
  });

  it("cleans and redacts the reason the model gets", async () => {
    const f = fixture(deny(`no\u200b ${SECRET}\n${"z".repeat(300)}`));
    await f.run();
    const [answer] = f.answers() as { reason: string }[];
    expect(answer!.reason.length).toBeLessThanOrEqual(200);
    expect(answer!.reason.startsWith("no [REDACTED:secret.openai-key] z")).toBe(true);
    expect(JSON.stringify([f.bodies, await f.trace.list()])).not.toContain(SECRET);
  });

  it("does not carry an argument value in either case", async () => {
    for (const share of [undefined, false]) {
      const f = fixture(deny("sides is too many", share));
      await f.run();
      expect(JSON.stringify([f.answers(), await f.denials()])).not.toContain("\"sides\":6");
    }
  });
});
