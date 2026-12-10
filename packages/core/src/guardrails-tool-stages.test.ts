import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agent,
  createOmega,
  defineTool,
  secretsCheck,
  validateAgentSpec,
  type AgentSpec,
  type GuardrailCheck,
  type GuardrailCheckContext,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type ModelRequest
} from "./index.js";
import { assertGuardrailChecks } from "./guardrails.js";

const FAKE_OPENAI_KEY = "sk-" + "abcdefghijklmnopqrstuvwxyz012345";

function toolProvider(args: JsonObject, final = "Done."): { provider: ModelProvider; requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "scripted",
    supports: ["text"],
    async generate(request: ModelRequest) {
      requests.push(request);
      if (requests.length === 1) return { content: "", toolCalls: [{ id: "c1", name: "lookup", arguments: args }] };
      return { content: final };
    }
  };
  return { provider, requests };
}

function lookupTool(result: JsonValue, seen: JsonObject[]) {
  return defineTool({
    name: "lookup",
    description: "Looks something up.",
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
    async execute(input: JsonObject) {
      seen.push(input);
      return result;
    }
  });
}

function spec(guardrails: AgentSpec["guardrails"]): AgentSpec {
  return { id: "tooler", name: "Tooler", instructions: "Use the tool.", model: "scripted", tools: ["lookup"], ...(guardrails ? { guardrails } : {}) };
}

function setup(options: {
  readonly args?: JsonObject;
  readonly result?: JsonValue;
  readonly guardrails: AgentSpec["guardrails"];
  readonly checks?: readonly GuardrailCheck[];
}) {
  const seen: JsonObject[] = [];
  const { provider, requests } = toolProvider(options.args ?? { q: "x" });
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(lookupTool(options.result ?? { value: 1 }, seen)),
    trace,
    // The default tool-result secret screen runs before the tool_result stage; these tests read the guardrail's own outcome.
    redactToolResultSecrets: false,
    guardrailChecks: options.checks ?? []
  });
  return { runtime, requests, seen, trace, agent: spec(options.guardrails) };
}

const secondToolMessage = (requests: readonly ModelRequest[]): string => {
  const message = requests[1]?.messages.find((item) => item.role === "tool");
  return typeof message?.content === "string" ? message.content : JSON.stringify(message?.content);
};

describe("guardrail tool stages", () => {
  it("accepts tool_call and tool_result stages", () => {
    expect(() => assertGuardrailChecks([{ id: "g", stages: ["tool_call", "tool_result"], check: () => ({ action: "pass" }) }])).not.toThrow();
  });

  it("a block-severity tool_call check denies the call and the run goes on", async () => {
    const { runtime, seen, trace, agent: a } = setup({
      guardrails: [{ id: "no-delete", description: "No deletes.", severity: "block" }],
      checks: [{ id: "no-delete", stages: ["tool_call"], check: () => ({ action: "block", reason: "deletes are not allowed" }) }]
    });
    const output = await runtime.run(a, { input: "go" });
    expect(seen).toHaveLength(0);
    expect(output.toolResults?.[0]).toMatchObject({ ok: false, content: { error: "guardrail blocked", guardrailId: "no-delete" } });
    expect(output.content).toBe("Done.");
    expect(output.guardrails).toContainEqual(expect.objectContaining({ guardrailId: "no-delete", stage: "tool_call", severity: "block", action: "redacted", draftDisposition: "discarded" }));
    expect(output.guardrails?.some((outcome) => outcome.action === "blocked")).toBe(false);
    expect(trace.events.some((event) => event.kind === "guardrail.blocked" && (event.data as { stage?: string } | undefined)?.stage === "tool_call")).toBe(true);
  });

  it("a tool_call redaction changes the arguments the tool runs with", async () => {
    const { runtime, seen, agent: a } = setup({
      args: { q: FAKE_OPENAI_KEY },
      guardrails: [{ id: "scrub", description: "Scrub.", severity: "block" }],
      checks: [{ id: "scrub", stages: ["tool_call"], check: secretsCheck({ action: "redact" }) }]
    });
    await runtime.run(a, { input: "go" });
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen[0])).toContain("[REDACTED:");
    expect(JSON.stringify(seen[0])).not.toContain(FAKE_OPENAI_KEY);
  });

  it("a warn-severity tool_call block only flags", async () => {
    const { runtime, seen, agent: a } = setup({
      guardrails: [{ id: "watch", description: "Watch.", severity: "warn" }],
      checks: [{ id: "watch", stages: ["tool_call"], check: () => ({ action: "block", reason: "odd" }) }]
    });
    const output = await runtime.run(a, { input: "go" });
    expect(seen).toHaveLength(1);
    expect(output.guardrails).toContainEqual(expect.objectContaining({ stage: "tool_call", action: "flagged" }));
  });

  it("a tool_result block withholds the result from the model", async () => {
    const { runtime, requests, agent: a } = setup({
      result: { secret: "raw-value-123" },
      guardrails: [{ id: "no-leak", description: "No leaks.", severity: "block" }],
      checks: [{ id: "no-leak", stages: ["tool_result"], check: () => ({ action: "block", reason: "leaky" }) }]
    });
    const output = await runtime.run(a, { input: "go" });
    const sent = secondToolMessage(requests);
    expect(JSON.parse(sent)).toMatchObject({ error: "guardrail withheld this tool result", guardrailId: "no-leak" });
    expect(sent).not.toContain("raw-value-123");
    expect(output.toolResults?.[0]?.content).toEqual({ secret: "raw-value-123" });
  });

  it("a tool_result redaction reaches the model, not the raw secret", async () => {
    const { runtime, requests, agent: a } = setup({
      result: { token: FAKE_OPENAI_KEY },
      guardrails: [{ id: "scrub", description: "Scrub.", severity: "block" }],
      checks: [{ id: "scrub", stages: ["tool_result"], check: secretsCheck({ action: "redact" }) }]
    });
    await runtime.run(a, { input: "go" });
    expect(secondToolMessage(requests)).not.toContain(FAKE_OPENAI_KEY);
  });

  it("the builtin secrets guardrail checks tool results by default", async () => {
    const { runtime, requests, agent: a } = setup({
      result: { token: FAKE_OPENAI_KEY },
      guardrails: [{ id: "no-secrets", description: "No secrets.", severity: "block", builtin: "secrets" }]
    });
    const output = await runtime.run(a, { input: "go" });
    expect(secondToolMessage(requests)).not.toContain(FAKE_OPENAI_KEY);
    expect(output.guardrails).toContainEqual(expect.objectContaining({ stage: "tool_result", draftDisposition: "discarded" }));
  });

  it("policy stages opt the builtin out of tool stages", async () => {
    const guardrails: AgentSpec["guardrails"] = [{ id: "no-secrets", description: "No secrets.", severity: "block", builtin: "secrets", stages: ["input", "output"] }];
    const { runtime, requests, agent: a } = setup({ result: { token: FAKE_OPENAI_KEY }, guardrails });
    expect(validateAgentSpec(a).ok).toBe(true);
    await runtime.run(a, { input: "go" });
    expect(secondToolMessage(requests)).toContain(FAKE_OPENAI_KEY);
  });

  it("validateAgentSpec rejects an unknown policy stage", () => {
    const report = validateAgentSpec(spec([{ id: "g", description: "g", severity: "block", builtin: "secrets", stages: ["tool"] as never }]));
    expect(report.ok).toBe(false);
    expect(report.issues.some((issue) => issue.path === "$.guardrails[0].stages")).toBe(true);
  });

  it("runJson does not throw OmegaGuardrailBlockedError when only a tool call was denied", async () => {
    const { provider } = toolProvider({ q: "x" }, `{"ok":true}`);
    const seen: JsonObject[] = [];
    const app = createOmega({
      providers: [provider],
      tools: [lookupTool({ value: 1 }, seen)],
      agents: [
        agent({
          name: "Tooler",
          instructions: "Return JSON.",
          model: "scripted",
          tools: ["lookup"],
          guardrails: [{ id: "no-delete", description: "No deletes.", severity: "block", stages: ["tool_call"], check: () => ({ action: "block", reason: "no" }) }]
        })
      ]
    });
    await expect(app.runJson("go")).resolves.toBeDefined();
    expect(seen).toHaveLength(0);
  });
});

describe("guardrail tool stages: guards that hold today", () => {
  it("G1: a function check with no stages never sees tool stages", async () => {
    const stages: string[] = [];
    const { runtime, agent: a } = setup({
      guardrails: [{ id: "prose", description: "Prose.", severity: "block" }],
      checks: [{ id: "prose", check: (context: GuardrailCheckContext) => { stages.push(context.stage); return { action: "pass" }; } }]
    });
    await runtime.run(a, { input: "go" });
    expect(stages.length).toBeGreaterThan(0);
    expect(stages.every((stage) => stage === "input" || stage === "output")).toBe(true);
  });

  it("G2: builtin pii with no policy stages leaves a tool result alone", async () => {
    const { runtime, requests, agent: a } = setup({
      result: { contact: "ada@example.com" },
      guardrails: [{ id: "pii", description: "PII.", severity: "block", builtin: "pii" }]
    });
    await runtime.run(a, { input: "go" });
    expect(secondToolMessage(requests)).toContain("ada@example.com");
  });
});
