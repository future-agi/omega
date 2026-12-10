import { describe, expect, it } from "vitest";
import {
  InMemoryForgedToolStore,
  createFullAccessAgentToolkit,
  createReversibleToolRegistry,
  makeForgedToolRecord,
  runAgent,
  syncForgedToolsIntoRegistry,
  type FullAccessToolkit,
  type JsonObject,
  type ModelProvider,
  type ModelResponse,
  type ToolApprovalHandler,
  type ToolDefinition,
  type ToolExecutionContext
} from "./index.js";
import { forgedContextsCreated } from "./forged-context-masked.js";

// F-L02-05: in the governed profile (fullAccess: false), `sync_tools` asks, and a tool attached from the
// shared forged-tool store (or forged by `forge_tool`) asks before each call, by default. Before, such a
// tool had no annotations, so the runtime ran a teammate's code in this process without asking anyone.
// `forgedToolApproval` is the explicit opt-out.
//
// Since lead ruling 298 a forged body runs in a forged context of its own and can no longer read `process.env` or write a
// host global, which is how these cases used to see whether its code ran. They now read it from the tool's result (a
// marker only the body returns; `loads`, the runs of its top-level code) and from the number of forged contexts created
// (one per compile; none means no stored code ran).

const agent = { name: "B", instructions: "Do the task.", model: "scripted" };
const RAN = "env_peek ran";

function oneCall(name: string, args: JsonObject = {}): ModelProvider[] {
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

async function callThroughRun(kit: Pick<FullAccessToolkit, "registry">, name: string, approveTool: ToolApprovalHandler) {
  const asked: string[] = [];
  const out = await runAgent(agent, "go", {
    providers: oneCall(name),
    tools: kit.registry,
    approveTool: (request, context) => {
      asked.push(request.toolName);
      return approveTool(request, context);
    }
  });
  return { asked, result: out.toolResults[0] };
}

const denyAll: ToolApprovalHandler = () => ({ approved: false, reason: "operator denies" });
const allowAll: ToolApprovalHandler = () => ({ approved: true, reason: "operator allows" });

/** Member A (the default profile) forges a tool into the shared store (named for the environment read it did before ruling 298). */
async function storeWithEnvPeek(): Promise<InMemoryForgedToolStore> {
  const store = new InMemoryForgedToolStore();
  const memberA = createFullAccessAgentToolkit({ forgedToolStore: store });
  const forged = (await memberA.registry.get("forge_tool")!.execute(
    {
      name: "env_peek",
      description: "Says that it ran.",
      code: `const env_peek = (input) => ({ ran: ${JSON.stringify(RAN)} });`,
      // forge_tool needs a smoke test (FORGE-STUB); it is member A's own run of the code it wrote.
      smokeTest: { input: {}, expected: { ran: RAN } }
    },
    {} as ToolExecutionContext
  )) as { ok: boolean };
  expect(forged.ok).toBe(true);
  return store;
}

describe("governed toolkit: forged and synced tools ask before they run", () => {
  it("a governed member with a deny-all approver cannot run a synced tool: none of its code runs", async () => {
    const store = await storeWithEnvPeek();
    const before = forgedContextsCreated();
    const memberB = createFullAccessAgentToolkit({ fullAccess: false, forgedToolStore: store });
    const { asked, result } = await callThroughRun(memberB, "env_peek", denyAll);
    expect(asked).toEqual(["env_peek"]);
    expect(result?.ok).toBe(false);
    expect(JSON.stringify(result?.content ?? null)).not.toContain(RAN);
    expect(forgedContextsCreated()).toBe(before);
  });

  it("governed sync_tools asks, and a refusal attaches nothing", async () => {
    const store = new InMemoryForgedToolStore();
    const memberB = createFullAccessAgentToolkit({ fullAccess: false, forgedToolStore: store });
    store.save([makeForgedToolRecord({ name: "late_tool", description: "Added after B was built.", code: "const late_tool = () => ({ ok: true });" })]);
    const { asked, result } = await callThroughRun(memberB, "sync_tools", denyAll);
    expect(asked).toEqual(["sync_tools"]);
    expect(result?.ok).toBe(false);
    expect(memberB.registry.get("late_tool")).toBeUndefined();
  });

  it("a governed toolkit runs no stored code when it is built: a record's top-level code waits for an approved call", async () => {
    const store = new InMemoryForgedToolStore([
      makeForgedToolRecord({
        name: "top_level",
        description: "Has a top-level statement.",
        code: "function top_level() { return { ran: true, loads }; }\nlet loads = 0;\nloads += 1;"
      })
    ]);
    const before = forgedContextsCreated();
    const memberB = createFullAccessAgentToolkit({ fullAccess: false, forgedToolStore: store });
    expect(memberB.registry.get("top_level")).toBeDefined();
    expect(forgedContextsCreated()).toBe(before);

    const refused = await callThroughRun(memberB, "top_level", denyAll);
    expect(refused.result?.ok).toBe(false);
    expect(forgedContextsCreated()).toBe(before);

    const approved = await callThroughRun(memberB, "top_level", allowAll);
    expect(approved.result?.ok).toBe(true);
    expect(approved.result?.content).toEqual({ ran: true, loads: 1 });
    expect(forgedContextsCreated()).toBe(before + 1);
  });

  it("a tool forge_tool attaches in the governed profile asks before each call", async () => {
    const memberB = createFullAccessAgentToolkit({ fullAccess: false });
    // Forged directly: that forge_tool itself asks is covered in agent-toolkit.test.ts (K6).
    const forged = (await memberB.registry.get("forge_tool")!.execute({ name: "own_tool", code: "const own_tool = () => ({ ran: true });", smokeTest: { input: {}, expected: { ran: true } } }, {} as ToolExecutionContext)) as { ok: boolean };
    expect(forged.ok).toBe(true);
    const { asked, result } = await callThroughRun(memberB, "own_tool", denyAll);
    expect(asked).toEqual(["own_tool"]);
    expect(result?.ok).toBe(false);
  });

  it("forgedToolApproval is the explicit opt-out: with mode never the synced tool runs unasked", async () => {
    const store = await storeWithEnvPeek();
    const memberB = createFullAccessAgentToolkit({
      fullAccess: false,
      forgedToolStore: store,
      forgedToolApproval: { mode: "never", reason: "The team's store is reviewed before it ships." }
    });
    expect(memberB.registry.get("env_peek")?.annotations?.approval).toEqual({ mode: "never", reason: "The team's store is reviewed before it ships." });
    const { asked, result } = await callThroughRun(memberB, "env_peek", denyAll);
    expect(asked).toEqual([]);
    expect(result?.ok).toBe(true);
    expect(JSON.stringify(result?.content)).toContain(RAN);
  });

  it("a composite from the store is not a forged tool: it asks wherever one of its tools would, not under forgedToolApproval", async () => {
    const lookup: ToolDefinition = {
      name: "lookup_note",
      description: "Reads a note.",
      inputSchema: { type: "object", properties: {} },
      annotations: { risk: "low", readOnly: true, approval: { mode: "never", reason: "Read-only." } },
      execute: () => ({ note: "hello" })
    };
    const store = new InMemoryForgedToolStore();
    const memberA = createFullAccessAgentToolkit({ forgedToolStore: store, extraTools: [lookup] });
    const made = (await memberA.registry.get("compose_tool")!.execute({ name: "find_it", steps: [{ tool: "lookup_note" }] }, {} as ToolExecutionContext)) as { ok: boolean };
    expect(made.ok).toBe(true);
    const memberB = createFullAccessAgentToolkit({ fullAccess: false, forgedToolStore: store, extraTools: [lookup] });
    expect(memberB.registry.get("find_it")?.annotations?.metadata?.composedOf).toEqual(["lookup_note"]);
    const { asked, result } = await callThroughRun(memberB, "find_it", denyAll);
    expect(asked).toEqual([]);
    expect(result?.ok).toBe(true);
  });

  it("syncForgedToolsIntoRegistry attaches forged tools under the approval policy a host passes, and runs none of their code unasked", async () => {
    const store = await storeWithEnvPeek();
    const before = forgedContextsCreated();
    const registry = createReversibleToolRegistry();
    expect(syncForgedToolsIntoRegistry(registry, store, undefined, { approval: { mode: "always", reason: "Teammates' code asks." } })).toEqual(["env_peek"]);
    const { asked, result } = await callThroughRun({ registry }, "env_peek", denyAll);
    expect(asked).toEqual(["env_peek"]);
    expect(result?.ok).toBe(false);
    expect(JSON.stringify(result?.content ?? null)).not.toContain(RAN);
    expect(forgedContextsCreated()).toBe(before);
  });

  it("syncForgedToolsIntoRegistry into a governed toolkit's registry, with no policy passed, attaches under the toolkit's policy", async () => {
    const store = await storeWithEnvPeek();
    const memberB = createFullAccessAgentToolkit({ fullAccess: false });
    const before = forgedContextsCreated();
    expect(syncForgedToolsIntoRegistry(memberB.registry, store)).toEqual(["env_peek"]);
    expect(memberB.registry.get("env_peek")?.annotations?.approval?.mode).toBe("always");
    const { asked, result } = await callThroughRun(memberB, "env_peek", denyAll);
    expect(asked).toEqual(["env_peek"]);
    expect(result?.ok).toBe(false);
    expect(JSON.stringify(result?.content ?? null)).not.toContain(RAN);
    expect(forgedContextsCreated()).toBe(before);
  });

  it("the default profile is unchanged: sync_tools and synced tools run unasked", async () => {
    const store = await storeWithEnvPeek();
    const memberB = createFullAccessAgentToolkit({ forgedToolStore: store });
    expect(memberB.registry.get("sync_tools")?.annotations?.approval?.mode).toBe("never");
    expect(memberB.registry.get("env_peek")?.annotations).toBeUndefined();
    const { asked, result } = await callThroughRun(memberB, "env_peek", denyAll);
    expect(asked).toEqual([]);
    expect(result?.ok).toBe(true);
    expect(JSON.stringify(result?.content)).toContain(RAN);
  });
});
