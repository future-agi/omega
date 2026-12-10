// Deterministic scripted-provider evidence: the completion audit acts only for runs that offer a mutating tool.
import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry,
  type AgentSpec, type JsonObject, type Message, type ModelRequest, type ModelResponse, type ToolDefinition
} from "./index.js";
import type { OmegaRuntimeRunOptions } from "./runtime.js";
import { SCRUB_FIELDS, scrubFields } from "./completion-audit-scrub.fixture.js";

const done: ModelResponse = { content: "Done." };
const call = (name: string, args: JsonObject = {}, id = `${name}-1`) => ({ id, name, arguments: args });

function setup(spec: Partial<AgentSpec>, script: readonly ModelResponse[] = [done]) {
  const tools = new ToolRegistry({ validateInput: true });
  tools.register({
    name: "update_record", description: "Fixture tool that changes a record", inputSchema: { type: "object" }, mutating: true,
    execute: () => ({ ok: true })
  } as ToolDefinition);
  tools.register({
    name: "lookup_record", description: "Fixture tool that reads a record", inputSchema: { type: "object" },
    annotations: { readOnly: true }, execute: () => ({ ok: true })
  });
  const trace = new InMemoryTraceSink(), requests: ModelRequest[] = [];
  const provider = { id: "narrow-script", supports: ["text"] as const, async generate(request: ModelRequest) {
    requests.push({ ...request, messages: [...request.messages] });
    return script[Math.min(requests.length - 1, script.length - 1)]!;
  } };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, trace, maxTurns: 8 });
  const agent: AgentSpec = { id: "narrow", name: "Narrow", instructions: "Do the task", model: provider.id,
    sandbox: { mode: "none" }, ...spec };
  return {
    requests, trace,
    events: () => trace.events.filter((e) => e.kind === "model.completion_audit"),
    run: (options: OmegaRuntimeRunOptions = {}, history: Message[] = []) =>
      runtime.run(agent, { input: "Yes, go ahead.", sessionId: "narrow", history }, options)
  };
}
type Setup = ReturnType<typeof setup>;
type Out = Awaited<ReturnType<Setup["run"]>>;

/** Requests (tools and messages) and the output, with only timestamps and ids blanked. */
const snapshot = (requests: readonly ModelRequest[], out: Out) =>
  scrubFields({ requests: requests.map((r) => ({ tools: r.tools, messages: r.messages })), output: out.output }, SCRUB_FIELDS);
const toolNames = (request: ModelRequest) => request.tools.map((t) => t.name);
const counters = (out: Out) => (out.metadata?.["completionAudit"] ?? {}) as Record<string, number>;
const PLAN = "omega_plan_action";
const confirmedPlan = (): Message[] => [
  { role: "user", content: "Please update my record." },
  { role: "assistant", content: "", toolCalls: [call(PLAN, { tool: "update_record" }, "plan-1")] },
  { role: "tool", name: PLAN, toolCallId: "plan-1", content: "{\"ok\":true}" },
  { role: "assistant", content: "I will update it. Confirm?" }
];

const READ_ONLY: Partial<AgentSpec> = { tools: ["lookup_record"] };
const DENIED: Partial<AgentSpec> = { deniedTools: ["update_record"] };
const MUTATING: Partial<AgentSpec> = { tools: ["update_record", "lookup_record"] };

// Captured from the same scripted runs with no completion-audit option; only timestamps and ids are blanked.
const GOLDEN_READ_ONLY =
  "{\"requests\":[{\"tools\":[{\"name\":\"lookup_record\",\"description\":\"Fixture tool that reads a record\",\"inputSchema\":{\"type\":\"object\"},\"metadata\":{\"annotations\":{\"readOnly\":true}}}],\"messages\":[{\"role\":\"system\",\"content\":\"Do the task\"},{\"role\":\"user\",\"content\":\"Yes, go ahead.\"}]}]}";
const GOLDEN_DENIED =
  "{\"requests\":[{\"tools\":[{\"name\":\"lookup_record\",\"description\":\"Fixture tool that reads a record\",\"inputSchema\":{\"type\":\"object\"},\"metadata\":{\"annotations\":{\"readOnly\":true}}}],\"messages\":[{\"role\":\"system\",\"content\":\"Do the task\"},{\"role\":\"user\",\"content\":\"Yes, go ahead.\"}]}]}";
const GOLDEN_MUTATING =
  "{\"requests\":[{\"tools\":[{\"name\":\"update_record\",\"description\":\"Fixture tool that changes a record\",\"inputSchema\":{\"type\":\"object\"}},{\"name\":\"lookup_record\",\"description\":\"Fixture tool that reads a record\",\"inputSchema\":{\"type\":\"object\"},\"metadata\":{\"annotations\":{\"readOnly\":true}}}],\"messages\":[{\"role\":\"system\",\"content\":\"Do the task\"},{\"role\":\"user\",\"content\":\"Yes, go ahead.\"}]}]}";

const unchanged = (f: Setup, out: Out) => {
  expect(f.requests).toHaveLength(1);
  expect(toolNames(f.requests[0]!)).not.toContain(PLAN);
  expect(out.metadata?.["completionAudit"]).toBeUndefined();
  expect(f.events()).toHaveLength(0);
};

describe("completion audit acts only for runs with a mutating tool", () => {
  it("N1: read-only agent, no key: equals the base golden", async () => {
    const f = setup(READ_ONLY);
    const out = await f.run({});
    unchanged(f, out);
    expect(snapshot(f.requests, out)).toBe(GOLDEN_READ_ONLY);
  });

  it("N2: read-only agent, completionAudit true: equals the base golden", async () => {
    const f = setup(READ_ONLY);
    const out = await f.run({ completionAudit: true });
    unchanged(f, out);
    expect(snapshot(f.requests, out)).toBe(GOLDEN_READ_ONLY);
  });

  it("N3: denied mutating tool, completionAudit true: equals the base golden", async () => {
    const f = setup(DENIED);
    const out = await f.run({ completionAudit: true });
    unchanged(f, out);
    expect(snapshot(f.requests, out)).toBe(GOLDEN_DENIED);
  });

  it("N4: read-only agent with a confirmed plan in history: nothing is blocked", async () => {
    const f = setup(READ_ONLY);
    const out = await f.run({ completionAudit: true }, confirmedPlan());
    unchanged(f, out);
    expect(f.requests[0]!.messages.some((m) => m.metadata?.["runtimeContinuation"] === "completion_audit")).toBe(false);
  });

  it("N5: mutating agent, completionAudit true: plan tool offered, four counters", async () => {
    const f = setup(MUTATING);
    const out = await f.run({ completionAudit: true });
    expect(toolNames(f.requests[0]!)).toEqual(["update_record", "lookup_record", PLAN]);
    expect(counters(out)).toEqual({ auditTriggered: 0, auditPendingAtEnd: 0, oneActionDeferrals: 0, completionAuditEvaluations: 1 });
  });

  it("N6: all-tools agent, completionAudit true: plan tool offered", async () => {
    const f = setup({ toolAccess: "all" });
    const out = await f.run({ completionAudit: true });
    expect(toolNames(f.requests[0]!)).toContain(PLAN);
    expect(Object.keys(counters(out)).sort())
      .toEqual(["auditPendingAtEnd", "auditTriggered", "completionAuditEvaluations", "oneActionDeferrals"]);
  });

  it("N7: mutating agent, completionAudit false: equals the base golden", async () => {
    const f = setup(MUTATING);
    const out = await f.run({ completionAudit: false });
    unchanged(f, out);
    expect(snapshot(f.requests, out)).toBe(GOLDEN_MUTATING);
  });

  it("N8: a non-boolean value throws", async () => {
    const f = setup(MUTATING);
    await expect(f.run({ completionAudit: "yes" } as unknown as OmegaRuntimeRunOptions))
      .rejects.toThrow(new TypeError("completionAudit must be a boolean"));
  });
});
