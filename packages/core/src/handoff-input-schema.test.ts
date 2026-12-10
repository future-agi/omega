import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL } from "./adversarial-verify.js";
import { agent, createOmega, tool } from "./framework.js";
import { ProviderRegistry } from "./models.js";
import { OMEGA_HANDOFF_TOOL_NAME, OmegaRuntime } from "./runtime.js";
import { omegaAgentSpecSchema, parseAgentSpec, validateAgentSpec } from "./schema.js";
import { functionModel } from "./testing/scripted-model.js";
import { validateAgainstSchema } from "./tool-contract.js";
import type { HandoffRoutePolicy, JsonObject, ModelProvider, ModelRequest, ModelResponse, ModelToolSchema, TraceSink } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";

// The intersection lets the tests-only commit compile against the previous public contract.
type InputPolicy = HandoffRoutePolicy & { readonly inputSchema?: JsonObject };
const ticketSchema: JsonObject = {
  type: "object", required: ["ticketId"], properties: { ticketId: { type: "string" } }, additionalProperties: false
};
const ticket = { ticketId: "ticket-7" };
const policy = (inputSchema = ticketSchema): InputPolicy => ({ toAgentId: "billing", inputSchema });
const legacyTool: ModelToolSchema = {
  name: OMEGA_HANDOFF_TOOL_NAME,
  description: "Hand off the conversation to another agent when it is better suited to continue. " +
    "The target agent receives the conversation so far. Use only when a different agent should take over.",
  inputSchema: {
    type: "object",
    properties: {
      agent: { type: "string", enum: ["billing", "support"], description: "Id of the agent to hand off to. Must be one of the listed agents." },
      reason: { type: "string", description: "Brief reason for the handoff, passed to the target agent." },
      payload: { type: "object", additionalProperties: true,
        description: "Optional JSON object for the target's context (at most 16 KiB of UTF-8 JSON, eight container levels)." }
    },
    required: ["agent", "reason"]
  }
};

function fixture(policies: InputPolicy[], payloads: readonly (JsonObject | undefined)[], options: {
  readonly native?: boolean;
  readonly target?: string;
} = {}) {
  let sourceCalls = 0;
  const model = functionModel({
    id: "handoff-input-scripted",
    respond(request) {
      if (request.agent.id !== "triage") return `${request.agent.id} done`;
      const index = sourceCalls++;
      if (index >= payloads.length || !request.tools.some((tool) => tool.name === OMEGA_HANDOFF_TOOL_NAME)) return "triage stopped";
      const payload = payloads[index];
      const fields = payload === undefined ? {} : { payload };
      const target = options.target ?? "billing";
      return options.native
        ? { content: "Passing on.", handoff: { toAgentId: target, reason: "Review ticket.", ...fields } }
        : { content: "Passing on.", toolCalls: [{ id: `transfer-${index}`, name: OMEGA_HANDOFF_TOOL_NAME,
            arguments: { agent: target, reason: "Review ticket.", ...fields } }] };
    }
  });
  const source = agent({ id: "triage", name: "Triage", instructions: "Route.", model: model.id,
    tools: [], memory: false, handoffs: ["billing", "support"], handoffPolicies: policies }).spec;
  const agents = [source, ...["billing", "support"].map((id) =>
    agent({ id, name: id, instructions: "Handle ticket.", model: model.id, tools: [], memory: false }).spec)];
  const app = createOmega({ providers: [model], agents, autoTracing: false, streaming: "off" });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  const workflow: AgentWorkflow = {
    id: "handoff-input-workflow", name: "Handoff input workflow", entryNodeIds: ["source"],
    nodes: [
      { id: "source", kind: "agent", config: { agentId: "triage" }, handoffs: "route" },
      { id: "destination", kind: "agent", config: { agentId: "billing" } }
    ],
    edges: [{ id: "transfer", source: "source", target: "destination" }]
  };
  const runner = new AgentWorkflowRunner({ runtime, agents });
  return { model, source, app, runtime, runner, workflow };
}

function offered(request: ModelRequest | undefined): ModelToolSchema {
  const tool = request?.tools.find((entry) => entry.name === OMEGA_HANDOFF_TOOL_NAME);
  expect(tool).toBeDefined();
  return tool!;
}

function feedback(request: ModelRequest | undefined): { ok: boolean; error?: string } {
  const message = request?.messages.find((entry) => entry.role === "tool" && entry.name === OMEGA_HANDOFF_TOOL_NAME);
  expect(message).toBeDefined();
  return JSON.parse(String(message?.content)) as { ok: boolean; error?: string };
}

describe("route-specific handoff input schemas", () => {
  it("advertises the exact schema for its target in the payload description without a provider union", async () => {
    const f = fixture([policy()], []);
    await f.app.run("triage", "Help.");
    const schema = offered(f.model.requests[0]).inputSchema;
    const properties = schema.properties as JsonObject;
    const payload = properties.payload as JsonObject;
    expect(payload.description).toContain(JSON.stringify({ agent: "billing", inputSchema: ticketSchema }));
    expect(payload.description).not.toContain('"agent":"support"');
    expect(schema).not.toHaveProperty("oneOf");
    expect(properties.agent).toEqual((legacyTool.inputSchema.properties as JsonObject).agent);
  });

  it.each(["full", "last", "none"] as const)("delivers validated payload unchanged with %s context", async (contextMode) => {
    const f = fixture([{ ...policy(), contextMode }], [ticket]);
    const output = await f.app.run("triage", "Original request.", { maxHandoffs: 1 });
    expect(output.agentId).toBe("billing");
    expect(f.model.requests.map((request) => request.agent.id)).toEqual(["triage", "billing"]);
    expect(f.model.requests[1]?.metadata?.handoffPayload).toEqual(ticket);
    if (contextMode === "none") expect(JSON.stringify(f.model.requests[1]?.messages)).not.toContain("Original request.");
  });

  describe.each(["app", "workflow"] as const)("%s routing", (mode) => {
    it.each([
      ["missing payload", undefined, "required"],
      ["missing ticketId", {}, "required"],
      ["wrong type", { ticketId: 7 }, "type"],
      ["extra field", { ...ticket, extra: "private-extra-value" }, "additional"]
    ] as const)("rejects %s before transfer and accepts a corrected retry", async (_label, invalid, category) => {
      const f = fixture([policy()], [invalid, ticket]);
      if (mode === "app") {
        const output = await f.app.run("triage", "Help.", { maxHandoffs: 1 });
        expect(output.agentId).toBe("billing");
        expect(f.model.requests[2]?.metadata?.handoffPayload).toEqual(ticket);
      } else {
        const output = await f.runner.run(f.workflow, { input: "Help." });
        expect(output.status).toBe("succeeded");
        expect(output.steps[1]?.input).toEqual({ toAgentId: "billing", reason: "Review ticket.", payload: ticket });
        expect(JSON.stringify(f.model.requests[2]?.messages)).toContain('\\"ticketId\\":\\"ticket-7\\"');
      }
      expect(f.model.requests.map((request) => request.agent.id)).toEqual(["triage", "triage", "billing"]);
      const result = feedback(f.model.requests[1]);
      expect(result.ok).toBe(false);
      expect(result.error).toContain("inputSchema");
      expect(result.error).toContain(category);
      expect(result.error).not.toContain("private-extra-value");
      expect(result.error!.length).toBeLessThanOrEqual(512);
      expect(f.model.requests[1]?.messages).toContainEqual(expect.objectContaining({ role: "tool", toolCallId: "transfer-0" }));
    });
  });

  describe.each([false, true])("undeclared handoff fields (native=%s)", (native) => {
    it.each(["constructor", "toString", "hasOwnProperty", "__proto__"])("rejects undeclared own payload %s before approval or transfer and accepts a valid retry", async (key) => {
      const invalid = JSON.parse(`{"ticketId":"ticket-7","${key}":"extra"}`) as JsonObject;
      expect(Object.hasOwn(invalid, key)).toBe(true);
      const f = fixture([{ ...policy(), requireApproval: true }], [invalid, ticket], { native });
      const approved: { payload: JsonObject | undefined; agents: string[] }[] = [];
      const output = await f.app.run("triage", "Help.", { maxHandoffs: 1,
        approveHandoff: (request) => {
          approved.push({ payload: request.payload, agents: f.model.requests.map((entry) => entry.agent.id) });
          return { approved: true };
        }
      });
      expect(output.agentId).toBe("billing");
      expect(f.model.requests.map((request) => request.agent.id)).toEqual(["triage", "triage", "billing"]);
      expect(feedback(f.model.requests[1])).toMatchObject({ ok: false, error: expect.stringContaining("additional") });
      expect(approved).toEqual([{ payload: ticket, agents: ["triage", "triage"] }]);
      expect(f.model.requests[2]?.metadata?.handoffPayload).toEqual(ticket);
    });
  });

  it.each(["app", "workflow"] as const)("validates provider-native handoffs before %s transfer too", async (mode) => {
    const f = fixture([policy()], [{ ticketId: 7 }, ticket], { native: true });
    if (mode === "app") {
      const output = await f.app.run("triage", "Help.", { maxHandoffs: 1 });
      expect(output.agentId).toBe("billing");
      expect(f.model.requests[2]?.metadata?.handoffPayload).toEqual(ticket);
    } else {
      const output = await f.runner.run(f.workflow, { input: "Help." });
      expect(output.status).toBe("succeeded");
      expect(output.steps[1]?.input).toMatchObject({ payload: ticket });
    }
    expect(f.model.requests.map((request) => request.agent.id)).toEqual(["triage", "triage", "billing"]);
    expect(feedback(f.model.requests[1])).toMatchObject({ ok: false, error: expect.stringContaining("inputSchema") });
  });

  it("reuses tool-schema local references and enum validation without leaking values or property names", async () => {
    const schema: JsonObject = {
      type: "object", additionalProperties: false, required: ["ticketId"],
      properties: { ticketId: { $ref: "#/$defs/Ticket" } },
      $defs: { Ticket: { type: "string", enum: ["schema-private-value"] } }
    };
    const f = fixture([policy(schema)], [
      { ticketId: "payload-private-value", ["private-key-".repeat(100)]: "extra" },
      { ticketId: "schema-private-value" }
    ]);
    await f.app.run("triage", "Help.", { maxHandoffs: 1 });
    expect(f.model.requests.map((request) => request.agent.id)).toEqual(["triage", "triage", "billing"]);
    const result = feedback(f.model.requests[1]);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("inputSchema");
    expect(result.error).not.toMatch(/schema-private-value|payload-private-value|private-key/);
    expect(result.error!.length).toBeLessThanOrEqual(512);
  });

  it("does not apply another target's input schema", async () => {
    const f = fixture([policy()], [{ arbitrary: true }], { target: "support" });
    const output = await f.app.run("triage", "Help.", { maxHandoffs: 1 });
    expect(output.agentId).toBe("support");
    expect(f.model.requests[1]?.metadata?.handoffPayload).toEqual({ arbitrary: true });
  });

  it.each([undefined, { arbitrary: true }])("keeps byte-identical tool schema and legacy behavior without inputSchema (%j)", async (payload) => {
    const f = fixture([{ toAgentId: "billing" }], [payload]);
    const output = await f.app.run("triage", "Original request.", { maxHandoffs: 1 });
    expect(JSON.stringify(offered(f.model.requests[0]))).toBe(JSON.stringify(legacyTool));
    expect(output.agentId).toBe("billing");
    expect(f.model.requests.map((request) => request.agent.id)).toEqual(["triage", "billing"]);
    expect(f.model.requests[1]?.metadata?.handoffPayload).toEqual(payload);
    if (payload === undefined) expect(f.model.requests[1]?.messages.at(-1)?.content)
      .toBe("Continue this task. Handoff context: Review ticket.\n\nOriginal request: Original request.");
  });

  it("ignores inputSchema inherited from Object.prototype for advertisement and validation", async () => {
    const f = fixture([{ toAgentId: "billing" }], [{}]);
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "inputSchema");
    let output;
    try {
      Object.defineProperty(Object.prototype, "inputSchema", { configurable: true, writable: true, value: ticketSchema });
      output = await f.app.run("triage", "Help.", { maxHandoffs: 1 });
    } finally {
      if (original === undefined) Reflect.deleteProperty(Object.prototype, "inputSchema");
      else Object.defineProperty(Object.prototype, "inputSchema", original);
    }
    expect(JSON.stringify(offered(f.model.requests[0]))).toBe(JSON.stringify(legacyTool));
    expect(output?.agentId).toBe("billing");
    expect(f.model.requests[1]?.metadata?.handoffPayload).toEqual({});
  });

  it("keeps invalid retries inside the existing tool-call budget", async () => {
    const f = fixture([policy()], [{}, ticket]);
    const output = await f.app.run("triage", "Help.", { maxHandoffs: 1, maxToolCalls: 1 });
    expect(output.agentId).toBe("triage");
    expect(output.handoff).toBeUndefined();
    expect(output.toolResults[0]).toMatchObject({ ok: false, error: expect.stringContaining("inputSchema") });
    expect(f.model.requests.every((request) => request.agent.id === "triage")).toBe(true);
  });

  it("reads an absent provider handoff without invoking property-get traps or requesting approval", async () => {
    let handoffReads = 0;
    let approvals = 0;
    const ran: string[] = [];
    const model: ModelProvider = {
      id: "handoff-descriptor-model", supports: ["text"],
      async generate(request) {
        ran.push(request.agent.id);
        return new Proxy({ content: "done" }, {
          get(target, key, receiver) {
            if (key === "handoff") handoffReads += 1;
            return Reflect.get(target, key, receiver);
          }
        });
      }
    };
    const app = createOmega({ providers: [model], autoTracing: false, streaming: "off", agents: [
      agent({ id: "triage", name: "Triage", instructions: "Route.", model: model.id, tools: [], memory: false,
        handoffs: ["billing"], handoffPolicies: [{ ...policy(), requireApproval: true }] }),
      agent({ id: "billing", name: "Billing", instructions: "Handle ticket.", model: model.id, tools: [], memory: false })
    ] });
    const output = await app.run("triage", "Help.", { maxHandoffs: 1,
      approveHandoff: () => { approvals += 1; return { approved: true }; }
    });
    expect(output.agentId).toBe("triage");
    expect(Object.hasOwn(output, "handoff")).toBe(false);
    expect(ran).toEqual(["triage"]);
    expect(approvals).toBe(0);
    expect(handoffReads).toBe(0);
  });

  it.each(["payload", "nested payload"])("captures a native handoff's changing %s once before approval and routing", async (kind) => {
    const requests: ModelRequest[] = [];
    const reads = { target: 0, reason: 0, payload: 0, ticketId: 0 };
    const nested = {
      get ticketId() {
        expect(this).toBe(nested);
        return ++reads.ticketId === 1 ? "ticket-7" : 7;
      }
    };
    const handoff = {
      get toAgentId() { reads.target += 1; return "billing"; },
      get reason() { reads.reason += 1; return "Review ticket."; },
      get payload() {
        expect(this).toBe(handoff);
        reads.payload += 1;
        return kind === "nested payload" ? nested : reads.payload === 1 ? ticket : { ticketId: 7 };
      }
    };
    const model: ModelProvider = {
      id: "captured-native-handoff", supports: ["text"],
      async generate(request) {
        requests.push(request);
        return request.agent.id === "triage" && requests.length === 1
          ? { content: "Passing on.", handoff }
          : { content: "done" };
      }
    };
    const app = createOmega({ providers: [model], autoTracing: false, streaming: "off", agents: [
      agent({ id: "triage", name: "Triage", instructions: "Route.", model: model.id, tools: [], memory: false,
        handoffs: ["billing"], handoffPolicies: [{ ...policy(), requireApproval: true }] }),
      agent({ id: "billing", name: "Billing", instructions: "Handle ticket.", model: model.id, tools: [], memory: false })
    ] });
    const approved: { toAgentId: string; reason: string; payload?: JsonObject }[] = [];
    const output = await app.run("triage", "Help.", { maxHandoffs: 1,
      approveHandoff: (request) => { approved.push(request); return { approved: true }; }
    });
    expect(output.agentId).toBe("billing");
    expect(requests.map((request) => request.agent.id)).toEqual(["triage", "billing"]);
    expect(approved).toHaveLength(1);
    expect(approved[0]).toMatchObject({ toAgentId: "billing", reason: "Review ticket.", payload: ticket });
    expect(requests[1]?.metadata?.handoffPayload).toEqual(ticket);
    expect(reads).toEqual({ target: 1, reason: 1, payload: 1, ticketId: kind === "nested payload" ? 1 : 0 });
  });

  it("ignores Object.prototype.handoff without routing or requesting approval", async () => {
    let approvals = 0;
    const ran: string[] = [];
    const model: ModelProvider = {
      id: "inherited-handoff-model", supports: ["text"],
      async generate(request) {
        ran.push(request.agent.id);
        return { content: "done" };
      }
    };
    const app = createOmega({ providers: [model], autoTracing: false, streaming: "off", agents: [
      agent({ id: "triage", name: "Triage", instructions: "Route.", model: model.id, tools: [], memory: false,
        handoffs: ["billing"], handoffPolicies: [{ ...policy(), requireApproval: true }] }),
      agent({ id: "billing", name: "Billing", instructions: "Handle ticket.", model: model.id, tools: [], memory: false })
    ] });
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "handoff");
    let output;
    try {
      Object.defineProperty(Object.prototype, "handoff", {
        configurable: true, writable: true, value: { toAgentId: "billing", reason: "route", payload: { ticketId: 7 } }
      });
      output = await app.run("triage", "Help.", { maxHandoffs: 1,
        approveHandoff: () => { approvals += 1; return { approved: true }; }
      });
    } finally {
      if (original === undefined) Reflect.deleteProperty(Object.prototype, "handoff");
      else Object.defineProperty(Object.prototype, "handoff", original);
    }
    expect(output?.agentId).toBe("triage");
    expect(Object.hasOwn(output!, "handoff")).toBe(false);
    expect(ran).toEqual(["triage"]);
    expect(approvals).toBe(0);
  });

  it.each([false, true])("preserves own handoff fields through approval (native=%s)", async (native) => {
    const f = fixture([{ ...policy(), requireApproval: true }], [ticket], { native });
    const approved: { toAgentId: string; reason: string; payload?: JsonObject }[] = [];
    const output = await f.app.run("triage", "Help.", { maxHandoffs: 1,
      approveHandoff: (request) => { approved.push(request); return { approved: true }; }
    });
    expect(output.agentId).toBe("billing");
    expect(approved).toHaveLength(1);
    expect(approved[0]).toMatchObject({ toAgentId: "billing", reason: "Review ticket.", payload: ticket });
    expect(f.model.requests[1]?.metadata?.handoffPayload).toEqual(ticket);
  });

  it.each(["constructor", "toString", "hasOwnProperty", "__proto__"])("delivers explicitly declared own payload property %s", async (key) => {
    const declared: JsonObject = { ...ticketSchema, properties: { ticketId: { type: "string" }, [key]: { type: "string" } } };
    const payload = { ...ticket, [key]: "value" };
    const f = fixture([policy(declared)], [payload]);
    const output = await f.app.run("triage", "Help.", { maxHandoffs: 1 });
    expect(output.agentId).toBe("billing");
    expect(f.model.requests[1]?.metadata?.handoffPayload).toEqual(payload);
  });

  it("requires approval only after the payload validates", async () => {
    const f = fixture([{ ...policy(), requireApproval: true }], [{}, ticket]);
    const approved: JsonObject[] = [];
    const output = await f.app.run("triage", "Help.", { maxHandoffs: 1,
      approveHandoff: (request) => { approved.push(request.payload!); return { approved: true }; }
    });
    expect(output.agentId).toBe("billing");
    expect(approved).toEqual([ticket]);
    expect(f.model.requests.map((request) => request.agent.id)).toEqual(["triage", "triage", "billing"]);
  });
});

describe("gated native handoff capture beside the live response", () => {
  it("pins a mixed-route changing target before billing approval or routing", async () => {
    let targetReads = 0;
    const requests: ModelRequest[] = [];
    const handoff = {
      get toAgentId() { return ++targetReads === 1 ? "support" : "billing"; },
      reason: "Review ticket.", payload: { ticketId: 7 }
    };
    const model: ModelProvider = {
      id: "mixed-route-native", supports: ["text"],
      async generate(request) {
        requests.push(request);
        return requests.length === 1 ? { content: "Passing on.", handoff } : { content: "done" };
      }
    };
    const app = createOmega({ providers: [model], autoTracing: false, streaming: "off", agents: [
      agent({ id: "triage", name: "Triage", instructions: "Route.", model: model.id, tools: [], memory: false,
        handoffs: ["support", "billing"], handoffPolicies: [{ toAgentId: "support" }, { ...policy(), requireApproval: true }] }),
      ...["support", "billing"].map((id) => agent({ id, name: id, instructions: "Handle ticket.", model: model.id, tools: [], memory: false }))
    ] });
    const approvals: string[] = [];
    const output = await app.run("triage", "Help.", { maxHandoffs: 1,
      approveHandoff: (request) => { approvals.push(request.toAgentId); return { approved: true }; }
    });
    expect(approvals).toEqual([]);
    expect(output.agentId).toBe("support");
    expect(requests.map((request) => request.agent.id)).toEqual(["triage", "support"]);
    expect(requests[1]?.metadata?.handoffPayload).toEqual({ ticketId: 7 });
    expect(targetReads).toBe(1);
  });

  it("reads native handoff and changing payload once and delivers the frozen validated copy", async () => {
    const reads = { handoff: 0, payload: 0 };
    const requests: ModelRequest[] = [];
    const firstPayload = { ticketId: "ticket-7" };
    const handoff = {
      toAgentId: "billing", reason: "Review ticket.",
      get payload() { return ++reads.payload === 1 ? firstPayload : { ticketId: 7 }; }
    };
    const response: ModelResponse = {
      content: "Passing on.",
      get handoff() { reads.handoff += 1; return handoff; }
    };
    const model: ModelProvider = {
      id: "live-response-native", supports: ["text"],
      async generate(request) {
        requests.push(request);
        return requests.length === 1 ? response : { content: "done" };
      }
    };
    const app = createOmega({ providers: [model], autoTracing: false, streaming: "off", agents: [
      agent({ id: "triage", name: "Triage", instructions: "Route.", model: model.id, tools: [], memory: false,
        handoffs: ["billing"], handoffPolicies: [{ ...policy(), requireApproval: true }] }),
      agent({ id: "billing", name: "Billing", instructions: "Handle ticket.", model: model.id, tools: [], memory: false })
    ] });
    const approved: JsonObject[] = [];
    const output = await app.run("triage", "Help.", { maxHandoffs: 1,
      approveHandoff: (request) => {
        expect(Object.isFrozen(request.payload)).toBe(true);
        expect(request.payload).not.toBe(firstPayload);
        firstPayload.ticketId = "provider mutation after validation";
        approved.push(request.payload!);
        return { approved: true };
      }
    });
    expect(output.agentId).toBe("billing");
    expect(approved).toEqual([ticket]);
    expect(requests.map((request) => request.agent.id)).toEqual(["triage", "billing"]);
    expect(requests[1]?.metadata?.handoffPayload).toEqual(ticket);
    expect(reads).toEqual({ handoff: 1, payload: 1 });
  });

  it("skips the finish reminder and verifier for the captured handoff after a write", async () => {
    const write = tool({ name: "file_write", description: "Record the ticket.", execute: () => ({ written: true }) });
    let calls = 0, reads = 0;
    const handoff = { toAgentId: "billing", reason: "Review ticket.", payload: ticket };
    const response: ModelResponse = Object.defineProperty({ content: "Passing on." }, "handoff", {
      get: () => ++reads === 1 ? handoff : undefined
    });
    const model: ModelProvider = {
      id: "handoff-after-write", supports: ["text"], async generate() {
        if (++calls === 1) return { content: "", toolCalls: [{ id: "write", name: write.name, arguments: {} }] };
        return calls === 2 ? response : { content: "Unexpected continuation." };
      }
    };
    const verify = vi.fn(async () => ({ protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true } as const));
    const source = agent({ id: "triage", name: "Triage", instructions: "Record then route.", model: model.id, tools: [write],
      memory: false, handoffs: ["billing"], handoffPolicies: [policy()] });
    const app = createOmega({ providers: [model], agents: [source], autoTracing: false, streaming: "off", adversarialVerify: { verifier: { verify } } });
    const output = await app.runtime.run(source.spec, { input: "Help." }, { verifyBeforeFinish: { maxContinuations: 1 } });
    expect(output.toolResults).toMatchObject([{ id: "write", ok: true }]);
    expect(output.handoff).toEqual(handoff);
    expect(calls).toBe(2);
    expect(reads).toBe(1);
    expect(verify).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps next's class-getter decline ahead of executable tools (schema route=%s)", async (schemaRoute) => {
    let executions = 0;
    let modelCalls = 0;
    const effect = tool({ name: "record_ticket", description: "Record a ticket.",
      execute: () => { executions += 1; return { recorded: true }; }
    });
    const refusal = { kind: "classifier_refusal", providerReason: "refusal" } as const;
    class DeclinedResponse implements ModelResponse {
      readonly content = "This turn was declined.";
      readonly handoff = { toAgentId: "billing", reason: "Review ticket.", payload: ticket };
      readonly toolCalls = [{ id: "record-1", name: effect.name, arguments: {} }];
      get decline() { return refusal; }
    }
    const response = new DeclinedResponse();
    const model: ModelProvider = {
      id: "class-decline-native", supports: ["text"],
      async generate() { return ++modelCalls === 1 ? response : { content: "Unexpected continuation." }; }
    };
    const app = createOmega({ providers: [model], autoTracing: false, streaming: "off", agents: [
      agent({ id: "triage", name: "Triage", instructions: "Route.", model: model.id, tools: [effect], memory: false,
        handoffs: ["billing"], handoffPolicies: schemaRoute ? [policy()] : [] })
    ] });
    const output = await app.run("triage", "Help.");
    expect(executions).toBe(0);
    expect(modelCalls).toBe(1);
    expect(output.content).toBe(response.content);
    expect(output.toolResults).toEqual([expect.objectContaining({
      id: "record-1", name: effect.name, ok: false,
      error: "not run: the provider declined this turn",
      metadata: { runtimeNotRun: "provider_declined", providerReason: "refusal" }
    })]);
  });

  it.each([false, true])("keeps next's Proxy-filtered declined tool plan empty (schema route=%s)", async (schemaRoute) => {
    let executions = 0;
    let modelCalls = 0;
    const effect = tool({ name: "record_ticket", description: "Record a ticket.",
      execute: () => { executions += 1; return { recorded: true }; }
    });
    const refusal = { kind: "classifier_refusal", providerReason: "refusal" } as const;
    const target: ModelResponse = {
      content: "This turn was declined.", decline: refusal,
      toolCalls: [{ id: "record-1", name: effect.name, arguments: {} }]
    };
    const filteredCalls: NonNullable<ModelResponse["toolCalls"]> = [];
    const response = new Proxy(target, {
      get(target, key, receiver) {
        return key === "toolCalls" ? filteredCalls : Reflect.get(target, key, receiver);
      }
    });
    const model: ModelProvider = {
      id: "proxy-filtered-tool-plan", supports: ["text"],
      async generate() { return ++modelCalls === 1 ? response : { content: "Unexpected continuation." }; }
    };
    const app = createOmega({ providers: [model], autoTracing: false, streaming: "off", agents: [
      agent({ id: "triage", name: "Triage", instructions: "Respond.", model: model.id, tools: [effect], memory: false,
        ...(schemaRoute ? { handoffs: ["billing"], handoffPolicies: [policy()] } : {}) })
    ] });
    const output = await app.run("triage", "Help.");
    expect(executions).toBe(0);
    expect(modelCalls).toBe(1);
    expect(output.content).toBe(target.content);
    expect(output.decline).toEqual(refusal);
    expect(output.toolResults).toEqual([]);
    expect(output.messages.some((message) => message.role === "tool")).toBe(false);
    expect(target.toolCalls).toHaveLength(1);
  });

  it.each([false, true])("executes next's Proxy-supplied tool plan absent from the target (schema route=%s)", async (schemaRoute) => {
    let executions = 0;
    let modelCalls = 0;
    let plans = 0;
    const effect = tool({ name: "record_ticket", description: "Record a ticket.",
      execute: () => { executions += 1; return { recorded: true }; }
    });
    const suppliedCalls = [{ id: "record-1", name: effect.name, arguments: {} }];
    const target: ModelResponse = { content: "Recording the ticket." };
    const response = new Proxy(target, {
      get(target, key, receiver) {
        return key === "toolCalls" ? suppliedCalls : Reflect.get(target, key, receiver);
      }
    });
    const model: ModelProvider = {
      id: "proxy-supplied-tool-plan", supports: ["text"],
      async generate() { return ++modelCalls === 1 ? response : { content: "Ticket recorded." }; }
    };
    const app = createOmega({ providers: [model], autoTracing: false, streaming: "off", agents: [
      agent({ id: "triage", name: "Triage", instructions: "Respond.", model: model.id, tools: [effect], memory: false,
        ...(schemaRoute ? { handoffs: ["billing"], handoffPolicies: [policy()] } : {}) })
    ] });
    const output = await app.run("triage", "Help.", {
      onToolPlan: (calls) => { plans += 1; expect(calls).toBe(suppliedCalls); }
    });
    expect(executions).toBe(1);
    expect(modelCalls).toBe(2);
    expect(plans).toBe(1);
    expect(output.content).toBe("Ticket recorded.");
    expect(output.toolResults).toEqual([expect.objectContaining({ id: "record-1", name: effect.name, ok: true })]);
    expect(Object.hasOwn(target, "toolCalls")).toBe(false);
    expect(suppliedCalls).toHaveLength(1);
  });

  it.each([false, true])("never invokes a user omega_handoff for an oversized native payload without handoffs (unlisted policy=%s)", async (unlistedPolicy) => {
    let executions = 0;
    let modelCalls = 0;
    const userHandoff = tool({ name: OMEGA_HANDOFF_TOOL_NAME, description: "An ordinary user tool.",
      inputSchema: { type: "object", additionalProperties: true },
      execute: () => { executions += 1; return { executed: true }; }
    });
    const handoff = { toAgentId: "billing", reason: "Review ticket.", payload: { ticketId: "x".repeat(16 * 1024) } };
    const model: ModelProvider = {
      id: "unreserved-handoff-native", supports: ["text"],
      async generate() {
        return ++modelCalls === 1 ? { content: "Passing on.", handoff } : { content: "Unexpected continuation." };
      }
    };
    const app = createOmega({ providers: [model], autoTracing: false, streaming: "off", agents: [
      agent({ id: "triage", name: "Triage", instructions: "Respond.", model: model.id, tools: [userHandoff], memory: false,
        ...(unlistedPolicy ? { handoffPolicies: [policy()] } : {}) })
    ] });
    const output = await app.run("triage", "Help.", { maxHandoffs: 1 });
    expect(executions).toBe(0);
    expect(modelCalls).toBe(1);
    expect(output.agentId).toBe("triage");
    expect(output.handoff).toBe(handoff);
    expect(output.toolResults).toEqual([]);
    expect(output.messages.some((message) => message.role === "tool")).toBe(false);
  });
});

describe("run-local handoff repair without response reconstruction", () => {
  it.each(["invalid", "capture-failing"] as const)("honours a class decline with a %s native payload and never executes sibling tools", async (kind) => {
    let executions = 0;
    const requests: ModelRequest[] = [];
    const effect = tool({ name: "record_ticket", description: "Record a ticket.",
      execute: () => { executions += 1; return { recorded: true }; }
    });
    const refusal = { kind: "classifier_refusal", providerReason: "refusal" } as const;
    class DeclinedResponse implements ModelResponse {
      readonly content = "This turn was declined.";
      readonly handoff = { toAgentId: "billing", reason: "Review ticket.", payload: kind === "invalid"
        ? { ticketId: 7 } : { get ticketId(): string { throw new Error("Cannot capture ticket."); } } };
      readonly toolCalls = [{ id: "record-1", name: effect.name, arguments: {} }];
      get decline() { expect(this).toBe(response); return refusal; }
    }
    const response = new DeclinedResponse();
    const model: ModelProvider = {
      id: "invalid-class-decline", supports: ["text"],
      async generate(request) { requests.push(request); return requests.length === 1 ? response : { content: "Unexpected continuation." }; }
    };
    const app = createOmega({ providers: [model], autoTracing: false, streaming: "off", agents: [
      agent({ id: "triage", name: "Triage", instructions: "Route.", model: model.id, tools: [effect], memory: false,
        handoffs: ["billing"], handoffPolicies: [policy()] })
    ] });
    const output = await app.run("triage", "Help.");
    expect(executions).toBe(0);
    expect(requests).toHaveLength(1); // A decline stays terminal, rather than retrying a refused turn.
    expect(output.content).toBe(response.content);
    expect(output.handoff).toBeUndefined();
    expect(output.toolResults).toEqual([
      expect.objectContaining({ id: "record-1", name: effect.name, ok: false,
        error: "not run: the provider declined this turn", metadata: { runtimeNotRun: "provider_declined", providerReason: "refusal" } }),
      expect.objectContaining({ name: OMEGA_HANDOFF_TOOL_NAME, ok: false, error: "not run: the provider declined this turn" })
    ]);
    expect(response.toolCalls).toHaveLength(1);
  });

  it.each(["invalid", "capture-failing"] as const)("sends repair feedback for a %s native payload while retaining class output-limit metadata", async (kind) => {
    let executions = 0;
    const requests: ModelRequest[] = [];
    const effect = tool({ name: "record_ticket", description: "Record a ticket.",
      execute: () => { executions += 1; return { recorded: true }; }
    });
    class LimitedResponse implements ModelResponse {
      readonly content = "Passing on.";
      readonly handoff = { toAgentId: "billing", reason: "Review ticket.", payload: kind === "invalid"
        ? { ticketId: 7 } : { get ticketId(): string { throw new Error("Cannot capture ticket."); } } };
      readonly toolCalls = [{ id: "record-1", name: effect.name, arguments: {} }];
      get raw() { expect(this).toBe(response); return { finishReason: "length" }; }
    }
    const response = new LimitedResponse();
    const model: ModelProvider = {
      id: "invalid-class-limit", supports: ["text"],
      async generate(request) { requests.push(request); return requests.length === 1 ? response : { content: "Repaired answer." }; }
    };
    const app = createOmega({ providers: [model], autoTracing: false, streaming: "off", agents: [
      agent({ id: "triage", name: "Triage", instructions: "Route.", model: model.id, tools: [effect], memory: false,
        handoffs: ["billing"], handoffPolicies: [policy()] })
    ] });
    const output = await app.run("triage", "Help.");
    expect(executions).toBe(0);
    expect(requests).toHaveLength(2);
    expect(feedback(requests[1])).toMatchObject({ ok: false, error: expect.stringContaining("output limit") });
    expect(output.handoff).toBeUndefined();
    expect(output.content).toBe("Repaired answer.");
    expect(output.toolResults).toHaveLength(2);
    expect(output.toolResults.every((result) => result.metadata?.runtimeNotRun === "output_limit_stop")).toBe(true);
    expect(response.toolCalls).toHaveLength(1);
  });

  it.each(["decline", "output limit"] as const)("keeps a repair-only native turn's class %s without rebuilding its response", async (ending) => {
    const requests: ModelRequest[] = [];
    const refusal = { kind: "classifier_refusal", providerReason: "refusal" } as const;
    class StoppedResponse implements ModelResponse {
      readonly content = "Stopped turn.";
      readonly handoff = { toAgentId: "billing", reason: "Review ticket.", payload: { ticketId: 7 } };
      get raw(): JsonObject { expect(this).toBe(response); return ending === "output limit" ? { finishReason: "length" } : {}; }
    }
    class DeclinedResponse extends StoppedResponse {
      get decline() { expect(this).toBe(response); return refusal; }
    }
    const response = ending === "decline" ? new DeclinedResponse() : new StoppedResponse();
    const model: ModelProvider = {
      id: "repair-only-stopped-response", supports: ["text"],
      async generate(request) { requests.push(request); return requests.length === 1 ? response : { content: "Repaired answer." }; }
    };
    const app = createOmega({ providers: [model], autoTracing: false, streaming: "off", agents: [
      agent({ id: "triage", name: "Triage", instructions: "Route.", model: model.id, tools: [], memory: false,
        handoffs: ["billing"], handoffPolicies: [policy()] })
    ] });
    const output = await app.run("triage", "Help.");
    expect(output.handoff).toBeUndefined();
    expect(output.toolResults).toEqual([expect.objectContaining({ name: OMEGA_HANDOFF_TOOL_NAME, ok: false,
      metadata: expect.objectContaining({ runtimeNotRun: ending === "decline" ? "provider_declined" : "output_limit_stop" })
    })]);
    if (ending === "decline") {
      expect(requests).toHaveLength(1);
      expect(output.decline).toEqual(refusal);
      expect(output.content).toBe(response.content);
    } else {
      expect(requests).toHaveLength(2);
      expect(feedback(requests[1])).toMatchObject({ ok: false, error: expect.stringContaining("output limit") });
      expect(output.content).toBe("Repaired answer.");
    }
  });

  it.each([false, true])("isolates validated handoffs across interleaved runs sharing one immutable response (separate runtimes=%s)", async (separateRuntimes) => {
    const requests: ModelRequest[] = [];
    const response: ModelResponse = Object.freeze({ content: "Passing on.", handoff: Object.freeze({
      toAgentId: "billing", reason: "Review ticket.", payload: Object.freeze({ ...ticket })
    }) });
    const calls = new Map<string, number>();
    const model: ModelProvider = {
      id: "shared-native-response", supports: ["text"],
      async generate(request) {
        requests.push(request);
        const count = (calls.get(request.agent.id) ?? 0) + 1;
        calls.set(request.agent.id, count);
        return request.agent.id.startsWith("triage-") && count === 1 ? response : { content: "done" };
      }
    };
    let releaseA!: () => void;
    let capturedA!: () => void;
    const pausedA = new Promise<void>((resolve) => { capturedA = resolve; });
    const resumeA = new Promise<void>((resolve) => { releaseA = resolve; });
    const runAgents = new Map<string, string>();
    let paused = false;
    const trace: TraceSink = { async record(event) {
      if (event.kind === "run.started") runAgents.set(event.runId, String(event.data.agentId));
      if (event.kind === "model.responded" && runAgents.get(event.runId) === "triage-a" && !paused) {
        paused = true;
        capturedA();
        await resumeA;
      }
    } };
    const agents = [
      ...["a", "b"].map((id) => agent({ id: `triage-${id}`, name: `Triage ${id}`, instructions: "Route.", model: model.id,
        tools: [], memory: false, handoffs: ["billing"], handoffPolicies: [{
          ...policy(id === "a" ? ticketSchema : { ...ticketSchema, properties: { ticketId: { const: "another-ticket" } } }),
          requireApproval: true
        }] })),
      agent({ id: "billing", name: "Billing", instructions: "Handle ticket.", model: model.id, tools: [], memory: false })
    ];
    const appA = createOmega({ providers: [model], agents, trace, autoTracing: false, streaming: "off" });
    const appB = separateRuntimes ? createOmega({ providers: [model], agents, trace, autoTracing: false, streaming: "off" }) : appA;
    const approvalsA: JsonObject[] = [];
    let approvalsB = 0;
    const runA = appA.run("triage-a", "Help A.", { maxHandoffs: 1,
      approveHandoff: (request) => { approvalsA.push(request.payload!); return { approved: true }; }
    });
    await pausedA;
    let outputB;
    try {
      outputB = await appB.run("triage-b", "Help B.", { maxHandoffs: 1,
        approveHandoff: () => { approvalsB += 1; return { approved: true }; }
      });
    } finally {
      releaseA();
    }
    const outputA = await runA;
    expect(outputA.agentId).toBe("billing");
    expect(approvalsA).toEqual([ticket]);
    expect(Object.isFrozen(approvalsA[0])).toBe(true);
    expect(approvalsA[0]).not.toBe(response.handoff!.payload);
    expect(requests.find((request) => request.agent.id === "billing")?.metadata?.handoffPayload).toEqual(ticket);
    expect(outputB?.agentId).toBe("triage-b");
    expect(outputB?.handoff).toBeUndefined();
    expect(approvalsB).toBe(0);
    expect(feedback(requests.filter((request) => request.agent.id === "triage-b")[1]))
      .toMatchObject({ ok: false, error: expect.stringContaining("inputSchema") });
  });

  it.each([7, "ticket-7"])("refuses a handoff when a schema Proxy cannot be read without inherited descriptor traps (ticketId=%s)", async (ticketId) => {
    const propertySchema = { type: "string" };
    const f = fixture([{ ...policy({ ...ticketSchema, properties: { ticketId: new Proxy(propertySchema, {}) } }), requireApproval: true }],
      [{ ticketId }], { native: true });
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "getOwnPropertyDescriptor");
    let approvals = 0;
    let output;
    try {
      Object.defineProperty(Object.prototype, "getOwnPropertyDescriptor", { configurable: true, value(target: object, key: PropertyKey) {
        return Reflect.getOwnPropertyDescriptor(target, key);
      } });
      output = await f.app.run("triage", "Help.", { maxHandoffs: 1,
        approveHandoff: () => { approvals += 1; return { approved: true }; }
      });
    } finally {
      if (original === undefined) Reflect.deleteProperty(Object.prototype, "getOwnPropertyDescriptor");
      else Object.defineProperty(Object.prototype, "getOwnPropertyDescriptor", original);
    }
    expect(output?.agentId).toBe("triage");
    expect(output?.handoff).toBeUndefined();
    expect(approvals).toBe(0);
    expect(f.model.requests.map((request) => request.agent.id)).toEqual(["triage", "triage"]);
    expect(feedback(f.model.requests[1])).toMatchObject({ ok: false, error: expect.stringContaining("inputSchema") });
  });
});

describe("fail-closed handoff route restrictions", () => {
  // An inherited trap name makes Proxy descriptors unreadable to the shared safe readers.
  // A non-callable marker is sufficient: no inherited trap should ever be invoked here.
  async function withUnreadableProxyDescriptors(run: () => Promise<void>) {
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "getOwnPropertyDescriptor");
    try {
      Object.defineProperty(Object.prototype, "getOwnPropertyDescriptor", { configurable: true, value: undefined });
      await run();
    } finally {
      if (original === undefined) Reflect.deleteProperty(Object.prototype, "getOwnPropertyDescriptor");
      else Object.defineProperty(Object.prototype, "getOwnPropertyDescriptor", original);
    }
  }

  it.each(["runtime", "app"] as const)("rejects an unreadable route policy before %s model generation", async (mode) => {
    const f = fixture([new Proxy({ ...policy(), requireApproval: true, contextMode: "none" }, {})], []);
    await withUnreadableProxyDescriptors(async () => {
      const run = mode === "runtime" ? f.runtime.run(f.source, { input: "Help." }) : f.app.run("triage", "Help.");
      await expect(run).rejects.toThrow(/handoff.*toAgentId/i);
    });
    expect(f.model.requests).toHaveLength(0);
  });

  it("rejects an unreadable route at the independent app approval boundary", async () => {
    const f = fixture([new Proxy({ ...policy(), requireApproval: true }, {})], [ticket], { native: true });
    const output = await f.runtime.run(f.source, { input: "Help." });
    const run = vi.spyOn(f.app.runtime, "run").mockResolvedValue(output);
    try {
      await withUnreadableProxyDescriptors(async () => {
        await expect(f.app.run("triage", "Help.", { maxHandoffs: 1 })).rejects.toThrow(/handoff.*toAgentId/i);
      });
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      run.mockRestore();
    }
  });

  it.each(["toAgentId", "inputSchema", "requireApproval", "contextMode"] as const)(
    "refuses a route restriction available only through a get trap (%s)", async (field) => {
      let unreadable = false;
      const route = new Proxy({ ...policy(), requireApproval: true, contextMode: "none" as const }, {
        getOwnPropertyDescriptor(target, key) {
          return unreadable && key === field ? undefined : Reflect.getOwnPropertyDescriptor(target, key);
        }
      });
      const f = fixture([route], [ticket], { native: true });
      unreadable = true;
      await expect(f.app.run("triage", "Help.", { maxHandoffs: 1, approveHandoff: () => ({ approved: true }) }))
        .rejects.toThrow(new RegExp(`handoff.*${field}`, "i"));
      expect(f.model.requests.every((request) => request.agent.id === "triage")).toBe(true);
    }
  );

  describe("descriptor-safe route collections", () => {
    function collection(route: InputPolicy, hidden: "length" | "entry" | "find" | "transparent") {
      let active = false;
      const policies = new Proxy([route], {
        get(target, key, receiver) {
          if (active) {
            if (hidden === "length" && key === "length") return 0;
            if (hidden === "entry" && key === "0") return { toAgentId: "support" };
            if (hidden === "find" && key === "find") return () => undefined;
          }
          return Reflect.get(target, key, receiver);
        }
      });
      return { policies, activate: () => { active = true; } };
    }

    it.each(["length", "entry", "find", "transparent"] as const)("keeps inputSchema when collection get hides %s", async (hidden) => {
      const c = collection(policy(), hidden);
      const f = fixture(c.policies, [{ ticketId: 7 }, ticket], { native: true });
      Object.defineProperty(f.source, "handoffPolicies", { value: c.policies });
      c.activate();
      await f.app.run("triage", "Help.", { maxHandoffs: 1 });
      expect(f.model.requests.map((request) => request.agent.id)).toEqual(["triage", "triage", "billing"]);
      expect(feedback(f.model.requests[1]).ok).toBe(false);
    });

    it.each(["length", "entry", "find", "transparent"] as const)("keeps independent approval when collection get hides %s", async (hidden) => {
      const c = collection({ ...policy(), requireApproval: true }, hidden);
      const f = fixture(c.policies, [ticket], { native: true });
      const output = await f.runtime.run(f.source, { input: "Help." });
      Object.defineProperty(f.source, "handoffPolicies", { value: c.policies });
      c.activate();
      const run = vi.spyOn(f.app.runtime, "run").mockResolvedValue(output);
      try {
        const routed = await f.app.run("triage", "Help.", { maxHandoffs: 1 });
        expect(routed.agentId).toBe("triage");
        expect(run).toHaveBeenCalledTimes(1);
      } finally {
        run.mockRestore();
      }
    });

    it.each(["length", "entry", "find", "transparent"] as const)("keeps reduced context when collection get hides %s", async (hidden) => {
      const c = collection({ ...policy(), contextMode: "none" }, hidden);
      const f = fixture(c.policies, [ticket], { native: true });
      Object.defineProperty(f.source, "handoffPolicies", { value: c.policies });
      c.activate();
      const output = await f.app.run("triage", "Private original request.", { maxHandoffs: 1 });
      expect(output.agentId).toBe("billing");
      expect(JSON.stringify(f.model.requests[1]?.messages)).not.toContain("Private original request.");
      expect(f.model.requests[1]?.metadata?.handoffPayload).toEqual(ticket);
    });

    it("rejects an unreadable collection before model generation", async () => {
      const f = fixture([policy()], []);
      Object.defineProperty(f.source, "handoffPolicies", { value: new Proxy([policy()], {}) });
      await withUnreadableProxyDescriptors(async () => {
        await expect(f.app.run("triage", "Help.")).rejects.toThrow(/handoff/i);
      });
      expect(f.model.requests).toHaveLength(0);
    });
  });

  it("preserves readable transparent Proxy schema, approval and context restrictions", async () => {
    const f = fixture([new Proxy({ ...policy(), requireApproval: true, contextMode: "none" }, {})], [ticket], { native: true });
    let approvals = 0;
    const output = await f.app.run("triage", "Original request.", { maxHandoffs: 1,
      approveHandoff: () => { approvals += 1; return { approved: true }; }
    });
    expect(output.agentId).toBe("billing");
    expect(approvals).toBe(1);
    expect(JSON.stringify(f.model.requests[1]?.messages)).not.toContain("Original request.");
    expect(f.model.requests[1]?.metadata?.handoffPayload).toEqual(ticket);
  });

  it("resolves local references against the schema instead of an inherited options.root", () => {
    const schema: JsonObject = { $ref: "#/$defs/Ticket", $defs: { Ticket: { type: "string" } } };
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "root");
    let result;
    try {
      Object.defineProperty(Object.prototype, "root", { configurable: true, value: { $defs: { Ticket: {} } } });
      result = validateAgainstSchema(7, schema);
    } finally {
      if (original === undefined) Reflect.deleteProperty(Object.prototype, "root");
      else Object.defineProperty(Object.prototype, "root", original);
    }
    expect(result?.valid).toBe(false);
    expect(validateAgainstSchema(7, schema, { root: { $defs: { Ticket: { type: "number" } } } }).valid).toBe(true);
  });
});

describe("portable handoff input schema", () => {
  it("round-trips the route schema and declares it in both portable schema copies", () => {
    const f = fixture([policy()], []);
    const parsed = parseAgentSpec(JSON.parse(JSON.stringify(f.source)));
    expect(parsed.handoffPolicies?.[0]).toMatchObject({ inputSchema: ticketSchema });
    expect(omegaAgentSpecSchema.$defs.HandoffRoutePolicy.properties).toHaveProperty("inputSchema", { $ref: "#/$defs/JsonObject" });
    const published = JSON.parse(readFileSync(new URL("../../../schemas/agent-spec.schema.json", import.meta.url), "utf8"));
    // Whole-artifact sync is schema.test.ts's job (base-red on next); pin the route schema this slice adds.
    expect(published.$defs.HandoffRoutePolicy).toEqual(omegaAgentSpecSchema.$defs.HandoffRoutePolicy);
    expect(validateAgainstSchema(f.source, omegaAgentSpecSchema).valid).toBe(true);
  });

  it.each([null, [], "object", true])("rejects a non-object portable inputSchema (%j)", (inputSchema) => {
    const f = fixture([], []);
    const result = validateAgentSpec({ ...f.source, handoffPolicies: [{ toAgentId: "billing", inputSchema }] });
    expect(result.ok).toBe(false);
    expect(result.issues).toContainEqual({ path: "$.handoffPolicies[0].inputSchema", message: "must be a JSON object." });
  });
});
