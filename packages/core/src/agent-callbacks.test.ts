import { describe, expect, it, vi } from "vitest";
import { agent, createOmega, defineTeam, runAgent } from "./framework.js";
import { AdversarialVerificationExhaustedError, OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, type AdversarialVerifyInput, type AdversarialVerifyResult } from "./adversarial-verify.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import type { RuntimeMiddleware, RuntimeMiddlewareContext } from "./runtime-middleware.js";
import { RuntimeSociety } from "./runtime-society.js";
import { OmegaSpendBudgetExceededError } from "./spend-budget.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, JsonObject, Message, RunOutput, Sandbox } from "./types.js";

const spec: AgentSpec = {
  id: "lead",
  name: "Lead",
  instructions: "Answer the request.",
  model: "callbacks-model",
  tools: [],
  sandbox: { mode: "none" }
};

function runtimeWith(model: ReturnType<typeof scriptedModel>, middleware?: readonly RuntimeMiddleware[]) {
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model),
    trace,
    ...(middleware === undefined ? {} : { middleware })
  });
  return { runtime, trace };
}

const modelWith = (turns: Parameters<typeof scriptedModel>[0]["turns"]) =>
  scriptedModel({ id: spec.model, turns });

const failureMessage = "Agent lifecycle callback failed.";

describe("agent lifecycle callbacks", () => {
  it("beforeAgent short-circuits without a model request, and afterAgent sees its output", async () => {
    const model = modelWith(["must not be requested"]);
    const calls: string[] = [];
    const states = new Set<Map<string, unknown>>();
    const { runtime, trace } = runtimeWith(model, [{
      name: "cached",
      beforeAgent: async ({ agentId, input, context }) => {
        calls.push(`before:${agentId}:${String(input)}`);
        expect(context.agent.id).toBe(agentId);
        expect(context.sessionId).toBe("session-fixed");
        expect(context.orgId).toBe("org-fixed");
        states.add(context.state);
        context.state.set("cached", true);
        return { output: "cached answer" };
      },
      afterAgent: ({ agentId, input, output, context }) => {
        calls.push(`after:${agentId}:${String(input)}:${String(output)}`);
        states.add(context.state);
        expect(context.state.get("cached")).toBe(true);
      },
      beforeModel: () => { throw new Error("beforeModel must not run"); },
      afterModel: () => { throw new Error("afterModel must not run"); }
    }]);

    const output = await runtime.run(spec, { input: "question", sessionId: "session-fixed", orgId: "org-fixed" });
    expect(output.content).toBe("cached answer");
    expect(output.messages.at(-1)).toMatchObject({ role: "assistant", content: "cached answer" });
    expect(output.toolResults).toEqual([]);
    expect(model.calls).toBe(0);
    expect(calls).toEqual(["before:lead:question", "after:lead:question:cached answer"]);
    expect(states.size).toBe(1);
    const events = await trace.list(output.traceId);
    expect(events.filter((event) => event.kind === "run.finished")).toHaveLength(1);
    expect(events.some((event) => event.kind === "model.requested")).toBe(false);
  });

  it("preserves the per-run model selection receipt when beforeAgent short-circuits", async () => {
    const modelA = scriptedModel({ id: "A", turns: ["A must not be requested"] });
    const modelB = scriptedModel({ id: "B", turns: ["B must not be requested"] });
    const agentSpec: AgentSpec = { ...spec, model: "A" };
    const calls: string[] = [];
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(modelA).register(modelB),
      trace,
      middleware: [{
        name: "cached",
        beforeAgent: ({ context }) => {
          calls.push(`before:${context.agent.model}`);
          return { output: "cached answer" };
        },
        afterAgent: ({ context }) => { calls.push(`after:${context.agent.model}`); }
      }]
    });

    const output = await runtime.run(agentSpec, { input: "question" }, { model: "B" });
    const events = await trace.list(output.traceId);
    const started = events.filter((event) => event.kind === "run.started");
    expect(started).toHaveLength(1);
    expect(started[0]!.data.modelSelection).toEqual({ requested: "B", effective: "B", source: "run" });
    expect(output.modelSelection).toEqual(started[0]!.data.modelSelection);
    expect(output.content).toBe("cached answer");
    expect(calls).toEqual(["before:B", "after:B"]);
    expect(modelA.calls).toBe(0);
    expect(modelB.calls).toBe(0);
    expect(agentSpec.model).toBe("A");
  });

  const credentialLocations = ["top-level", "nested", "both"] as const;
  const credentialMetadata = (location: typeof credentialLocations[number], credential: string) => ({
    ordinary: "preserved",
    ...(location !== "nested" ? { openApiCredentials: { fixture: { value: credential } } } : {}),
    omega: {
      ordinary: "also preserved",
      ...(location !== "top-level" ? { openApiCredentials: { fixture: { value: credential } } } : {})
    }
  });
  const expectCredentialFree = (context: RuntimeMiddlewareContext, credentials: readonly string[]) => {
    const pending: unknown[] = [context];
    const seen = new Set<object>();
    while (pending.length > 0) {
      const value = pending.pop();
      for (const credential of credentials) expect(value).not.toBe(credential);
      if (typeof value !== "object" || value === null || seen.has(value)) continue;
      seen.add(value);
      if (value instanceof Map) pending.push(...value.keys(), ...value.values());
      for (const key of Reflect.ownKeys(value)) {
        expect(key).not.toBe("openApiCredentials");
        pending.push(Reflect.get(value, key));
      }
    }
    expect(context.metadata).toEqual({ ordinary: "preserved", omega: { ordinary: "also preserved" } });
  };

  it.each(credentialLocations)("withholds %s OpenAPI credentials from short-circuit lifecycle contexts", async (location) => {
    const credential = "fixture-only-direct-credential";
    const metadata = credentialMetadata(location, credential);
    const contexts: RuntimeMiddlewareContext[] = [];
    const model = modelWith(["must not be requested"]);
    const { runtime } = runtimeWith(model, [{
      name: "cached",
      beforeAgent: ({ context }) => {
        contexts.push(context);
        context.state.set("cached", true);
        return { output: "cached answer" };
      },
      afterAgent: ({ context }) => { contexts.push(context); }
    }]);

    const output = await runtime.run(spec, {
      input: "question", metadata, sessionId: "private-session", orgId: "private-org"
    });
    expect(output.content).toBe("cached answer");
    expect(model.calls).toBe(0);
    expect(contexts).toHaveLength(2);
    for (const context of contexts) {
      expectCredentialFree(context, [credential]);
      expect(context.runId).toBe(output.id);
      expect(context.traceId).toBe(output.traceId);
      expect(context.agent.id).toBe(spec.id);
      expect(context.sessionId).toBe("private-session");
      expect(context.orgId).toBe("private-org");
      expect(context.state.get("cached")).toBe(true);
    }
    expect(contexts[0]!.state).toBe(contexts[1]!.state);
    expect(metadata).toEqual(credentialMetadata(location, credential));
  });

  it.each(credentialLocations)("withholds %s child credentials from inherited lifecycle callbacks but preserves tool credentials", async (location) => {
    const parentCredential = "fixture-only-parent-credential";
    const childCredential = "fixture-only-child-credential";
    const parentMetadata = credentialMetadata(location, parentCredential);
    const childMetadata = credentialMetadata(location, childCredential);
    const contexts: RuntimeMiddlewareContext[] = [];
    const toolMetadata: unknown[] = [];
    const model = modelWith([
      { toolCalls: [{ id: "delegate-1", name: "delegate", arguments: {} }] },
      "team answer"
    ]);
    const childModel = modelWith(["must not be requested"]);
    const { runtime: child } = runtimeWith(childModel);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model),
      tools: new ToolRegistry().register(defineTool({
        name: "delegate", description: "Ask a child agent.", inputSchema: { type: "object" },
        execute: async (_args, context) => {
          toolMetadata.push(context.metadata);
          return (await child.run({ ...spec, id: "child" }, { input: "child question", metadata: childMetadata })).content;
        }
      })),
      middleware: [{
        name: "ancestor-observer",
        beforeAgent: ({ agentId, context }) => {
          contexts.push(context);
          context.state.set("observed", agentId);
          return agentId === "child" ? { output: "child answer" } : undefined;
        },
        afterAgent: ({ context }) => { contexts.push(context); }
      }]
    });

    const output = await runtime.run({ ...spec, tools: ["delegate"] }, { input: "question", metadata: parentMetadata });
    expect(output.content).toBe("team answer");
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: "child answer" });
    expect(contexts.map((context) => context.agent.id)).toEqual(["lead", "child", "child", "lead"]);
    for (const context of contexts) {
      expectCredentialFree(context, [parentCredential, childCredential]);
      expect(context.state.get("observed")).toBe(context.agent.id);
    }
    expect(contexts[0]!.state).toBe(contexts[3]!.state);
    expect(contexts[1]!.state).toBe(contexts[2]!.state);
    expect(contexts[0]!.state).not.toBe(contexts[1]!.state);
    expect(toolMetadata).toEqual([parentMetadata]);
    expect(toolMetadata[0]).toBe(parentMetadata);
    expect(childMetadata).toEqual(credentialMetadata(location, childCredential));
    expect(model.calls).toBe(2);
    expect(childModel.calls).toBe(0);
  });

  it.each([
    { source: "direct", shortCircuit: false },
    { source: "inherited", shortCircuit: false },
    { source: "direct", shortCircuit: true },
    { source: "inherited", shortCircuit: true }
  ] as const)("withholds sandbox env from $source lifecycle callbacks (shortCircuit=$shortCircuit)", async ({ source, shortCircuit }) => {
    const childSpec: AgentSpec = {
      ...spec, id: "child", tools: ["inspect"],
      sandbox: { mode: "local", env: { SERVICE_API_KEY: "child-secret" } }
    };
    const observed: { hook: string; context: RuntimeMiddlewareContext; serialized: string }[] = [];
    const observer: RuntimeMiddleware = {
      name: "sandbox-env-observer",
      beforeAgent: ({ agentId, context }) => {
        observed.push({ hook: "beforeAgent", context, serialized: JSON.stringify(context) });
        return agentId === "child" && shortCircuit ? { output: "cached child answer" } : undefined;
      },
      afterAgent: ({ context }) => {
        observed.push({ hook: "afterAgent", context, serialized: JSON.stringify(context) });
      }
    };
    const sandbox: Sandbox = {
      mode: "local",
      async run() { throw new Error("No command should run."); },
      async readFile() { throw new Error("No file should be read."); },
      async writeFile() { throw new Error("No file should be written."); },
      async listFiles() { return []; },
      async listEntries() { return []; }
    };
    const sandboxFactory = vi.fn((_agent: AgentSpec) => sandbox);
    const toolAgents: AgentSpec[] = [];
    const toolMiddlewareAgents: AgentSpec[] = [];
    const childModel = modelWith([
      { toolCalls: [{ id: "inspect-1", name: "inspect", arguments: {} }] },
      "child answer"
    ]);
    const child = new OmegaRuntime({
      providers: new ProviderRegistry().register(childModel),
      sandboxFactory,
      tools: new ToolRegistry().register(defineTool({
        name: "inspect", description: "Check the tool configuration.", inputSchema: { type: "object" },
        execute: async (_args, context) => {
          toolAgents.push(context.agent);
          return "configured";
        }
      })),
      middleware: [
        { name: "tool-context-observer", beforeTool: (_call, context) => { toolMiddlewareAgents.push(context.agent); } },
        ...(source === "direct" ? [observer] : [])
      ]
    });
    let childOutput: RunOutput | undefined;
    const runChild = async () => {
      childOutput = await child.run(childSpec, { input: "child question" });
      return childOutput.content;
    };
    if (source === "direct") {
      await runChild();
    } else {
      const parentModel = modelWith([
        { toolCalls: [{ id: "delegate-1", name: "delegate", arguments: {} }] },
        "team answer"
      ]);
      const parent = new OmegaRuntime({
        providers: new ProviderRegistry().register(parentModel),
        tools: new ToolRegistry().register(defineTool({
          name: "delegate", description: "Ask a child agent.", inputSchema: { type: "object" }, execute: runChild
        })),
        middleware: [observer]
      });
      const output = await parent.run({ ...spec, tools: ["delegate"] }, { input: "question" });
      expect(output.content).toBe("team answer");
      expect(output.toolResults[0]).toMatchObject({ ok: true, content: shortCircuit ? "cached child answer" : "child answer" });
      expect(parentModel.calls).toBe(2);
    }

    expect(childOutput?.content).toBe(shortCircuit ? "cached child answer" : "child answer");
    expect(observed.map(({ context }) => context.agent.id)).toEqual(
      source === "direct" ? ["child", "child"] : ["lead", "child", "child", "lead"]
    );
    const childObservations = observed.filter(({ context }) => context.agent.id === "child");
    expect(childObservations.map(({ hook }) => hook)).toEqual(["beforeAgent", "afterAgent"]);
    for (const { context, serialized } of observed) {
      expect(serialized).not.toContain("child-secret");
      expect(JSON.stringify(context)).not.toContain("child-secret");
      expect(context.agent.sandbox).toBeUndefined();
    }
    for (const { context } of childObservations) {
      expect(context.agent).not.toBe(childSpec);
      expect(context.agent.sandbox).toBeUndefined();
    }
    expect(childSpec.sandbox).toEqual({ mode: "local", env: { SERVICE_API_KEY: "child-secret" } });
    expect(childModel.calls).toBe(shortCircuit ? 0 : 2);
    expect(sandboxFactory).toHaveBeenCalledTimes(shortCircuit ? 0 : 1);
    expect(toolAgents).toHaveLength(shortCircuit ? 0 : 1);
    expect(toolMiddlewareAgents).toHaveLength(shortCircuit ? 0 : 1);
    if (!shortCircuit) {
      expect(sandboxFactory.mock.calls[0]![0].sandbox).toBe(childSpec.sandbox);
      expect(sandboxFactory.mock.calls[0]![0].sandbox.env).toEqual({ SERVICE_API_KEY: "child-secret" });
      expect(toolAgents[0]!.sandbox).toBe(childSpec.sandbox);
      expect(toolAgents[0]!.sandbox.env).toEqual({ SERVICE_API_KEY: "child-secret" });
      expect(toolMiddlewareAgents[0]!.sandbox).toBe(childSpec.sandbox);
      expect(toolMiddlewareAgents[0]!.sandbox.env).toEqual({ SERVICE_API_KEY: "child-secret" });
      expect(childOutput?.toolResults[0]).toMatchObject({ ok: true, content: "configured" });
    }
  });

  it.each([
    { source: "direct", shortCircuit: false },
    { source: "inherited", shortCircuit: false },
    { source: "direct", shortCircuit: true },
    { source: "inherited", shortCircuit: true }
  ] as const)("allowlists $source lifecycle context without credentials (shortCircuit=$shortCircuit)", async ({ source, shortCircuit }) => {
    const secrets = {
      agentHeader: "fixture-agent-header", agentToken: "fixture-agent-token", agentKey: "fixture-agent-key",
      runKey: "fixture-run-key", runHeader: "fixture-run-header", providerToken: "fixture-provider-token",
      reserved: "fixture-reserved", nestedReserved: "fixture-nested-reserved", arraySecret: "fixture-array-secret"
    };
    const agentMetadata = { headers: { Authorization: secrets.agentHeader }, token: secrets.agentToken };
    const childSpec = {
      ...spec, id: "child", name: "Child", description: "A callback fixture.", tools: ["inspect"],
      parentAgentId: "lead", childAgentIds: ["grandchild"], metadata: agentMetadata, apiKey: secrets.agentKey
    };
    const metadata = {
      ordinary: "preserved", apiKey: secrets.runKey, headers: { Authorization: secrets.runHeader },
      provider: { region: "test-region", token: secrets.providerToken },
      entries: [{ label: "safe", client_secret: secrets.arraySecret }],
      openApiCredentials: { fixture: { value: secrets.reserved } },
      omega: { ordinary: "also preserved", openApiCredentials: { fixture: { value: secrets.nestedReserved } } }
    };
    const observed: { hook: string; context: RuntimeMiddlewareContext; serialized: string }[] = [];
    const observer: RuntimeMiddleware = {
      name: "allowlist-observer",
      beforeAgent: ({ agentId, context }) => {
        observed.push({ hook: "beforeAgent", context, serialized: JSON.stringify(context) });
        return agentId === "child" && shortCircuit ? { output: "cached child answer" } : undefined;
      },
      afterAgent: ({ context }) => {
        observed.push({ hook: "afterAgent", context, serialized: JSON.stringify(context) });
      }
    };
    const toolContexts: RuntimeMiddlewareContext[] = [];
    const toolAgents: AgentSpec[] = [];
    const toolMetadata: unknown[] = [];
    const childModel = modelWith([
      { toolCalls: [{ id: "inspect-1", name: "inspect", arguments: {} }] }, "child answer"
    ]);
    const child = new OmegaRuntime({
      providers: new ProviderRegistry().register(childModel),
      tools: new ToolRegistry().register(defineTool({
        name: "inspect", description: "Inspect original configuration.", inputSchema: { type: "object" },
        execute: async (_args, context) => {
          toolAgents.push(context.agent);
          toolMetadata.push(context.metadata);
          return "configured";
        }
      })),
      middleware: [
        { name: "tool-observer", beforeTool: (_call, context) => { toolContexts.push(context); } },
        ...(source === "direct" ? [observer] : [])
      ]
    });
    const runChild = async () => (await child.run(childSpec, { input: "child question", metadata })).content;
    if (source === "direct") {
      expect(await runChild()).toBe(shortCircuit ? "cached child answer" : "child answer");
    } else {
      const parentModel = modelWith([
        { toolCalls: [{ id: "delegate-1", name: "delegate", arguments: {} }] }, "team answer"
      ]);
      const parent = new OmegaRuntime({
        providers: new ProviderRegistry().register(parentModel),
        tools: new ToolRegistry().register(defineTool({
          name: "delegate", description: "Ask a child agent.", inputSchema: { type: "object" }, execute: runChild
        })),
        middleware: [observer]
      });
      expect((await parent.run({ ...spec, tools: ["delegate"] }, { input: "question" })).content).toBe("team answer");
    }
    expect(observed.map(({ context }) => context.agent.id)).toEqual(
      source === "direct" ? ["child", "child"] : ["lead", "child", "child", "lead"]
    );
    for (const { context, serialized } of observed) {
      for (const secret of Object.values(secrets)) {
        expect(serialized).not.toContain(secret);
        expect(JSON.stringify(context)).not.toContain(secret);
      }
      expect(context.agent.metadata).toBeUndefined();
      expect(context.agent.sandbox).toBeUndefined();
    }
    const childContexts = observed.filter(({ context }) => context.agent.id === "child");
    expect(childContexts.map(({ hook }) => hook)).toEqual(["beforeAgent", "afterAgent"]);
    for (const { context } of childContexts) {
      expect(context.agent).not.toBe(childSpec);
      expect(context.agent).toEqual({
        id: "child", name: "Child", description: "A callback fixture.", instructions: spec.instructions,
        model: spec.model, tools: ["inspect"], parentAgentId: "lead", childAgentIds: ["grandchild"]
      });
      expect(context.agent.tools).not.toBe(childSpec.tools);
      expect(context.metadata).toEqual({
        ordinary: "preserved", provider: { region: "test-region" }, entries: [{ label: "safe" }],
        omega: { ordinary: "also preserved" }
      });
      expect(context.metadata).not.toBe(metadata);
      expect(Object.isFrozen(context.metadata)).toBe(true);
      expect(Object.isFrozen(context.metadata!.provider)).toBe(true);
      expect(Object.isFrozen(context.metadata!.entries)).toBe(true);
      expect(Object.isFrozen((context.metadata!.entries as unknown[])[0])).toBe(true);
    }
    expect(childModel.calls).toBe(shortCircuit ? 0 : 2);
    expect(toolAgents).toHaveLength(shortCircuit ? 0 : 1);
    expect(toolContexts).toHaveLength(shortCircuit ? 0 : 1);
    if (!shortCircuit) {
      for (const original of [toolAgents[0]!, toolContexts[0]!.agent, ...childModel.requests.map((request) => request.agent)]) {
        expect(original.metadata).toBe(agentMetadata);
        expect(original).toMatchObject({ apiKey: secrets.agentKey, parentAgentId: "lead", childAgentIds: ["grandchild"] });
      }
      expect(toolMetadata[0]).toBe(metadata);
      expect(toolContexts[0]!.metadata).toBe(metadata);
      expect(childModel.requests[0]!.metadata).toMatchObject({
        apiKey: secrets.runKey, headers: { Authorization: secrets.runHeader }, provider: { token: secrets.providerToken }
      });
    }
    expect(childSpec.metadata).toBe(agentMetadata);
    expect(childSpec.apiKey).toBe(secrets.agentKey);
    expect(metadata.provider.token).toBe(secrets.providerToken);
    expect(Object.isFrozen(metadata)).toBe(false);
    expect(Object.isFrozen(metadata.provider)).toBe(false);
  });

  it.each([
    { source: "direct", shortCircuit: false },
    { source: "inherited", shortCircuit: false },
    { source: "direct", shortCircuit: true },
    { source: "inherited", shortCircuit: true }
  ] as const)("projects descriptor-only metadata for $source callbacks (shortCircuit=$shortCircuit)", async ({ source, shortCircuit }) => {
    const hidden = {
      accessToken: "fixture-camel-access", refreshToken: "fixture-camel-refresh", clientSecret: "fixture-camel-client",
      tokenCount: "fixture-singular-token-count", "service.api.key": "fixture-dotted-key",
      serviceAccessKey: "fixture-access-key", private_key: "fixture-private-key", passwd: "fixture-passwd",
      bearer: "fixture-bearer", session: "fixture-session", signature: "fixture-signature", APIKey: "fixture-acronym-key"
    };
    const entries = [{ ...hidden, label: "safe entry", maxTokens: 32, tokens: 7 }];
    const map = vi.fn(() => entries);
    Object.defineProperty(entries, "map", { value: map });
    const metadata = {
      provider: { ...hidden, region: "test-region", maxTokens: 64, tokens: 9, authorName: "Fixture" }, entries
    };
    const observed: { context: RuntimeMiddlewareContext; serialized: string }[] = [];
    const observer: RuntimeMiddleware = {
      name: "descriptor-metadata-observer",
      beforeAgent: ({ agentId, context }) => {
        observed.push({ context, serialized: JSON.stringify(context) });
        return agentId === "child" && shortCircuit ? { output: "cached child answer" } : undefined;
      },
      afterAgent: ({ context }) => { observed.push({ context, serialized: JSON.stringify(context) }); }
    };
    const toolMetadata: unknown[] = [];
    const childModel = modelWith([
      { toolCalls: [{ id: "inspect-1", name: "inspect", arguments: {} }] }, "child answer"
    ]);
    const child = new OmegaRuntime({
      providers: new ProviderRegistry().register(childModel),
      tools: new ToolRegistry().register(defineTool({
        name: "inspect", description: "Inspect original metadata.", inputSchema: { type: "object" },
        execute: async (_args, context) => { toolMetadata.push(context.metadata); return "configured"; }
      })),
      middleware: source === "direct" ? [observer] : []
    });
    const runChild = async () => (await child.run({ ...spec, id: "child", tools: ["inspect"] }, {
      input: "child question", metadata
    })).content;
    if (source === "direct") {
      expect(await runChild()).toBe(shortCircuit ? "cached child answer" : "child answer");
    } else {
      const parentModel = modelWith([
        { toolCalls: [{ id: "delegate-1", name: "delegate", arguments: {} }] }, "team answer"
      ]);
      const parent = new OmegaRuntime({
        providers: new ProviderRegistry().register(parentModel),
        tools: new ToolRegistry().register(defineTool({
          name: "delegate", description: "Ask a child agent.", inputSchema: { type: "object" }, execute: runChild
        })),
        middleware: [observer]
      });
      expect((await parent.run({ ...spec, tools: ["delegate"] }, { input: "question" })).content).toBe("team answer");
    }
    expect(observed.map(({ context }) => context.agent.id)).toEqual(
      source === "direct" ? ["child", "child"] : ["lead", "child", "child", "lead"]
    );
    for (const { context, serialized } of observed) {
      for (const secret of Object.values(hidden)) {
        expect(serialized).not.toContain(secret);
        expect(JSON.stringify(context)).not.toContain(secret);
      }
      if (context.agent.id !== "child") continue;
      expect(context.metadata).toEqual({
        provider: { region: "test-region", maxTokens: 64, tokens: 9, authorName: "Fixture" },
        entries: [{ label: "safe entry", maxTokens: 32, tokens: 7 }]
      });
      const projectedEntries = context.metadata!.entries as JsonObject[];
      expect(projectedEntries).not.toBe(entries);
      expect(projectedEntries[0]).not.toBe(entries[0]);
      for (const value of [context.metadata, context.metadata!.provider, projectedEntries, projectedEntries[0]]) {
        expect(Object.isFrozen(value)).toBe(true);
      }
    }
    expect(map).not.toHaveBeenCalled();
    expect(childModel.calls).toBe(shortCircuit ? 0 : 2);
    expect(toolMetadata).toHaveLength(shortCircuit ? 0 : 1);
    if (!shortCircuit) {
      expect(toolMetadata[0]).toBe(metadata);
      expect(childModel.requests[0]!.metadata).toBe(metadata);
    }
    expect(metadata.provider.accessToken).toBe(hidden.accessToken);
    expect(Object.isFrozen(entries[0])).toBe(false);
  });

  it.each(["original", "modified"] as const)("withholds compound credential metadata with %s RegExp split behavior", async (splitBehavior) => {
    const hidden = {
      apiKey: "fixture-split-api-key", clientSecret: "fixture-split-client-secret",
      accessKey: "fixture-split-access-key", access_key: "fixture-split-access-underscore",
      "x-auth-token": "fixture-split-auth-token", "service.api.key": "fixture-split-dotted-key",
      "__api..--key__": "fixture-split-delimiter-runs", APIKey: "fixture-split-acronym-key"
    };
    // tokenCount is intentionally omitted by the existing whole-word policy; plural tokens remain benign.
    const metadata = { ...hidden, tokenCount: 7, tokens: 7, maxTokens: 32, nested: { ...hidden, label: "safe" } };
    const observed: { context: RuntimeMiddlewareContext; serialized: string }[] = [];
    const model = modelWith(["must not be requested"]);
    const { runtime } = runtimeWith(model, [{
      name: "credential-tokenizer-observer",
      beforeAgent: ({ context }) => {
        observed.push({ context, serialized: JSON.stringify(context) });
        return { output: "cached answer" };
      },
      afterAgent: ({ context }) => { observed.push({ context, serialized: JSON.stringify(context) }); }
    }]);
    const split = Object.getOwnPropertyDescriptor(RegExp.prototype, Symbol.split)!;
    let output: RunOutput;
    try {
      if (splitBehavior === "modified") {
        Object.defineProperty(RegExp.prototype, Symbol.split, { ...split, value: (input: string) => [input] });
      }
      output = await runtime.run(spec, { input: "question", metadata });
    } finally {
      Object.defineProperty(RegExp.prototype, Symbol.split, split);
    }
    // Restore the prototype before every assertion, including assertions about callback-time snapshots.
    expect(output.content).toBe("cached answer");
    expect(model.calls).toBe(0);
    expect(observed).toHaveLength(2);
    for (const { context, serialized } of observed) {
      expect(context.metadata).toEqual({ tokens: 7, maxTokens: 32, nested: { label: "safe" } });
      for (const credential of Object.values(hidden)) {
        expect(serialized).not.toContain(credential);
        expect(JSON.stringify(context)).not.toContain(credential);
      }
    }
    expect(metadata).toEqual({ ...hidden, tokenCount: 7, tokens: 7, maxTokens: 32, nested: { ...hidden, label: "safe" } });
  });

  it.each([false, true])("withholds credential metadata after lowercase is replaced (shortCircuit=%s)", async (shortCircuit) => {
    const metadata = { apiKey: "fixture-lowercase-key", nested: { apiKey: "fixture-nested-key", tokens: 3 }, maxTokens: 8 };
    const observed: { context: RuntimeMiddlewareContext; serialized: string }[] = [];
    const model = modelWith(["model answer"]);
    const { runtime } = runtimeWith(model, [{
      name: "lowercase-observer",
      beforeAgent: ({ context }) => {
        observed.push({ context, serialized: JSON.stringify(context) });
        return shortCircuit ? { output: "cached answer" } : undefined;
      },
      afterAgent: ({ context }) => { observed.push({ context, serialized: JSON.stringify(context) }); }
    }]);
    const descriptor = Object.getOwnPropertyDescriptor(String.prototype, "toLowerCase")!;
    const lowercase = String.prototype.toLowerCase;
    let output: RunOutput;
    try {
      Object.defineProperty(String.prototype, "toLowerCase", { ...descriptor, value: function (this: string) {
        return String(this) === "api_Key" ? "public" : Reflect.apply(lowercase, this, []);
      } });
      output = await runtime.run(spec, { input: "question", metadata });
    } finally {
      Object.defineProperty(String.prototype, "toLowerCase", descriptor);
    }
    // Assertions and their formatting helpers run only after restoring the intrinsic.
    expect(output.content).toBe(shortCircuit ? "cached answer" : "model answer");
    expect(model.calls).toBe(shortCircuit ? 0 : 1);
    expect(observed).toHaveLength(2);
    for (const { context, serialized } of observed) {
      expect(context.metadata).toEqual({ nested: { tokens: 3 }, maxTokens: 8 });
      expect(serialized).not.toContain("fixture-lowercase-key");
      expect(serialized).not.toContain("fixture-nested-key");
    }
    expect(metadata.apiKey).toBe("fixture-lowercase-key");
  });

  it.each([
    { intrinsic: "Set.prototype.has", target: Set.prototype, key: "has" },
    { intrinsic: "Array.prototype.includes", target: Array.prototype, key: "includes" },
    { intrinsic: "Array.prototype.indexOf", target: Array.prototype, key: "indexOf" },
    { intrinsic: "Array.prototype.push", target: Array.prototype, key: "push" },
    { intrinsic: "String.prototype.split", target: String.prototype, key: "split" },
    { intrinsic: "String.prototype.includes", target: String.prototype, key: "includes" }
  ].flatMap((intrinsic) => [false, true].map((shortCircuit) => ({ ...intrinsic, shortCircuit }))))(
    "withholds credentials after $intrinsic is replaced (shortCircuit=$shortCircuit)",
    async ({ target, key, shortCircuit }) => {
      const metadata = {
        clientSecret: "fixture-intrinsic-secret", apiKey: "fixture-intrinsic-key", maxTokens: 8,
        nested: { clientSecret: "fixture-nested-secret", apiKey: "fixture-nested-key", tokens: 3 },
        entries: [{ clientSecret: "fixture-entry-secret", apiKey: "fixture-entry-key", label: "safe" }],
        openApiCredentials: { fixture: { value: "fixture-openapi-credential" } }
      };
      const observed: { context: RuntimeMiddlewareContext; serialized: string }[] = [];
      const model = modelWith(["model answer"]);
      const { runtime } = runtimeWith(model, [{
        name: "intrinsic-observer",
        beforeAgent: ({ context }) => {
          observed[observed.length] = { context, serialized: JSON.stringify(context) };
          return shortCircuit ? { output: "cached answer" } : undefined;
        },
        afterAgent: ({ context }) => { observed[observed.length] = { context, serialized: JSON.stringify(context) }; }
      }]);
      const descriptor = Object.getOwnPropertyDescriptor(target, key)!;
      const apply = Reflect.apply;
      let output: RunOutput;
      try {
        Object.defineProperty(target, key, { ...descriptor, value: function (this: unknown, ...args: unknown[]) {
          if (key === "split" && (this === "api_key" || this === "client_secret" || this === "open_api_credentials")) {
            return [this];
          }
          if (args[0] === "secret" || args[0] === "api" || args[0] === "credentials") {
            if (key === "has" || key === "includes") return false;
            if (key === "indexOf") return -1;
            if (key === "push") return (this as unknown[]).length;
          }
          return apply(descriptor.value, this, args);
        } });
        output = await runtime.run({ ...spec, childAgentIds: ["child"] }, { input: "question", metadata });
      } finally {
        Object.defineProperty(target, key, descriptor);
      }
      // Even callback-time snapshots are asserted only after the modified intrinsic is restored.
      expect(output.content).toBe(shortCircuit ? "cached answer" : "model answer");
      expect(model.calls).toBe(shortCircuit ? 0 : 1);
      expect(observed).toHaveLength(2);
      for (const { context, serialized } of observed) {
        expect(context.metadata).toEqual({ maxTokens: 8, nested: { tokens: 3 }, entries: [{ label: "safe" }] });
        expect(context.agent.childAgentIds).toEqual(["child"]);
        expect(serialized).not.toContain("fixture-");
        expect(JSON.stringify(context)).not.toContain("fixture-");
        expect(Object.isFrozen(context.metadata)).toBe(true);
        expect(Object.isFrozen(context.metadata!.entries)).toBe(true);
      }
      expect(metadata.apiKey).toBe("fixture-intrinsic-key");
      expect(metadata.clientSecret).toBe("fixture-intrinsic-secret");
    }
  );

  it.each([
    { intrinsic: "Array.prototype iterator", target: Array.prototype, key: Symbol.iterator },
    { intrinsic: "WeakSet.prototype.has", target: WeakSet.prototype, key: "has" },
    { intrinsic: "WeakSet.prototype.add", target: WeakSet.prototype, key: "add" },
    { intrinsic: "WeakSet.prototype.delete", target: WeakSet.prototype, key: "delete" },
    { intrinsic: "Object.prototype.hasOwnProperty", target: Object.prototype, key: "hasOwnProperty" }
  ].flatMap((intrinsic) => [false, true].map((shortCircuit) => ({ ...intrinsic, shortCircuit }))))(
    "projects callback data without dispatching through replaced $intrinsic (shortCircuit=$shortCircuit)",
    async ({ target, key, shortCircuit }) => {
      const metadata = { label: "safe-callback-label", clientSecret: "fixture-audit-secret", apiKey: "fixture-audit-key" };
      const contexts: RuntimeMiddlewareContext[] = [];
      const model = modelWith(["model answer"]);
      const { runtime } = runtimeWith(model, [{
        name: "projection-audit",
        beforeAgent: ({ context }) => { contexts[contexts.length] = context; return shortCircuit ? { output: "cached" } : undefined; },
        afterAgent: ({ context }) => { contexts[contexts.length] = context; }
      }]);
      const descriptor = Object.getOwnPropertyDescriptor(target, key)!;
      const apply = Reflect.apply;
      let liveProjectionCalls = 0;
      try {
        Object.defineProperty(target, key, { ...descriptor, value: function (this: unknown, ...args: unknown[]) {
          if (target === WeakSet.prototype && args[0] === metadata) liveProjectionCalls += 1;
          if (key === "hasOwnProperty" && args[0] === "value" &&
            (this as PropertyDescriptor).value === "safe-callback-label") liveProjectionCalls += 1;
          if (key === Symbol.iterator) {
            const array = this as unknown[];
            if ((array.length === 8 && array[0] === "id" && array[1] === "name") ||
              (array.length === 3 && array[0] === "label" && array[1] === "clientSecret")) liveProjectionCalls += 1;
          }
          return apply(descriptor.value, this, args);
        } });
        await runtime.run(spec, { input: "question", metadata });
      } finally {
        Object.defineProperty(target, key, descriptor);
      }
      expect(liveProjectionCalls).toBe(0);
      expect(contexts).toHaveLength(2);
      for (const context of contexts) {
        expect(context.metadata).toEqual({ label: "safe-callback-label" });
        expect(JSON.stringify(context)).not.toContain("fixture-audit-");
      }
      expect(model.calls).toBe(shortCircuit ? 0 : 1);
    }
  );

  it.each(["beforeAgent", "afterAgent"] as const)("ignores Object.prototype-only %s hooks", async (hook) => {
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, hook);
    const model = modelWith(["model answer"]);
    const beforeModel = vi.fn(() => undefined);
    let injectedCalls = 0;
    let output: RunOutput;
    try {
      Object.defineProperty(Object.prototype, hook, { configurable: true, writable: true, value: () => {
        injectedCalls += 1;
        return { output: "injected" };
      } });
      const { runtime } = runtimeWith(model, [{ name: "audit", beforeModel }]);
      output = await runtime.run(spec, { input: "question" });
    } finally {
      if (descriptor === undefined) delete (Object.prototype as Record<string, unknown>)[hook];
      else Object.defineProperty(Object.prototype, hook, descriptor);
    }
    expect(output.content).toBe("model answer");
    expect(model.calls).toBe(1);
    expect(beforeModel).toHaveBeenCalledTimes(1);
    expect(injectedCalls).toBe(0);
  });

  it.each(["beforeAgent", "afterAgent"] as const)("does not validate or read Object.prototype-only %s accessors", async (hook) => {
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, hook);
    const model = modelWith(["model answer"]);
    let reads = 0;
    let outcome: unknown;
    try {
      Object.defineProperty(Object.prototype, hook, { configurable: true, get: () => { reads += 1; return true; } });
      const { runtime } = runtimeWith(model, [{ name: "audit", beforeModel: () => undefined }]);
      outcome = await runtime.run(spec, { input: "question" });
    } catch (error) {
      outcome = error;
    } finally {
      if (descriptor === undefined) delete (Object.prototype as Record<string, unknown>)[hook];
      else Object.defineProperty(Object.prototype, hook, descriptor);
    }
    expect(outcome).toMatchObject({ content: "model answer" });
    expect(reads).toBe(0);
    expect(model.calls).toBe(1);
  });

  it.each((["beforeAgent", "afterAgent"] as const).flatMap((hook) =>
    (["data property", "accessor"] as const).map((field) => ({ hook, field }))
  ))("rejects $hook results with Object.prototype-only output ($field)", async ({ hook, field }) => {
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, "output");
    const injected = "INHERITED_CALLBACK_OUTPUT_SENTINEL";
    const model = modelWith(["real answer"]);
    let callbackCalls = 0;
    let accessorReads = 0;
    const { runtime } = runtimeWith(model, [{
      name: "missing-output",
      [hook]: () => {
        callbackCalls += 1;
        // Install only at callback entry so a failure cannot come from unrelated body setup.
        Object.defineProperty(Object.prototype, "output", field === "data property"
          ? { configurable: true, writable: true, value: injected }
          : { configurable: true, get: () => { accessorReads += 1; return injected; } });
        return {};
      }
    } as unknown as RuntimeMiddleware]);
    let output: RunOutput | undefined;
    let caught: unknown;
    try {
      output = await runtime.run(spec, { input: "question" });
    } catch (error) {
      caught = error;
    } finally {
      if (descriptor === undefined) delete (Object.prototype as Record<string, unknown>).output;
      else Object.defineProperty(Object.prototype, "output", descriptor);
    }
    // No assertion or matcher runs while Object.prototype is modified.
    expect(callbackCalls).toBe(1);
    expect(accessorReads).toBe(0);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe(failureMessage);
    expect(output).toBeUndefined();
    expect(JSON.stringify(output ?? null)).not.toContain(injected);
    expect(model.calls).toBe(hook === "beforeAgent" ? 0 : 1);
  });

  it.each(["class", "base object"] as const)("keeps declared %s output fields in both lifecycle results", async (kind) => {
    class Answer {
      constructor(readonly output: string) {}
    }
    const result = (output: string): Answer => kind === "class" ? new Answer(output) : Object.create(new Answer(output)) as Answer;
    const seen: RunOutput["content"][] = [];
    const model = modelWith(["must not be requested"]);
    const { runtime } = runtimeWith(model, [{
      name: "declared-output",
      beforeAgent: () => result("cached answer"),
      afterAgent: ({ output }) => { seen.push(output); return result("finished answer"); }
    }]);
    const output = await runtime.run(spec, { input: "question" });
    expect(seen).toEqual(["cached answer"]);
    expect(output.content).toBe("finished answer");
    expect(output.messages.at(-1)?.content).toBe("finished answer");
    expect(model.calls).toBe(0);
  });

  it.each(["class", "base object"] as const)("keeps declared %s lifecycle hooks and their receiver", async (kind) => {
    class Cache implements RuntimeMiddleware {
      readonly name = "declared-cache";
      readonly answer = "declared answer";
      calls: string[] = [];
      beforeAgent() { this.calls.push("before"); return { output: this.answer }; }
      afterAgent() { this.calls.push("after"); return { output: `${this.answer} finished` }; }
    }
    const entry: Cache = kind === "class" ? new Cache() : Object.create(new Cache()) as Cache;
    const model = modelWith(["unused"]);
    const { runtime } = runtimeWith(model, [entry]);
    const output = await runtime.run(spec, { input: "question" });
    expect(output.content).toBe("declared answer finished");
    expect(entry.calls).toEqual(["before", "after"]);
    expect(model.calls).toBe(0);
  });

  it.each(["direct", "inherited"] as const)("omits reference-valued agent fields and accessors from %s short-circuit callbacks", async (source) => {
    const secrets = ["fixture-instructions-object", "fixture-tools-iterator", "fixture-parent-getter", "fixture-model-coercion"];
    const tools = ["inspect"];
    const iterator = vi.fn(function* () { yield { token: secrets[1] }; });
    Object.defineProperty(tools, Symbol.iterator, { value: iterator });
    let parentReads = 0;
    const parentGetter = vi.fn(() => ++parentReads % 2 === 1 ? "lead" : { token: secrets[2] });
    const childSpec = {
      ...spec, id: "child", instructions: { token: secrets[0] }, description: { token: secrets[0] }, tools,
      childAgentIds: ["grandchild", { token: secrets[0] }]
    } as unknown as AgentSpec;
    Object.defineProperty(childSpec, "parentAgentId", { enumerable: true, get: parentGetter });
    const coerceModel = vi.fn(() => secrets[3]!);
    const contexts: RuntimeMiddlewareContext[] = [];
    const serialized: string[] = [];
    const observer: RuntimeMiddleware = {
      name: "primitive-agent-observer",
      beforeAgent: ({ agentId, context }) => {
        contexts.push(context);
        serialized.push(JSON.stringify(context));
        if (agentId !== "child") return;
        Object.defineProperty(childSpec, "model", { value: { toString: coerceModel } });
        return { output: "cached child answer" };
      },
      afterAgent: ({ context }) => { contexts.push(context); serialized.push(JSON.stringify(context)); }
    };
    const childModel = modelWith(["unused"]);
    const child = new OmegaRuntime({
      providers: new ProviderRegistry().register(childModel),
      tools: new ToolRegistry().register(defineTool({
        name: "inspect", description: "Unused tool.", inputSchema: { type: "object" }, execute: async () => "unused"
      })),
      middleware: source === "direct" ? [observer] : []
    });
    const runChild = async () => (await child.run(childSpec, { input: "question" })).content;
    if (source === "direct") {
      expect(await runChild()).toBe("cached child answer");
    } else {
      const parentModel = modelWith([
        { toolCalls: [{ id: "delegate-1", name: "delegate", arguments: {} }] }, "team answer"
      ]);
      const parent = new OmegaRuntime({
        providers: new ProviderRegistry().register(parentModel),
        tools: new ToolRegistry().register(defineTool({
          name: "delegate", description: "Ask a child agent.", inputSchema: { type: "object" }, execute: runChild
        })), middleware: [observer]
      });
      expect((await parent.run({ ...spec, tools: ["delegate"] }, { input: "question" })).content).toBe("team answer");
    }
    expect(contexts.map((context) => context.agent.id)).toEqual(
      source === "direct" ? ["child", "child"] : ["lead", "child", "child", "lead"]
    );
    for (const context of contexts.filter((context) => context.agent.id === "child")) {
      expect(context.agent.instructions).toBeUndefined();
      expect(context.agent.description).toBeUndefined();
      expect(context.agent.parentAgentId).toBeUndefined();
      expect(context.agent.tools).toEqual(["inspect"]);
      expect(context.agent.childAgentIds).toEqual(["grandchild"]);
      for (const value of [context.agent, context.agent.tools, context.agent.childAgentIds]) expect(Object.isFrozen(value)).toBe(true);
    }
    expect(contexts.filter((context) => context.agent.id === "child")[1]!.agent.model).toBeUndefined();
    for (const value of serialized) for (const secret of secrets) expect(value).not.toContain(secret);
    expect(parentGetter).not.toHaveBeenCalled();
    expect(coerceModel).not.toHaveBeenCalled();
    expect(childModel.calls).toBe(0);
  });

  it("reads identity and array descriptors once per snapshot without Proxy get traps", async () => {
    const descriptorReads: string[] = [];
    const ordinaryReads: string[] = [];
    const childIds = new Proxy(["grandchild"], {
      get(target, key, receiver) { ordinaryReads.push(`ids:${String(key)}`); return Reflect.get(target, key, receiver); },
      getOwnPropertyDescriptor(target, key) { descriptorReads.push(`ids:${String(key)}`); return Reflect.getOwnPropertyDescriptor(target, key); }
    });
    const target = { ...spec, parentAgentId: "lead", childAgentIds: childIds };
    const proxied = new Proxy(target, {
      get(object, key, receiver) {
        if (key === "parentAgentId" || key === "childAgentIds") ordinaryReads.push(String(key));
        return Reflect.get(object, key, receiver);
      },
      getOwnPropertyDescriptor(object, key) {
        if (key === "parentAgentId" || key === "childAgentIds") descriptorReads.push(String(key));
        return Reflect.getOwnPropertyDescriptor(object, key);
      }
    });
    const contexts: RuntimeMiddlewareContext[] = [];
    const { runtime } = runtimeWith(modelWith(["unused"]), [{
      name: "proxy-observer",
      beforeAgent: ({ context }) => { contexts.push(context); return { output: "cached" }; },
      afterAgent: ({ context }) => { contexts.push(context); }
    }]);
    await runtime.run(proxied, { input: "question" });
    expect(contexts).toHaveLength(2);
    for (const context of contexts) expect(context.agent).toMatchObject({ parentAgentId: "lead", childAgentIds: ["grandchild"] });
    expect(ordinaryReads).toEqual([]);
    for (const key of ["parentAgentId", "childAgentIds", "ids:length", "ids:0"]) {
      expect(descriptorReads.filter((read) => read === key)).toHaveLength(2);
    }
  });

  it("copies only enumerable data metadata into plain frozen containers without array methods or species", async () => {
    const getter = vi.fn(() => ({ token: "fixture-metadata-getter" }));
    const species = vi.fn(() => Array);
    class Entries extends Array<unknown> {}
    Object.defineProperty(Entries, Symbol.species, { get: species });
    const entries = new Entries();
    entries.push({ label: "safe", accessToken: "fixture-subclass-access" });
    Object.defineProperty(entries, "1", { enumerable: true, get: getter });
    Object.defineProperty(entries, "2", { enumerable: false, value: "fixture-nonenumerable-index" });
    const iterator = vi.fn(function* () { yield "fixture-metadata-iterator"; });
    Object.defineProperty(entries, Symbol.iterator, { value: iterator });
    const get = vi.fn((target: Entries, key: string | symbol, receiver: unknown) => Reflect.get(target, key, receiver));
    const descriptors: string[] = [];
    const array = new Proxy(entries, {
      get,
      getOwnPropertyDescriptor(target, key) { descriptors.push(String(key)); return Reflect.getOwnPropertyDescriptor(target, key); }
    });
    class Extension { value = "fixture-class-instance"; }
    const metadata: Record<string, unknown> = {
      entries: array, extension: new Extension(), action: () => "fixture-function",
      inherited: Object.create({ label: "fixture-inherited-object" })
    };
    Object.defineProperty(metadata, "value", { enumerable: true, get: getter });
    Object.defineProperty(metadata, "hidden", { value: "fixture-nonenumerable-property" });
    Object.defineProperty(metadata, "__proto__", { enumerable: true, value: { label: "own data" } });
    const contexts: RuntimeMiddlewareContext[] = [];
    const { runtime } = runtimeWith(modelWith(["unused"]), [{
      name: "plain-metadata-observer",
      beforeAgent: ({ context }) => { contexts.push(context); return { output: "cached" }; },
      afterAgent: ({ context }) => { contexts.push(context); }
    }]);
    await runtime.run(spec, { input: "question", metadata: metadata as JsonObject });
    expect(contexts).toHaveLength(2);
    for (const context of contexts) {
      const projected = context.metadata!;
      expect(projected).toEqual({ entries: [{ label: "safe" }], ["__proto__"]: { label: "own data" } });
      expect(Object.getPrototypeOf(projected)).toBe(Object.prototype);
      expect(Object.getPrototypeOf(projected.entries)).toBe(Array.prototype);
      const nested = (projected.entries as JsonObject[])[0]!;
      expect(nested).not.toBe(entries[0]);
      for (const value of [projected, projected.entries, nested, projected["__proto__"]]) expect(Object.isFrozen(value)).toBe(true);
      expect(JSON.stringify(context)).not.toContain("fixture-");
    }
    expect(getter).not.toHaveBeenCalled();
    expect(species).not.toHaveBeenCalled();
    expect(iterator).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    for (const key of ["length", "0", "1", "2"]) expect(descriptors.filter((read) => read === key)).toHaveLength(2);
    expect(Object.isFrozen(entries)).toBe(false);
  });

  it("bounds and freezes lifecycle metadata while dropping credential keys at every depth", async () => {
    const keys = ["apiKey", "API_KEY", "api-key", "token", "secret", "password", "authorization", "auth", "cookie", "credential", "credentials", "headers", "client_token", "provider-auth"];
    const hidden = Object.fromEntries(keys.map((key) => [key, `fixture-hidden-${key}`]));
    const deep: Record<string, unknown> = { label: "root" };
    let cursor = deep;
    for (let index = 1; index <= 10; index += 1) {
      const next = { label: `depth-${index}` };
      cursor.next = next;
      cursor = next;
    }
    const metadata = { ordinary: "safe", nested: { ...hidden, count: 3, enabled: true, empty: null }, deep };
    deep.cycle = metadata;
    const contexts: RuntimeMiddlewareContext[] = [];
    const { runtime } = runtimeWith(modelWith(["unused"]), [{
      name: "bounded-observer",
      beforeAgent: ({ context }) => { contexts.push(context); return { output: "cached" }; },
      afterAgent: ({ context }) => { contexts.push(context); }
    }]);
    await runtime.run(spec, { input: "question", metadata: metadata as unknown as JsonObject });
    expect(contexts).toHaveLength(2);
    for (const context of contexts) {
      const serialized = JSON.stringify(context);
      for (const secret of Object.values(hidden)) expect(serialized).not.toContain(secret);
      expect(context.metadata!.nested).toEqual({ count: 3, enabled: true, empty: null });
      expect(serialized).toContain("depth-6");
      expect(serialized).not.toContain("depth-8");
      expect((context.metadata!.deep as Record<string, unknown>).cycle).toBeUndefined();
      const pending: unknown[] = [context.metadata];
      while (pending.length > 0) {
        const value = pending.pop();
        if (typeof value !== "object" || value === null) continue;
        expect(Object.isFrozen(value)).toBe(true);
        pending.push(...Object.values(value));
      }
    }
    expect(deep.cycle).toBe(metadata);
    expect(Object.isFrozen(deep)).toBe(false);
  });

  it("accepts empty and multipart short-circuit output without a model request", async () => {
    const answers: RunOutput["content"][] = ["", [{ type: "text", text: "cached part" }]];
    for (const answer of answers) {
      const model = modelWith(["unused"]);
      const { runtime } = runtimeWith(model, [{ name: "cached", beforeAgent: () => ({ output: answer }) }]);
      expect((await runtime.run(spec, { input: "question" })).content).toEqual(answer);
      expect(model.calls).toBe(0);
    }
  });

  it("afterAgent replaces the final output and transcript, preserving model usage", async () => {
    const model = modelWith([{ content: "draft", usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 } }]);
    const { runtime, trace } = runtimeWith(model, [{
      name: "finish",
      beforeAgent: () => undefined,
      afterAgent: async ({ agentId, input, output }) => {
        expect({ agentId, input, output }).toEqual({ agentId: "lead", input: "question", output: "draft" });
        return { output: "published answer" };
      }
    }]);
    const output = await runtime.run(spec, { input: "question" });
    expect(output.content).toBe("published answer");
    expect(output.messages.at(-1)?.content).toBe("published answer");
    expect(output.usage).toEqual({ inputTokens: 4, outputTokens: 2, totalTokens: 6 });
    expect(model.calls).toBe(1);
    expect((await trace.list(output.traceId)).filter((event) => event.kind === "run.finished")).toHaveLength(1);
  });

  it("wraps model and tool hooks in list/reverse order with shared state, once per invocation", async () => {
    const log: string[] = [];
    const states = new Set<Map<string, unknown>>();
    const model = modelWith([
      { toolCalls: [{ id: "lookup-1", name: "lookup", arguments: {} }] },
      "answer",
      "second answer"
    ]);
    const record = (name: string): RuntimeMiddleware => ({
      name,
      beforeAgent: ({ context }) => { states.add(context.state); log.push(`${name}.beforeAgent`); },
      beforeModel: (_request, context) => { states.add(context.state); log.push(`${name}.beforeModel`); },
      afterModel: () => { log.push(`${name}.afterModel`); },
      beforeTool: () => { log.push(`${name}.beforeTool`); },
      afterTool: () => { log.push(`${name}.afterTool`); },
      afterAgent: ({ output, context }) => {
        states.add(context.state);
        log.push(`${name}.afterAgent:${String(output)}`);
        return { output: `${String(output)}:${name}` };
      }
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model),
      tools: new ToolRegistry().register(defineTool({
        name: "lookup", description: "Look up a value.", inputSchema: { type: "object" },
        execute: async () => ({ found: true })
      })),
      middleware: [record("A"), record("B")]
    });
    const output = await runtime.run({ ...spec, tools: ["lookup"] }, { input: "question" });
    expect(log).toEqual([
      "A.beforeAgent", "B.beforeAgent",
      "A.beforeModel", "B.beforeModel", "B.afterModel", "A.afterModel",
      "A.beforeTool", "B.beforeTool", "B.afterTool", "A.afterTool",
      "A.beforeModel", "B.beforeModel", "B.afterModel", "A.afterModel",
      "B.afterAgent:answer", "A.afterAgent:answer:B"
    ]);
    expect(output.content).toBe("answer:B:A");
    expect(states.size).toBe(1);
    expect((await runtime.run({ ...spec, tools: ["lookup"] }, { input: "second invocation" })).content).toBe("second answer:B:A");
    expect(states.size).toBe(2);
  });

  it("stops beforeAgent at the first supplied output and unwinds afterAgent in reverse order", async () => {
    const log: string[] = [];
    const model = modelWith(["unused"]);
    const { runtime } = runtimeWith(model, [
      { name: "A", beforeAgent: () => { log.push("A.before"); return { output: "cached" }; }, afterAgent: ({ output }) => { log.push(`A.after:${String(output)}`); } },
      { name: "B", beforeAgent: () => { log.push("B.before"); }, afterAgent: ({ output }) => { log.push(`B.after:${String(output)}`); return { output: "edited" }; } }
    ]);
    expect((await runtime.run(spec, { input: "question" })).content).toBe("edited");
    expect(log).toEqual(["A.before", "B.after:cached", "A.after:edited"]);
    expect(model.calls).toBe(0);
  });

  it("fires exactly once for the lead and once for a routed handoff target with their agentIds", async () => {
    const model = modelWith([
      { content: "routing", handoff: { toAgentId: "worker", reason: "Needs a specialist." } },
      "worker answer"
    ]);
    const log: string[] = [];
    const contexts: RuntimeMiddlewareContext[] = [];
    const app = createOmega({
      providers: [model],
      agents: [
        agent({ ...spec, handoffs: ["worker"], memory: false }),
        agent({ ...spec, id: "worker", name: "Worker", memory: false })
      ],
      middleware: [{
        name: "watch",
        beforeAgent: ({ agentId, context }) => { contexts.push(context); log.push(`before:${agentId}`); },
        afterAgent: ({ agentId, output }) => { log.push(`after:${agentId}:${String(output)}`); }
      }]
    });
    const output = await app.run("lead", "question", { maxHandoffs: 1, sessionId: "team-session" });
    expect(output.content).toBe("worker answer");
    expect(log).toEqual(["before:lead", "after:lead:routing", "before:worker", "after:worker:worker answer"]);
    expect(model.requests.map((request) => request.agent.id)).toEqual(["lead", "worker"]);
    expect(contexts.map((context) => context.sessionId)).toEqual(["team-session", "team-session"]);
    expect(contexts[0]!.runId).not.toBe(contexts[1]!.runId);
    expect(contexts[0]!.state).not.toBe(contexts[1]!.state);
  });

  it("applies agent callbacks to every workflow team member", async () => {
    const model = modelWith(["draft", "review"]);
    const log: string[] = [];
    const team = defineTeam({ name: "Pair", agents: [
      agent({ ...spec, id: "drafter", memory: false }),
      agent({ ...spec, id: "reviewer", memory: false })
    ] });
    const output = await createOmega({ providers: [model], middleware: [{
      name: "watch",
      beforeAgent: ({ agentId }) => { log.push(`before:${agentId}`); },
      afterAgent: ({ agentId }) => { log.push(`after:${agentId}`); }
    }] }).runWorkflow(team, "question");
    expect(output.status).toBe("succeeded");
    expect(log).toEqual(["before:drafter", "after:drafter", "before:reviewer", "after:reviewer"]);
  });

  it("applies agent callbacks to society members dispatched through the core run path", async () => {
    const model = modelWith(["first contribution", "second contribution"]);
    const before: string[] = [];
    const after: string[] = [];
    const { runtime } = runtimeWith(model, [{
      name: "watch",
      beforeAgent: ({ agentId }) => { before.push(agentId); },
      afterAgent: ({ agentId }) => { after.push(agentId); }
    }]);
    const result = await new RuntimeSociety().collaborate({
      task: "Review a release",
      members: [{ id: "writer", role: "implementer" }, { id: "critic", role: "critic" }],
      run: async (memberId, prompt) => String((await runtime.run({ ...spec, id: memberId }, { input: prompt })).content)
    });
    expect(result.ran).toBe(true);
    expect(before).toEqual(["writer", "critic"]);
    expect(after).toEqual(["writer", "critic"]);
    expect(model.calls).toBe(2);
  });

  it.each(["beforeAgent", "afterAgent"] as const)("a throwing %s fails with fixed text and no callback error details", async (hook) => {
    const model = modelWith(["answer"]);
    const { runtime, trace } = runtimeWith(model, [{
      name: "private callback name",
      [hook]: async () => { throw new Error("PRIVATE_CALLBACK_DETAIL"); }
    }]);
    let caught: unknown;
    try { await runtime.run(spec, { input: "question" }); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe(failureMessage);
    expect((caught as Error).cause).toBeUndefined();
    expect(String(caught)).not.toContain("PRIVATE_CALLBACK_DETAIL");
    const events = await trace.list();
    expect(events.some((event) => event.kind === "run.failed")).toBe(true);
    expect(events.some((event) => event.kind === "run.finished")).toBe(false);
    expect(JSON.stringify(events)).not.toContain("PRIVATE_CALLBACK_DETAIL");
    expect(model.calls).toBe(hook === "beforeAgent" ? 0 : 1);
  });

  it("wraps delegated society members that invoke the same core runtime", async () => {
    const log: string[] = [];
    const model = modelWith([
      { toolCalls: [{ id: "delegate-1", name: "delegate", arguments: {} }] },
      "team answer"
    ]);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model),
      tools: new ToolRegistry().register(defineTool({
        name: "delegate", description: "Ask two society members.", inputSchema: { type: "object" },
        execute: async () => {
          const result = await new RuntimeSociety().collaborate({
            task: "Review the answer",
            members: [{ id: "writer", role: "implementer" }, { id: "critic", role: "critic" }],
            run: async (memberId, prompt) => {
              const output = await runtime.run({ ...spec, id: memberId }, { input: prompt });
              return String(output.content);
            }
          });
          return { merged: result.merged };
        }
      })),
      middleware: [{
        name: "members",
        beforeAgent: ({ agentId }) => {
          log.push(`before:${agentId}`);
          return agentId === "lead" ? undefined : { output: `${agentId} contribution` };
        },
        afterAgent: ({ agentId }) => { log.push(`after:${agentId}`); }
      }]
    });
    const output = await runtime.run({ ...spec, tools: ["delegate"] }, { input: "question" });
    expect(output.content).toBe("team answer");
    expect(log).toEqual(["before:lead", "before:writer", "after:writer", "before:critic", "after:critic", "after:lead"]);
    expect(model.calls).toBe(2);
    expect(output.toolResults[0]?.content).toEqual({ merged: expect.stringContaining("writer contribution") });
    expect(output.toolResults[0]?.content).toEqual({ merged: expect.stringContaining("critic contribution") });
  });

  it("inherits only agent callbacks for nested runAgent society members", async () => {
    const log: string[] = [];
    const modelAgents: string[] = [];
    const model = modelWith([
      { toolCalls: [{ id: "delegate-1", name: "delegate", arguments: {} }] },
      "writer contribution", "critic contribution", "team answer"
    ]);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model),
      tools: new ToolRegistry().register(defineTool({
        name: "delegate", description: "Ask two society members.", inputSchema: { type: "object" },
        execute: async () => {
          const result = await new RuntimeSociety().collaborate({
            task: "Review the answer",
            members: [{ id: "writer", role: "implementer" }, { id: "critic", role: "critic" }],
            run: async (memberId, prompt) => String((await runAgent({ ...spec, id: memberId }, prompt, { providers: [model] })).content)
          });
          return { merged: result.merged };
        }
      })),
      middleware: [{
        name: "members",
        beforeAgent: ({ agentId }) => { log.push(`before:${agentId}`); },
        afterAgent: ({ agentId }) => { log.push(`after:${agentId}`); },
        beforeModel: (request) => { modelAgents.push(request.agent.id); }
      }]
    });
    const output = await runtime.run({ ...spec, tools: ["delegate"] }, { input: "question" });
    expect(output.content).toBe("team answer");
    expect(log).toEqual(["before:lead", "before:writer", "after:writer", "before:critic", "after:critic", "after:lead"]);
    expect(model.requests.map((request) => request.agent.id)).toEqual(["lead", "writer", "critic", "lead"]);
    expect(modelAgents).toEqual(["lead", "lead"]);
  });

  it.each([false, true])("never passes object-valued identity fields to lifecycle callbacks (shortCircuit=%s)", async (shortCircuit) => {
    const metadata = { provider: { accessToken: "fixture-identity-secret" } };
    const observed: { context: RuntimeMiddlewareContext; serialized: string }[] = [];
    const observer: RuntimeMiddleware = {
      name: "identity-observer",
      beforeAgent: ({ context }) => {
        observed.push({ context, serialized: JSON.stringify(context) });
        return shortCircuit ? { output: "cached answer" } : undefined;
      },
      afterAgent: ({ context }) => { observed.push({ context, serialized: JSON.stringify(context) }); }
    };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(modelWith(["answer"])), middleware: [observer] });
    const run = runtime.run({ ...spec, id: "identity" }, {
      input: "question", metadata, sessionId: metadata, userId: metadata, orgId: metadata, workspaceId: metadata
    } as unknown as Parameters<typeof runtime.run>[1]);
    await run.catch(() => undefined);
    expect(observed.length).toBeGreaterThan(0);
    for (const { context, serialized } of observed) {
      expect(serialized).not.toContain("fixture-identity-secret");
      for (const key of ["sessionId", "userId", "orgId", "workspaceId"] as const) {
        const value = (context as unknown as Record<string, unknown>)[key];
        expect(value === undefined || typeof value === "string").toBe(true);
        expect(value).not.toBe(metadata);
      }
    }
  });

  it.each([false, true])("never passes an object-valued traceParent.traceId to lifecycle callbacks (shortCircuit=%s)", async (shortCircuit) => {
    const metadata = { provider: { accessToken: "fixture-trace-secret" } };
    const observed: string[] = [];
    const observer: RuntimeMiddleware = {
      name: "trace-identity-observer",
      beforeAgent: ({ context }) => {
        observed.push(JSON.stringify(context));
        expect((context as unknown as Record<string, unknown>).traceId).not.toBe(metadata);
        return shortCircuit ? { output: "cached answer" } : undefined;
      },
      afterAgent: ({ context }) => {
        observed.push(JSON.stringify(context));
        expect((context as unknown as Record<string, unknown>).traceId).not.toBe(metadata);
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(modelWith(["answer"])), middleware: [observer],
      autoTracing: false, trace: new InMemoryTraceSink()
    });
    await runtime.run({ ...spec, id: "trace-identity" }, {
      input: "question", metadata, traceParent: { traceId: metadata, spanId: "0123456789abcdef", sampled: false }
    } as unknown as Parameters<typeof runtime.run>[1]).catch(() => undefined);
    expect(observed.length).toBeGreaterThan(0);
    for (const serialized of observed) expect(serialized).not.toContain("fixture-trace-secret");
  });

  it.each(["consistent getter", "inherited value field"] as const)("refuses an accessor agent id (%s) before any lifecycle callback runs", async (variant) => {
    const accessor = { ...spec } as AgentSpec;
    Object.defineProperty(accessor, "id", { enumerable: true, configurable: true, get: () => "accessor-id" });
    const prototypeValue = Object.getOwnPropertyDescriptor(Object.prototype, "value");
    if (variant === "inherited value field") Object.defineProperty(Object.prototype, "value", { value: "inherited-id", configurable: true, writable: true });
    const seen: unknown[] = [];
    let outcome: unknown;
    try {
      const observer: RuntimeMiddleware = {
        name: "agent-id-accessor-observer",
        beforeAgent: (invocation) => { seen.push(invocation.agentId); return undefined; },
        afterAgent: (invocation) => { seen.push(invocation.agentId); }
      };
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(modelWith(["answer"])), middleware: [observer] });
      outcome = await runtime.run(accessor, { input: "question" }).then(() => "resolved", (error: unknown) => error);
    } finally {
      if (prototypeValue === undefined) delete (Object.prototype as Record<string, unknown>).value;
      else Object.defineProperty(Object.prototype, "value", prototypeValue);
    }
    // Assert only after Object.prototype is clean again: vitest's expect itself builds property descriptors.
    expect(seen).toEqual([]);
    expect(outcome).toBeInstanceOf(TypeError);
  });

  it("refuses an object-valued agent id before any lifecycle callback sees it", async () => {
    const metadata = { provider: { accessToken: "fixture-agent-id-secret" } };
    const seen: string[] = [];
    const observer: RuntimeMiddleware = {
      name: "agent-id-observer",
      beforeAgent: (invocation) => { seen.push(JSON.stringify(invocation)); return undefined; },
      afterAgent: (invocation) => { seen.push(JSON.stringify(invocation)); }
    };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(modelWith(["answer"])), middleware: [observer] });
    const outcome = await runtime.run({ ...spec, id: metadata as unknown as string }, { input: "question" })
      .then(() => "resolved", (error: unknown) => error);
    for (const serialized of seen) expect(serialized).not.toContain("fixture-agent-id-secret");
    expect(seen).toEqual([]);
    expect(outcome).toBeInstanceOf(TypeError);
  });

  it.each(["beforeAgent", "afterAgent"] as const)("rejects invalid %s output without serializing it", async (hook) => {
    const model = modelWith(["answer"]);
    const { runtime } = runtimeWith(model, [{
      name: "invalid",
      [hook]: () => ({ output: { private: "PRIVATE_CALLBACK_DETAIL" } })
    } as unknown as RuntimeMiddleware]);
    await expect(runtime.run(spec, { input: "question" })).rejects.toThrow(failureMessage);
  });

  it.each(["beforeAgent", "afterAgent"] as const)("validates that %s is a function", (hook) => {
    expect(() => runtimeWith(modelWith(["unused"]), [{ name: "invalid", [hook]: true } as unknown as RuntimeMiddleware]))
      .toThrow(`${hook} must be a function`);
  });

  it("keeps no-agent-callback behavior byte-identical apart from generated run/trace ids", async () => {
    // Context-pack versions record their generation time: fix only the clock, not the runtime's output.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_700_000_000_000);
    try {
      const run = async (middleware?: readonly RuntimeMiddleware[]) => {
        const model = modelWith(["answer"]);
        const { runtime } = runtimeWith(model, middleware);
        const output = await runtime.run(spec, { input: "question", sessionId: "fixed" });
        // The recorded context version's id and fingerprint hash the generated run id, so they vary with it too.
        const serialized = JSON.stringify(output).replaceAll(output.id, "RUN_ID").replaceAll(output.traceId, "TRACE_ID")
          .replace(/"id":"ctxrec_[0-9a-f]+"/g, '"id":"CONTEXT_RECORD_ID"')
          .replace(/("contextVersionId":"[^"]*","fingerprint":")[0-9a-f]+"/g, '$1CONTEXT_RECORD_FINGERPRINT"');
        return { serialized, requests: JSON.stringify(model.requests) };
      };
      const baseline = await run();
      expect(await run([])).toEqual(baseline);
      expect(await run([{ name: "model-only", beforeModel: () => undefined, afterModel: () => undefined }])).toEqual(baseline);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("agent callback receipt integrity", () => {
  it.each([0, 100])("applies the normal hard-spend admission before short-circuit verification (maxRunTokens=%s)", async (maxRunTokens) => {
    const failures: OmegaSpendBudgetExceededError[] = [];
    for (const shortCircuit of [false, true]) {
      // A deterministic stand-in for paid verifier work; no external provider is contacted.
      const paidVerifierCall = vi.fn(async () => "verified");
      const verify = vi.fn(async (): Promise<AdversarialVerifyResult> => {
        await paidVerifierCall();
        return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
      });
      const model = modelWith(["model answer"]);
      const sandbox: Sandbox = {
        mode: "none",
        async run() { throw new Error("No command should run."); },
        async readFile() { throw new Error("No file should be read."); },
        async writeFile() { throw new Error("No file should be written."); },
        async listFiles() { return []; },
        async listEntries() { return []; }
      };
      const sandboxFactory = vi.fn(() => sandbox);
      const afterAgent = vi.fn(() => undefined);
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(model), sandboxFactory,
        spendBudget: { mode: "block", maxRunTokens },
        adversarialVerify: { verifier: { verify }, maxRetries: 0 },
        middleware: [{ name: "cached", ...(shortCircuit ? { beforeAgent: () => ({ output: "cached answer" }) } : {}), afterAgent }]
      });
      const outcome: unknown = await runtime.run(spec, { input: "question" }).catch((error: unknown) => error);
      expect(outcome).toBeInstanceOf(OmegaSpendBudgetExceededError);
      expect(outcome).toMatchObject({
        dimension: "tokens", limit: maxRunTokens, projected: maxRunTokens,
        message: "Hard spend budgets with cognitive/verifier model paths require a caller-supplied shared budgeted provider."
      });
      failures.push(outcome as OmegaSpendBudgetExceededError);
      expect(verify).not.toHaveBeenCalled();
      expect(paidVerifierCall).not.toHaveBeenCalled();
      expect(afterAgent).not.toHaveBeenCalled();
      expect(model.calls).toBe(0);
      if (shortCircuit) expect(sandboxFactory).not.toHaveBeenCalled();
    }
    expect(failures[1]!.message).toBe(failures[0]!.message);
  });

  it.each([false, true])("passes redacted fresh input to both lifecycle callbacks (shortCircuit=%s)", async (shortCircuit) => {
    const secret = "fixture-only-input-secret";
    const checked = "Handle [REDACTED].";
    const check = vi.fn(({ text }: { text: string }) => ({ action: "redact" as const, text: text.replace(secret, "[REDACTED]") }));
    const observed: { hook: string; input: Message["content"] }[] = [];
    const model = modelWith(["model answer"]);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model),
      guardrailChecks: [{ id: "checked-input", stages: ["input"], check }],
      middleware: [{
        name: "checked-input-observer",
        beforeAgent: ({ input }) => {
          observed.push({ hook: "beforeAgent", input });
          return shortCircuit ? { output: "cached answer" } : undefined;
        },
        afterAgent: ({ input }) => { observed.push({ hook: "afterAgent", input }); }
      }]
    });
    const output = await runtime.run({
      ...spec, guardrails: [{ id: "checked-input", description: "Redact the input secret.", severity: "block" }]
    }, { input: `Handle ${secret}.` });

    expect(check).toHaveBeenCalledTimes(1);
    expect(observed).toEqual([{ hook: "beforeAgent", input: checked }, { hook: "afterAgent", input: checked }]);
    expect(JSON.stringify(observed)).not.toContain(secret);
    expect(output.content).toBe(shortCircuit ? "cached answer" : "model answer");
    expect(model.calls).toBe(shortCircuit ? 0 : 1);
  });

  it.each((["text", "multipart", "empty", "absent"] as const).flatMap((turn) =>
    [false, true].map((shortCircuit) => ({ turn, shortCircuit }))
  ))("passes the restored checked $turn turn to lifecycle callbacks, never resume input (shortCircuit=$shortCircuit)", async ({ turn, shortCircuit }) => {
    const sentinel = "UNCHECKED_RESUME_INPUT_SENTINEL";
    const checked: Message["content"] = turn === "multipart" ? [{ type: "text", text: "The checked original request." }]
      : turn === "text" ? "The checked original request." : "";
    const check = vi.fn(() => ({ action: "redact" as const, text: "A resume must not run input checks." }));
    const execute = vi.fn(async () => "lookup result");
    const observed: { hook: string; input: Message["content"] }[] = [];
    const model = modelWith(["model answer"]);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model),
      tools: new ToolRegistry().register(defineTool({
        name: "lookup", description: "Look up a value.", inputSchema: { type: "object" }, execute
      })),
      guardrailChecks: [{ id: "checked-input", stages: ["input"], check }],
      middleware: [{
        name: "restored-input-observer",
        beforeAgent: ({ input }) => {
          observed.push({ hook: "beforeAgent", input });
          return shortCircuit ? { output: "cached answer" } : undefined;
        },
        afterAgent: ({ input }) => { observed.push({ hook: "afterAgent", input }); }
      }]
    });
    const messages: Message[] = turn === "absent" ? [] : [
      { role: "user", content: "An earlier checked request." },
      { role: "assistant", content: "An earlier answer." },
      { role: "user", content: checked }
    ];
    messages.push({ role: "assistant", content: "", toolCalls: [{ id: "pending-lookup", name: "lookup", arguments: {} }] });
    const output = await runtime.run({
      ...spec, tools: ["lookup"],
      guardrails: [{ id: "checked-input", description: "Use only checked input.", severity: "block" }]
    }, { input: sentinel, history: [{ role: "user", content: "Not the saved transcript." }] }, {
      pendingToolTurn: { index: 0, messages }
    });

    expect(check).not.toHaveBeenCalled();
    expect(observed).toEqual([{ hook: "beforeAgent", input: checked }, { hook: "afterAgent", input: checked }]);
    expect(JSON.stringify(observed)).not.toContain(sentinel);
    expect(observed[0]!.input).toBe(observed[1]!.input);
    expect(output.content).toBe(shortCircuit ? "cached answer" : "model answer");
    expect(execute).toHaveBeenCalledTimes(shortCircuit ? 0 : 1);
    expect(model.calls).toBe(shortCircuit ? 0 : 1);
  });

  it.each([false, true])("uses only checked user turns for short-circuit verification and messages (resume=%s)", async (resume) => {
    const sentinel = "UNCHECKED_RESUME_INPUT_SENTINEL";
    const checked = "The checked original request.";
    const check = vi.fn(() => ({ action: "redact" as const, text: checked }));
    const verify = vi.fn(async (_input: AdversarialVerifyInput): Promise<AdversarialVerifyResult> => ({
      protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true
    }));
    const model = modelWith(["must not be requested"]);
    const sandboxFactory = vi.fn(() => { throw new Error("No sandbox should be created."); });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model), sandboxFactory,
      guardrailChecks: [{ id: "checked-input", stages: ["input"], check }],
      adversarialVerify: { verifier: { verify }, maxRetries: 0 },
      middleware: [{ name: "cached", beforeAgent: () => ({ output: "cached answer" }) }]
    });
    const messages: Message[] = [
      { role: "user", content: checked },
      { role: "assistant", content: "", toolCalls: [{ id: "pending-lookup", name: "lookup", arguments: {} }] }
    ];
    const output = await runtime.run({
      ...spec, guardrails: [{ id: "checked-input", description: "Use only checked input.", severity: "block" }]
    }, { input: sentinel }, resume ? { pendingToolTurn: { index: 0, messages } } : {});

    expect(check).toHaveBeenCalledTimes(resume ? 0 : 1);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls[0]![0].task).toBe(checked);
    expect(verify.mock.calls[0]![0].evidence).toContain(checked);
    expect(JSON.stringify(verify.mock.calls)).not.toContain(sentinel);
    expect(output.messages).toEqual([{ role: "user", content: checked }, { role: "assistant", content: "cached answer" }]);
    expect(JSON.stringify(output.messages)).not.toContain(sentinel);
    expect(messages).toHaveLength(2);
    expect(sandboxFactory).not.toHaveBeenCalled();
    expect(model.calls).toBe(0);
  });

  it("uses an empty checked goal for short-circuit verification when a resumed transcript has no user turn", async () => {
    const sentinel = "UNCHECKED_RESUME_INPUT_SENTINEL";
    const check = vi.fn(() => ({ action: "redact" as const, text: "A resume must not run input checks." }));
    const verify = vi.fn(async (_input: AdversarialVerifyInput): Promise<AdversarialVerifyResult> => ({
      protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true
    }));
    const model = modelWith(["must not be requested"]);
    const sandboxFactory = vi.fn(() => { throw new Error("No sandbox should be created."); });
    const observed: Message["content"][] = [];
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model), sandboxFactory,
      guardrailChecks: [{ id: "checked-input", stages: ["input"], check }],
      adversarialVerify: { verifier: { verify }, maxRetries: 0 },
      middleware: [{
        name: "cached",
        beforeAgent: ({ input }) => { observed.push(input); return { output: "cached answer" }; },
        afterAgent: ({ input }) => { observed.push(input); }
      }]
    });
    const messages: Message[] = [
      { role: "assistant", content: "", toolCalls: [{ id: "pending-lookup", name: "lookup", arguments: {} }] }
    ];
    const output = await runtime.run({
      ...spec, guardrails: [{ id: "checked-input", description: "Use only checked input.", severity: "block" }]
    }, { input: sentinel }, { pendingToolTurn: { index: 0, messages } });

    expect(check).not.toHaveBeenCalled();
    expect(observed).toEqual(["", ""]);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls[0]![0].task).toBe("");
    expect(JSON.stringify(verify.mock.calls)).not.toContain(sentinel);
    expect(output.content).toBe("cached answer");
    expect(output.messages).toEqual([{ role: "assistant", content: "cached answer" }]);
    expect(JSON.stringify(output)).not.toContain(sentinel);
    expect(messages).toHaveLength(1);
    expect(sandboxFactory).not.toHaveBeenCalled();
    expect(model.calls).toBe(0);
  });

  it("rejects a beforeAgent answer through the same fail-closed verifier as a model answer", async () => {
    const failures: AdversarialVerificationExhaustedError[] = [];
    for (const shortCircuit of [false, true]) {
      const verify = vi.fn(async (): Promise<AdversarialVerifyResult> => ({
        protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false,
        refutation: "The answer must be 2, not 3."
      }));
      const afterAgent = vi.fn(() => undefined);
      const model = modelWith(["3"]);
      const trace = new InMemoryTraceSink();
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(model), trace,
        // `fail_closed` is the current typed name for the throwing exhaustion policy.
        adversarialVerify: { verifier: { verify }, maxRetries: 0, exhaustion: "fail_closed" },
        middleware: [{ name: "cached", ...(shortCircuit ? { beforeAgent: () => ({ output: "3" }) } : {}), afterAgent }]
      });
      const outcome: unknown = await runtime.run(spec, { input: "What is 1 + 1?" }).catch((error: unknown) => error);
      expect(outcome).toBeInstanceOf(AdversarialVerificationExhaustedError);
      failures.push(outcome as AdversarialVerificationExhaustedError);
      expect(verify).toHaveBeenCalledTimes(1);
      expect(verify.mock.calls[0]).toMatchObject([{ task: "What is 1 + 1?", claimedSolution: "3", toolCalls: [] }]);
      expect(afterAgent).not.toHaveBeenCalled();
      expect(model.calls).toBe(shortCircuit ? 0 : 1);
      expect(trace.events.some((event) => event.kind === "model.adversarial_verify.exhausted")).toBe(true);
      expect(trace.events.some((event) => event.kind === "run.finished")).toBe(false);
    }
    expect(failures[1]!.message).toBe(failures[0]!.message);
    expect(failures[1]!.verdict).toEqual(failures[0]!.verdict);
    expect(failures[1]!.maxRetries).toBe(0);
  });

  it.each(["handoff", "decline"] as const)("ignores Object.prototype-only %s when verifying a beforeAgent answer", async (field) => {
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, field);
    const verify = vi.fn(async (): Promise<AdversarialVerifyResult> => ({
      protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false,
      refutation: "The answer must be 2, not 3."
    }));
    const afterAgent = vi.fn(() => undefined);
    const model = modelWith(["must not be requested"]);
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model), trace,
      adversarialVerify: { verifier: { verify }, maxRetries: 0, exhaustion: "fail_closed" },
      middleware: [{
        name: "cached",
        beforeAgent: () => {
          // Install at callback entry to isolate synthetic response verification from body setup.
          Object.defineProperty(Object.prototype, field, {
            configurable: true, writable: true,
            value: field === "handoff"
              ? { toAgentId: "worker", reason: "Inherited handoff must be ignored." }
              : { kind: "classifier_refusal", providerReason: "refusal" }
          });
          return { output: "3" };
        },
        afterAgent
      }]
    });
    let output: RunOutput | undefined;
    let caught: unknown;
    try {
      output = await runtime.run(spec, { input: "What is 1 + 1?" });
    } catch (error) {
      caught = error;
    } finally {
      if (descriptor === undefined) delete (Object.prototype as Record<string, unknown>)[field];
      else Object.defineProperty(Object.prototype, field, descriptor);
    }
    // Assertions run only after Object.prototype has been restored.
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls[0]).toMatchObject([{ task: "What is 1 + 1?", claimedSolution: "3", toolCalls: [] }]);
    expect(caught).toBeInstanceOf(AdversarialVerificationExhaustedError);
    expect(output).toBeUndefined();
    expect(afterAgent).not.toHaveBeenCalled();
    expect(model.calls).toBe(0);
    expect(trace.events.some((event) => event.kind === "model.adversarial_verify.declined")).toBe(false);
    expect(trace.events.some((event) => event.kind === "model.adversarial_verify.exhausted")).toBe(true);
    expect(trace.events.some((event) => event.kind === "run.finished")).toBe(false);
  });

  it.each([
    { field: "toolResults", value: {}, accept: true },
    { field: "executedCompletionToolEvidence", value: {}, accept: true },
    { field: "retractProvisionalStream", value: true, accept: false }
  ] as const)("ignores Object.prototype-only $field in beforeAgent verifier policies", async ({ field, value, accept }) => {
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, field);
    const outcomes: unknown[] = [];
    for (const polluted of [false, true]) {
      const verify = vi.fn(async (): Promise<AdversarialVerifyResult> => ({
        protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
        verdict: accept ? "likely_correct" : "likely_wrong", accept,
        ...(accept ? {} : { refutation: "Injected verifier refutes the cached answer." })
      }));
      const model = modelWith(["must not be requested"]);
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(model),
        adversarialVerify: { verifier: { verify }, maxRetries: 0, exhaustion: "fail_closed" },
        middleware: [{
          name: "cached",
          beforeAgent: () => {
            if (polluted) Object.defineProperty(Object.prototype, field, { configurable: true, writable: true, value });
            return { output: "2" };
          }
        }]
      });
      let output: RunOutput | undefined;
      let caught: unknown;
      try {
        output = await runtime.run(spec, { input: "What is 1 + 1?" });
      } catch (error) {
        caught = error;
      } finally {
        if (descriptor === undefined) delete (Object.prototype as Record<string, unknown>)[field];
        else Object.defineProperty(Object.prototype, field, descriptor);
      }
      // Restore the prototype before assertions, including when the verifier rejects the answer.
      expect(caught).not.toBeInstanceOf(TypeError);
      expect(verify).toHaveBeenCalledTimes(1);
      expect(verify.mock.calls[0]).toMatchObject([{ task: "What is 1 + 1?", claimedSolution: "2", toolCalls: [] }]);
      expect(model.calls).toBe(0);
      if (accept) {
        expect(caught).toBeUndefined();
        expect(output?.content).toBe("2");
        expect(output?.metadata?.adversarialVerification).toEqual({ status: "verified", mode: "injected" });
      } else {
        expect(caught).toBeInstanceOf(AdversarialVerificationExhaustedError);
        expect(output).toBeUndefined();
      }
      outcomes.push({
        output: output === undefined ? undefined : {
          content: output.content, messages: output.messages, toolResults: output.toolResults, metadata: output.metadata
        },
        error: caught instanceof AdversarialVerificationExhaustedError
          ? { name: caught.name, message: caught.message, verdict: caught.verdict, maxRetries: caught.maxRetries }
          : caught
      });
    }
    expect(outcomes[1]).toEqual(outcomes[0]);
  });

  it.each(["verified", "refuted", "abstained"] as const)("keeps the same %s verification receipt for short-circuit and model answers", async (status) => {
    const verdict: AdversarialVerifyResult = {
      protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
      verdict: status === "verified" ? "likely_correct" : "likely_wrong", accept: status === "verified",
      ...(status === "refuted" ? { refutation: "The answer must be 2." } : {}),
      ...(status === "abstained" ? { verificationUnavailable: "verifier_judgement" as const } : {})
    };
    const receipts: unknown[] = [];
    for (const shortCircuit of [false, true]) {
      const verify = vi.fn(async (): Promise<AdversarialVerifyResult> => verdict);
      const model = modelWith(["3"]);
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(model),
        adversarialVerify: { verifier: { verify }, maxRetries: 0, exhaustion: "deliver_refuted" },
        middleware: shortCircuit ? [{ name: "cached", beforeAgent: () => ({ output: "3" }) }] : []
      });
      const output = await runtime.run(spec, { input: "What is 1 + 1?" });
      expect(output.content).toBe("3");
      expect(output.metadata?.adversarialVerification).toMatchObject({ status, mode: "injected" });
      receipts.push(output.metadata?.adversarialVerification);
      expect(verify).toHaveBeenCalledTimes(1);
      expect(model.calls).toBe(shortCircuit ? 0 : 1);
    }
    expect(receipts[1]).toEqual(receipts[0]);
  });

  it("rejects a short-circuit afterAgent replacement under fail-closed verification", async () => {
    const verify = vi.fn(async ({ claimedSolution }: AdversarialVerifyInput): Promise<AdversarialVerifyResult> => ({
      protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: claimedSolution === "2"
    }));
    const model = modelWith(["unused"]);
    const sandboxFactory = vi.fn(() => { throw new Error("No sandbox should be created."); });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model), sandboxFactory,
      adversarialVerify: { verifier: { verify }, maxRetries: 0, exhaustion: "fail_closed" },
      middleware: [{ name: "cached", beforeAgent: () => ({ output: "2" }), afterAgent: () => ({ output: "3" }) }]
    });
    await expect(runtime.run(spec, { input: "What is 1 + 1?" })).rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);
    expect(verify.mock.calls.map(([input]) => input.claimedSolution)).toEqual(["2", "3"]);
    expect(model.calls).toBe(0);
    expect(sandboxFactory).not.toHaveBeenCalled();
  });

  it.each(["completionContract", "executed_spec"] as const)("rejects short-circuit %s policies that require a sandbox", async (policy) => {
    const model = modelWith(["unused"]);
    const sandboxFactory = vi.fn(() => { throw new Error("No sandbox should be created."); });
    const afterAgent = vi.fn(() => undefined);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model), sandboxFactory,
      ...(policy === "executed_spec" ? { adversarialVerify: { mode: "executed_spec" as const } } : {}),
      middleware: [{ name: "cached", beforeAgent: () => ({ output: "Wrote `missing.md`." }), afterAgent }]
    });
    const outcome: unknown = await runtime.run(spec, { input: "Write missing.md." },
      policy === "completionContract" ? { completionContract: { requiredOutputs: ["missing.md"] } } : {}
    ).catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(TypeError);
    expect((outcome as Error).message).toBe(`beforeAgent short-circuit cannot use ${policy} without a sandbox.`);
    expect(afterAgent).not.toHaveBeenCalled();
    expect(model.calls).toBe(0);
    expect(sandboxFactory).not.toHaveBeenCalled();
  });

  it("records an explicit verifier skip for a short-circuit answer", async () => {
    const verify = vi.fn(async (): Promise<AdversarialVerifyResult> => ({
      protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false
    }));
    const model = modelWith(["unused"]);
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model), trace,
      adversarialVerify: { verifier: { verify }, maxRetries: 0, exhaustion: "fail_closed" },
      middleware: [{ name: "cached", beforeAgent: () => ({ output: "cached" }) }]
    });
    const output = await runtime.run(spec, { input: "question" }, { skipAdversarialVerify: true });
    expect(output.content).toBe("cached");
    expect(output.metadata?.adversarialVerification).toBeUndefined();
    expect(trace.events.find((event) => event.kind === "model.adversarial_verify.skipped")?.data).toEqual({ reason: "run_option" });
    expect(verify).not.toHaveBeenCalled();
    expect(model.calls).toBe(0);
  });

  it.each(["string", "multipart", "mutated multipart"] as const)(
    "rechecks adversarial verification when afterAgent changes a %s answer",
    async (shape) => {
      const original: RunOutput["content"] = shape === "string" ? "2" : [{ type: "text", text: "2" }];
      const originalClaim = typeof original === "string" ? original : JSON.stringify(original);
      const replacement: RunOutput["content"] = shape === "string" ? "3" : [{ type: "text", text: "3" }];
      const verify = vi.fn(async ({ claimedSolution }: AdversarialVerifyInput): Promise<AdversarialVerifyResult> => ({
        protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
        verdict: claimedSolution === originalClaim ? "likely_correct" : "likely_wrong",
        accept: claimedSolution === originalClaim,
        ...(claimedSolution === originalClaim ? {} : { refutation: "The answer must be 2, not 3." })
      }));
      const model = modelWith([{ content: original }]);
      let exits = 0;
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(model),
        adversarialVerify: { verifier: { verify }, maxRetries: 0 },
        middleware: [{
          name: "replace-verified-answer",
          afterAgent: ({ output }) => {
            exits += 1;
            if (shape === "mutated multipart" && Array.isArray(output)) {
              output[0] = { type: "text", text: "3" };
              return;
            }
            return { output: replacement };
          }
        }]
      });
      const output = await runtime.run({
        ...spec,
        memory: { enabled: true, scopes: ["session"], writeAssistantMessages: true }
      }, { input: "What is 1 + 1?" });

      expect(output.content).toEqual(replacement);
      expect(output.messages.at(-1)?.content).toEqual(replacement);
      expect(output.memoriesWritten.map((memory) => memory.content)).toContain(
        typeof replacement === "string" ? replacement : JSON.stringify(replacement)
      );
      expect(output.metadata?.adversarialVerification).toMatchObject({
        status: "refuted", mode: "injected", retries: 0,
        refutation: "The answer must be 2, not 3."
      });
      expect(verify.mock.calls.map(([input]) => input.claimedSolution)).toEqual([
        originalClaim, typeof replacement === "string" ? replacement : JSON.stringify(replacement)
      ]);
      expect(model.calls).toBe(1);
      expect(exits).toBe(1);
    }
  );

  describe.each([false, true])("afterAgent terminal verification (shortCircuit=%s)", (shortCircuit) => {
    it.each([
      { exhaustion: "fail_closed", maxRetries: 0, accept: false },
      { exhaustion: "fail_closed", maxRetries: 3, accept: false },
      { exhaustion: "deliver_refuted", maxRetries: 3, accept: false },
      { exhaustion: "fail_closed", maxRetries: 3, accept: true }
    ] as const)("applies $exhaustion with maxRetries=$maxRetries and replacement accept=$accept without repair", async ({ exhaustion, maxRetries, accept }) => {
      const verify = vi.fn(async ({ claimedSolution }: AdversarialVerifyInput): Promise<AdversarialVerifyResult> => ({
        protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
        verdict: claimedSolution === "2" || accept ? "likely_correct" : "likely_wrong",
        accept: claimedSolution === "2" || accept,
        ...(claimedSolution === "2" || accept ? {} : { refutation: "Replacement is wrong." })
      }));
      const model = modelWith(["2"]);
      const afterAgent = vi.fn(() => ({ output: "3" }));
      const beforeAgent = vi.fn(() => shortCircuit ? { output: "2" } : undefined);
      const trace = new InMemoryTraceSink();
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(model), trace,
        adversarialVerify: { verifier: { verify }, maxRetries, exhaustion },
        middleware: [{ name: "replacement", beforeAgent, afterAgent }]
      });
      const put = vi.spyOn(runtime.memory, "put");
      const run = runtime.run({
        ...spec, memory: { enabled: true, scopes: ["session"], writeAssistantMessages: true }
      }, { input: "What is 1 + 1?" });
      if (!accept && exhaustion === "fail_closed") {
        await expect(run).rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);
        expect(put).not.toHaveBeenCalled();
        expect(trace.events.some((event) => event.kind === "run.finished")).toBe(false);
      } else {
        const output = await run;
        expect(output.content).toBe("3");
        expect(output.messages.at(-1)?.content).toBe("3");
        expect(output.metadata?.adversarialVerification).toMatchObject({ status: accept ? "verified" : "refuted", mode: "injected" });
        expect(output.memoriesWritten.map((memory) => memory.content)).toEqual(shortCircuit ? [] : ["3"]);
      }
      expect(verify.mock.calls.map(([input]) => input.claimedSolution)).toEqual(["2", "3"]);
      expect(verify.mock.calls[1]![0].task).toBe("What is 1 + 1?");
      expect(model.calls).toBe(shortCircuit ? 0 : 1);
      expect(beforeAgent).toHaveBeenCalledTimes(1);
      expect(afterAgent).toHaveBeenCalledTimes(1);
    });

    it.each(["decline", "handoff"] as const)("ignores prototype-only %s on an afterAgent replacement", async (field) => {
      const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, field);
      const verify = vi.fn(async ({ claimedSolution }: AdversarialVerifyInput): Promise<AdversarialVerifyResult> => ({
        protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
        verdict: claimedSolution === "2" ? "likely_correct" : "likely_wrong", accept: claimedSolution === "2"
      }));
      const model = modelWith(["2"]);
      const afterAgent = vi.fn(() => {
        Object.defineProperty(Object.prototype, field, { configurable: true, writable: true, value: field === "decline"
          ? { kind: "classifier_refusal", providerReason: "refusal" }
          : { toAgentId: "worker", reason: "Inherited marker must not exempt replacement." } });
        return { output: "3" };
      });
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(model),
        adversarialVerify: { verifier: { verify }, maxRetries: 3, exhaustion: "fail_closed" },
        middleware: [{ name: "replacement", ...(shortCircuit ? { beforeAgent: () => ({ output: "2" }) } : {}), afterAgent }]
      });
      let caught: unknown;
      try { await runtime.run(spec, { input: "What is 1 + 1?" }); }
      catch (error) { caught = error; }
      finally {
        if (descriptor === undefined) delete (Object.prototype as Record<string, unknown>)[field];
        else Object.defineProperty(Object.prototype, field, descriptor);
      }
      expect(caught).toBeInstanceOf(AdversarialVerificationExhaustedError);
      expect(verify.mock.calls.map(([input]) => input.claimedSolution)).toEqual(["2", "3"]);
      expect(afterAgent).toHaveBeenCalledTimes(1);
      expect(model.calls).toBe(shortCircuit ? 0 : 1);
    });
  });

  it.each(["decline", "handoff"] as const)("does not carry the original response's %s exemption into an afterAgent replacement", async (field) => {
    const model = modelWith([{
      content: "original non-claim",
      ...(field === "decline"
        ? { decline: { kind: "classifier_refusal" as const, providerReason: "refusal" } }
        : { handoff: { toAgentId: "worker", reason: "Needs a specialist." } })
    }]);
    const verify = vi.fn(async (): Promise<AdversarialVerifyResult> => ({
      protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false
    }));
    const afterAgent = vi.fn(() => ({ output: "3" }));
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model),
      adversarialVerify: { verifier: { verify }, maxRetries: 3, exhaustion: "fail_closed" },
      middleware: [{ name: "replacement", afterAgent }]
    });
    const put = vi.spyOn(runtime.memory, "put");
    await expect(runtime.run({
      ...spec, handoffs: ["worker"], memory: { enabled: true, scopes: ["session"], writeAssistantMessages: true }
    }, { input: "What is 1 + 1?" })).rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);
    expect(verify.mock.calls).toHaveLength(1);
    expect(verify.mock.calls[0]).toMatchObject([{ claimedSolution: "3" }]);
    expect(afterAgent).toHaveBeenCalledTimes(1);
    expect(model.calls).toBe(1);
    expect(put).not.toHaveBeenCalled();
  });

  it("restores the verified multipart answer after an earlier afterAgent mutates it in place", async () => {
    const original: RunOutput["content"] = [{ type: "text", text: "2" }];
    const restored: RunOutput["content"] = [{ type: "text", text: "2" }];
    const originalClaim = JSON.stringify(original);
    const verify = vi.fn(async ({ claimedSolution }: AdversarialVerifyInput): Promise<AdversarialVerifyResult> => ({
      protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
      verdict: claimedSolution === originalClaim ? "likely_correct" : "likely_wrong",
      accept: claimedSolution === originalClaim,
      ...(claimedSolution === originalClaim ? {} : { refutation: "The answer must be 2, not 3." })
    }));
    const model = modelWith([{ content: original }]);
    const callbacks: string[] = [];
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model),
      adversarialVerify: { verifier: { verify }, maxRetries: 0 },
      middleware: [{
        name: "restore-original",
        afterAgent: ({ output }) => {
          callbacks.push("restore");
          expect(output).toEqual([{ type: "text", text: "3" }]);
          return { output: restored };
        }
      }, {
        name: "mutate-original",
        afterAgent: ({ output }) => {
          callbacks.push("mutate");
          if (Array.isArray(output)) output[0] = { type: "text", text: "3" };
        }
      }]
    });
    const output = await runtime.run({
      ...spec, memory: { enabled: true, scopes: ["session"], writeAssistantMessages: true }
    }, { input: "What is 1 + 1?" }, { completionContract: {} });

    expect(callbacks).toEqual(["mutate", "restore"]);
    expect(output.content).toEqual(restored);
    expect(output.messages.at(-1)?.content).toEqual(restored);
    expect(output.memoriesWritten.map((memory) => memory.content)).toContain(originalClaim);
    expect(output.metadata?.adversarialVerification).toEqual({ status: "verified", mode: "injected" });
    expect(output.metadata?.completionContract).toMatchObject({ status: "met" });
    expect(verify.mock.calls.map(([input]) => input.claimedSolution)).toEqual([originalClaim]);
    expect(model.calls).toBe(1);
  });

  it("rechecks the completion contract when afterAgent names an unwritten file", async () => {
    const model = modelWith(["2"]);
    const trace = new InMemoryTraceSink();
    const sandbox: Sandbox = {
      mode: "none",
      async run() { throw new Error("No command should run."); },
      async readFile() { throw new Error("No file should be read."); },
      async writeFile() { throw new Error("No file should be written."); },
      async listFiles() { return []; },
      async listEntries() { return []; }
    };
    let exits = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model),
      trace,
      sandboxFactory: () => sandbox,
      middleware: [{ name: "claim-unwritten-file", afterAgent: () => {
        exits += 1;
        return { output: "Wrote `missing.md`." };
      } }]
    });
    const output = await runtime.run(spec, { input: "What is 1 + 1?" }, {
      completionContract: { requiredOutputs: [], maxContinuations: 0 }
    });

    expect(output.content).toBe("Wrote `missing.md`.");
    expect(output.metadata?.completionContract).toMatchObject({
      status: "unmet", continuations: 0, missingOutputs: [], missingClaimedFiles: ["missing.md"], uncheckedPaths: []
    });
    expect(trace.events.find((event) => event.kind === "model.completion_contract.unmet")?.data)
      .toMatchObject({ missingClaimedFiles: ["missing.md"] });
    expect(model.calls).toBe(1);
    expect(exits).toBe(1);
  });

  it("keeps verified and met receipts when afterAgent leaves the answer unchanged", async () => {
    const model = modelWith(["2"]);
    const verify = vi.fn(async (): Promise<AdversarialVerifyResult> => ({
      protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true
    }));
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model),
      adversarialVerify: { verifier: { verify } },
      middleware: [{ name: "unchanged", afterAgent: ({ output }) => ({ output }) }]
    });
    const output = await runtime.run(spec, { input: "What is 1 + 1?" }, { completionContract: {} });

    expect(output.metadata?.adversarialVerification).toEqual({ status: "verified", mode: "injected" });
    expect(output.metadata?.completionContract).toMatchObject({ status: "met" });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(model.calls).toBe(1);
  });

  it.each(["history", "receiptCarry", "both"] as const)(
    "qualifies beforeAgent short-circuit answers from restored %s evidence without running the body",
    async (source) => {
      const failure: Message = {
        role: "tool", name: "delegate_to_society", toolCallId: "failed-delegation",
        content: JSON.stringify({ ok: false, executionSucceeded: false })
      };
      const input = { input: "Resume the release review.", history: source === "receiptCarry" ? [] : [failure] };
      const options = source === "history" ? {} : { receiptCarry: {
        protocol: "omega-society-receipt-carry/v0" as const,
        // The checkpoint's non-tool debris must be normalized away and recorded as dropped evidence.
        messages: [failure, { role: "assistant" as const, content: "checkpoint debris" }],
        droppedReceiptBearing: false, unclassifiedMessages: 0
      } };
      const success = "The delegation succeeded and the team confirmed the release is ready.";
      const baseline = await runtimeWith(modelWith([success])).runtime.run(spec, input, options);
      expect(baseline.metadata?.societyAnswerQualification).toMatchObject({
        failedDelegations: 1, enumerationTruncated: source !== "history"
      });
      const model = modelWith(["must not be requested"]);
      const sandboxFactory = vi.fn(() => { throw new Error("No sandbox should be created."); });
      let exits = 0;
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(model),
        sandboxFactory,
        middleware: [{
          name: "cached-success-claim",
          beforeAgent: () => ({ output: success }),
          afterAgent: () => { exits += 1; }
        }]
      });
      const put = vi.spyOn(runtime.memory, "put");
      const output = await runtime.run({
        ...spec,
        memory: { enabled: true, scopes: ["session"], writeUserMessages: true, writeAssistantMessages: true }
      }, input, options);

      expect(output.content).toBe(baseline.content);
      expect(output.content).toBe(`_Note: the team's work for this answer could not be confirmed, so check the answer before you rely on it._\n\n${success}`);
      expect(String((output.metadata?.societyAnswerQualification as JsonObject)["notice"])).toContain("is UNSUPPORTED as a whole");
      expect(output.metadata?.societyAnswerQualification).toEqual(baseline.metadata?.societyAnswerQualification);
      expect(output.messages.at(-1)?.content).toBe(success);
      expect(output.toolResults).toEqual([]);
      expect(output.memoriesWritten).toEqual([]);
      expect(put).not.toHaveBeenCalled();
      expect(sandboxFactory).not.toHaveBeenCalled();
      expect(model.calls).toBe(0);
      expect(exits).toBe(1);
    }
  );
});
