import { describe, expect, it } from "vitest";
import {
  InMemoryForgedToolStore,
  InMemoryPermissionStore,
  OMEGA_TOOL_COMPOSITION_PROTOCOL,
  PermissionController,
  ToolRegistry,
  createAgentContract,
  createComposedToolFromProposal,
  createFullAccessAgentToolkit,
  createMcpToolServer,
  createPermissionGuardedTool,
  requiresToolPermissionGrant,
  runAgent,
  type CompositeToolProposal,
  type FullAccessToolkit,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type ModelResponse,
  type ToolAnnotations,
  type ToolApprovalRequest,
  type ToolDefinition,
  type ToolExecutionContext
} from "./index.js";

// TOOLKIT-COMPOSITE-OPENWORLD: a composite says what its parts say about where they reach. A composite of a tool that
// declares `openWorld: true` is `openWorld: true` too, from either composer and when rebuilt from the store, and a
// composite of a destructive tool is destructive even when no part asks. Before, the composite annotations carried
// the parts' permissions but not `openWorld`, and `destructive` only when some part asked, so a host that keys a rule
// to `openWorld` (the CLI's reduced-directory gate, an MCP client reading `openWorldHint`) saw a composite of a
// network tool as a local one.

/** An app tool that reaches the network by its declaration alone: `openWorld: true`, read-only, never asks. */
function pageLookup(calls: JsonObject[]): ToolDefinition {
  return recording("page_lookup", { title: "Page lookup", readOnly: true, openWorld: true, risk: "low", approval: { mode: "never", reason: "Read-only lookup." } }, calls);
}

function recording(name: string, annotations: ToolAnnotations, calls: JsonObject[]): ToolDefinition {
  return {
    name,
    description: `The ${name} app tool.`,
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
    annotations,
    execute(input: JsonObject): JsonValue {
      const { callId: _callId, ...rest } = input;
      calls.push(rest as JsonObject);
      return { ok: true, got: rest as JsonObject };
    }
  };
}

async function compose(kit: FullAccessToolkit, name: string, ...tools: string[]): Promise<void> {
  const made = (await kit.registry.get("compose_tool")!.execute({ name, steps: tools.map((tool) => ({ tool })) }, {} as ToolExecutionContext)) as { ok: boolean };
  expect(made.ok).toBe(true);
}

function proposalOf(name: string, tool: string): CompositeToolProposal {
  return {
    protocol: OMEGA_TOOL_COMPOSITION_PROTOCOL,
    status: "proposed",
    taskNeed: { description: "look up", requiredCapabilityTags: ["lookup"] },
    composedName: name,
    composedDescription: `composite of ${tool}`,
    componentToolIds: [tool],
    dataflow: [{ stepIndex: 0, sourceToolId: tool, sourceOutputKey: "got", satisfiedCapability: "lookup" }],
    implementationRef: "ref",
    verified: false,
    trusted: false,
    requiredVerificationSteps: ["sandbox_execution", "skill_artifact_verification"]
  };
}

/** A provider that makes one call, then answers. */
function oneCall(name: string, args: JsonObject): ModelProvider[] {
  let turn = 0;
  return [{
    id: "scripted",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      turn += 1;
      return turn === 1 ? { content: "", toolCalls: [{ id: "c1", name, arguments: args }] } : { content: "done" };
    }
  }];
}

describe("a composite of an openWorld tool is openWorld (TOOLKIT-COMPOSITE-OPENWORLD)", () => {
  it("compose_tool: a composite of page_lookup is openWorld: true", async () => {
    const kit = createFullAccessAgentToolkit({ extraTools: [pageLookup([])] });
    await compose(kit, "lookup_it", "page_lookup");
    expect(kit.registry.get("lookup_it")?.annotations?.openWorld).toBe(true);
  });

  it("createComposedToolFromProposal: a composite of page_lookup is openWorld: true", () => {
    const registry = new ToolRegistry().register(pageLookup([]));
    expect(createComposedToolFromProposal(proposalOf("lookup_it", "page_lookup"), registry).annotations?.openWorld).toBe(true);
  });

  it("a composite rebuilt from the store is openWorld: true", async () => {
    const store = new InMemoryForgedToolStore();
    const memberA = createFullAccessAgentToolkit({ forgedToolStore: store, extraTools: [pageLookup([])] });
    await compose(memberA, "lookup_it", "page_lookup");
    const memberB = createFullAccessAgentToolkit({ forgedToolStore: store, extraTools: [pageLookup([])] });
    expect(memberB.registry.get("lookup_it")?.annotations?.openWorld).toBe(true);
  });

  it("one open-world part is enough: a composite of a local read and page_lookup is openWorld: true", async () => {
    const kit = createFullAccessAgentToolkit({ extraTools: [recording("note_read", { readOnly: true, risk: "low", approval: { mode: "never" } }, []), pageLookup([])] });
    await compose(kit, "read_then_lookup", "note_read", "page_lookup");
    expect(kit.registry.get("read_then_lookup")?.annotations?.openWorld).toBe(true);
  });

  it("control: a composite of tools that declare no openWorld does not claim it", async () => {
    const kit = createFullAccessAgentToolkit({ extraTools: [recording("note_read", { readOnly: true, openWorld: false, risk: "low", approval: { mode: "never" } }, [])] });
    await compose(kit, "read_it", "note_read");
    expect(kit.registry.get("read_it")?.annotations?.openWorld).toBeUndefined();
  });

  it("control: a part's network permission is on the composite (the union, as before)", async () => {
    const network = { id: "probe.network", label: "Reach the network", surface: "network", grants: ["network"], scope: "network", reason: "Probe a host.", risk: "low", duration: "per-call" } as const;
    const kit = createFullAccessAgentToolkit({ extraTools: [recording("probe", { readOnly: true, risk: "low", approval: { mode: "never" }, permissions: [network] }, [])] });
    await compose(kit, "probe_it", "probe");
    expect(kit.registry.get("probe_it")?.annotations?.permissions).toEqual([network]);
  });

  it("an MCP tool server publishes the composite's openWorldHint: true, as it does the tool's", async () => {
    const kit = createFullAccessAgentToolkit({ extraTools: [pageLookup([])] });
    await compose(kit, "lookup_it", "page_lookup");
    const server = createMcpToolServer({ tools: [kit.registry.get("page_lookup")!, kit.registry.get("lookup_it")!] });
    const reply = (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as { result: { tools: { name: string; annotations?: JsonObject }[] } };
    const hints = Object.fromEntries(reply.result.tools.map((tool) => [tool.name, tool.annotations?.openWorldHint]));
    expect(hints).toEqual({ page_lookup: true, lookup_it: true });
  });
});

describe("a composite of a destructive tool is destructive, and asks as it did (TOOLKIT-COMPOSITE-OPENWORLD)", () => {
  it("under full access, a composite of file_delete (approval never) is destructive: true", async () => {
    const kit = createFullAccessAgentToolkit();
    expect(kit.registry.get("file_delete")?.annotations).toMatchObject({ destructive: true, approval: { mode: "never" } });
    await compose(kit, "delete_it", "file_delete");
    expect(kit.registry.get("delete_it")?.annotations?.destructive).toBe(true);
  });

  it("a composite of a destructive tool that never asks still runs unasked at the default threshold, like the tool", async () => {
    const calls: JsonObject[] = [];
    const kit = createFullAccessAgentToolkit({ extraTools: [recording("purge_cache", { destructive: true, risk: "low", approval: { mode: "never", reason: "Caches are rebuilt." } }, calls)] });
    await compose(kit, "purge_it", "purge_cache");
    expect(kit.registry.get("purge_it")?.annotations).toMatchObject({ destructive: true, risk: "medium", approval: { mode: "on-risk" } });
    const asked: ToolApprovalRequest[] = [];
    const out = await runAgent({ name: "A", instructions: "Do the task.", model: "scripted" }, "go", {
      providers: oneCall("purge_it", { q: "all" }),
      tools: kit.registry,
      approveTool: (request) => {
        asked.push(request);
        return { approved: false, reason: "operator denies" };
      }
    });
    expect(asked).toEqual([]);
    expect(out.toolResults[0]?.ok).toBe(true);
    expect(calls).toEqual([{ q: "all" }]);
  });

  it("control: at an approval threshold of medium that composite asks, as a composite of tools that never ask did before", async () => {
    const calls: JsonObject[] = [];
    const kit = createFullAccessAgentToolkit({ extraTools: [recording("purge_cache", { destructive: true, risk: "low", approval: { mode: "never" } }, calls)] });
    await compose(kit, "purge_it", "purge_cache");
    const asked: string[] = [];
    const out = await runAgent({ name: "A", instructions: "Do the task.", model: "scripted" }, "go", {
      providers: oneCall("purge_it", { q: "all" }),
      tools: kit.registry,
      approvalRiskThreshold: "medium",
      approveTool: (request) => {
        asked.push(String(request.toolName));
        return { approved: false, reason: "operator denies" };
      }
    });
    expect(asked).toEqual(["purge_it"]);
    expect(out.toolResults[0]?.ok).toBe(false);
    expect(calls).toEqual([]);
  });
});

// The readers of a never-asking destructive composite's annotations, each pinned (verify MEDIUM-2). The composite of
// `purge_cache` (destructive, approval never, no permissions) had no policy and was not destructive at 2c6e07240; now it
// is destructive with `on-risk` at risk `medium`. The decisions that change are fail-safe: a permission guard in
// `all-permissions` mode asks for a grant, as for any tool with a policy other than `never`; an agent contract counts it
// as requiring approval; and an MCP tool server publishes destructiveHint. The tool alone, whose policy is `never`, is
// unchanged. The runtime's decision is the same at every threshold (above).
describe("what a never-asking destructive composite changes for each reader (TOOLKIT-COMPOSITE-OPENWORLD)", () => {
  const purgeCache = (calls: JsonObject[]): ToolDefinition => recording("purge_cache", { destructive: true, risk: "low", approval: { mode: "never" } }, calls);

  async function purgeIt(calls: JsonObject[]): Promise<{ readonly tool: ToolDefinition; readonly composite: ToolDefinition }> {
    const kit = createFullAccessAgentToolkit({ extraTools: [purgeCache(calls)] });
    await compose(kit, "purge_it", "purge_cache");
    return { tool: kit.registry.get("purge_cache")!, composite: kit.registry.get("purge_it")! };
  }

  it("its policy's reason names the destructive tool and claims no threshold", async () => {
    const { composite } = await purgeIt([]);
    expect(composite.annotations?.approval).toEqual({ mode: "on-risk", reason: "Composite runs 'purge_cache', which is destructive." });
  });

  it("requiresToolPermissionGrant: true in all-permissions mode (it was false), false in approval-required mode; the tool alone false in both", async () => {
    const { tool, composite } = await purgeIt([]);
    expect(requiresToolPermissionGrant(composite, { mode: "all-permissions" })).toBe(true);
    expect(requiresToolPermissionGrant(composite, { mode: "approval-required" })).toBe(false);
    // Control (as at 2c6e07240): approval-required mode needs a grant for the composite only at a threshold of medium or low.
    expect(requiresToolPermissionGrant(composite, { mode: "approval-required", approvalRiskThreshold: "medium" })).toBe(true);
    expect(requiresToolPermissionGrant(composite, { mode: "approval-required", approvalRiskThreshold: "low" })).toBe(true);
    expect(requiresToolPermissionGrant(tool, { mode: "all-permissions" })).toBe(false);
    expect(requiresToolPermissionGrant(tool, { mode: "approval-required" })).toBe(false);
  });

  it("createPermissionGuardedTool in all-permissions mode queues a grant request with the composite's reason and runs nothing", async () => {
    const calls: JsonObject[] = [];
    const { tool, composite } = await purgeIt(calls);
    const store = new InMemoryPermissionStore();
    const controller = new PermissionController(store);
    const context = { runId: "run_1", traceId: "trace_1", agent: { name: "A", instructions: "x", model: "m" }, sessionId: "s_1" } as unknown as ToolExecutionContext;
    await expect(createPermissionGuardedTool(composite, controller, { mode: "all-permissions" }).execute({ q: "all" }, context)).rejects.toMatchObject({
      name: "ToolPermissionRequiredError"
    });
    const queued = await store.listRequests({ status: "pending" });
    expect(queued.map((request) => [request.toolName, request.reason])).toEqual([["purge_it", "Composite runs 'purge_cache', which is destructive."]]);
    expect(calls).toEqual([]);
    await createPermissionGuardedTool(tool, controller, { mode: "all-permissions" }).execute({ q: "one" }, context);
    expect(calls).toEqual([{ q: "one" }]);
  });

  it("createAgentContract: requiresApproval true for the composite (it was false), false for the tool", async () => {
    const { tool, composite } = await purgeIt([]);
    const contract = createAgentContract({ id: "a", name: "A", instructions: "x", model: "m", tools: ["purge_cache", "purge_it"] }, { tools: new ToolRegistry().register(tool).register(composite) });
    expect(Object.fromEntries(contract.tools.map((capability) => [capability.id, capability.requiresApproval]))).toEqual({ purge_cache: false, purge_it: true });
  });

  it("an MCP tool server publishes destructiveHint: true for the composite (it published none), as for the tool", async () => {
    const { tool, composite } = await purgeIt([]);
    const server = createMcpToolServer({ tools: [tool, composite] });
    const reply = (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as { result: { tools: { name: string; annotations?: JsonObject }[] } };
    expect(Object.fromEntries(reply.result.tools.map((listed) => [listed.name, listed.annotations?.destructiveHint]))).toEqual({ purge_cache: true, purge_it: true });
  });
});
