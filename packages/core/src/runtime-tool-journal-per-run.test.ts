import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  setDefaultToolJournal,
  type AgentSpec,
  type AgentWorkflow,
  type ModelRequest,
  type ModelResponse,
  type RuntimePendingToolTurn,
  type ToolCall
} from "./index.js";
import type { OmegaRuntimeRunOptions } from "./runtime.js";
import { resetToolJournalDefaultsForTests } from "./testing.js";

// A journal bound to no one run (the process default) keys each run apart: a run's tool calls are never answered
// from another run's entries, and a resume of one run (its checkpoint) still replays. An explicit journal names one run.

const agent: AgentSpec = {
  id: "per-run-agent", name: "Per run", instructions: "Charge.", model: "scripted-per-run",
  tools: ["charge_card", "ship_order"], sandbox: { mode: "none" }
};
const charge = (): ToolCall => ({ id: "charge-call", name: "charge_card", arguments: { orderId: "42" } });
const ship = (): ToolCall => ({ id: "ship-call", name: "ship_order", arguments: { orderId: "42" } });
const plan = (...toolCalls: ToolCall[]): ModelResponse => ({ content: "", toolCalls });
const done = (): ModelResponse => ({ content: "Done." });

function fixture(options: { journal?: "default" | "explicit"; chargeFailsOnce?: boolean } = {}) {
  const explicit = new InMemoryOmegaDurableTaskJournalStore();
  let charges = 0;
  let shipments = 0;
  const tools = new ToolRegistry()
    .register({
      name: "charge_card", description: "Record a synthetic charge.",
      inputSchema: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"] },
      execute: () => {
        charges += 1;
        if (options.chargeFailsOnce === true && charges === 1) throw new Error("connection lost after the charge");
        return { receipt: `rcpt-${charges}` };
      }
    })
    .register({
      name: "ship_order", description: "Record a synthetic shipment after approval.",
      inputSchema: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"] },
      annotations: { approval: { mode: "always" } },
      execute: () => ({ shipment: ++shipments })
    });
  const run = (responses: ModelResponse[], input: object = { input: "go", sessionId: "s1" }, runOptions: OmegaRuntimeRunOptions = {}, suspend = false) => {
    // A fresh runtime stands in for another process: only the journal's store is shared.
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register({
        id: agent.model, supports: ["text"],
        async generate(_request: ModelRequest) {
          const response = responses.shift();
          if (response === undefined) throw new Error("Unexpected model dispatch.");
          return response;
        }
      }),
      tools, trace: new InMemoryTraceSink(), maxTurns: 8, streaming: "off",
      approveTool: () => { if (suspend) throw new Error("Approval suspended."); return { approved: true }; },
      ...(options.journal === "explicit" ? { journal: { store: explicit, runId: "one-run" } } : {})
    });
    return runtime.run(agent, input as never, runOptions);
  };
  const pause = async (responses: ModelResponse[], input?: object): Promise<RuntimePendingToolTurn> => {
    let saved: RuntimePendingToolTurn | undefined;
    await expect(run(responses, input, {
      onToolApprovalPending: ({ index, messages }) => { saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn; }
    }, true)).rejects.toThrow("Approval suspended.");
    return saved!;
  };
  return { run, pause, counts: () => ({ charges, shipments }) };
}

beforeEach(() => resetToolJournalDefaultsForTests());
afterEach(() => resetToolJournalDefaultsForTests());

describe("a default tool journal is scoped to one run", () => {
  it("two separate runs in one session with no history each run the call, and the second's result is its own", async () => {
    setDefaultToolJournal({ store: new InMemoryOmegaDurableTaskJournalStore(), runId: "host-default" });
    const f = fixture();
    const first = await f.run([plan(charge()), done()]);
    const second = await f.run([plan(charge()), done()]);
    expect(f.counts().charges).toBe(2);
    expect(first.toolResults[0]?.content).toEqual({ receipt: "rcpt-1" });
    expect(second.toolResults[0]?.content).toEqual({ receipt: "rcpt-2" });
    expect(second.toolResults[0]?.metadata?.replayed).not.toBe(true);
  });

  it("a resumed run replays a call that succeeded before the interruption", async () => {
    setDefaultToolJournal({ store: new InMemoryOmegaDurableTaskJournalStore(), runId: "host-default" });
    const f = fixture();
    const saved = await f.pause([plan(charge(), ship())]);
    expect(f.counts()).toEqual({ charges: 1, shipments: 0 });
    const resumed = await f.run([done()], undefined, { pendingToolTurn: saved });
    expect(f.counts()).toEqual({ charges: 1, shipments: 1 });
    expect(resumed.toolResults[0]?.metadata?.replayed).toBe(true);
    // A second separate run is a new run: it charges again.
    await f.run([plan(charge()), done()]);
    expect(f.counts().charges).toBe(2);
  });

  it("a resumed run gets the failure of a call that failed before the interruption, and does not charge again", async () => {
    setDefaultToolJournal({ store: new InMemoryOmegaDurableTaskJournalStore(), runId: "host-default" });
    const f = fixture({ chargeFailsOnce: true });
    const saved = await f.pause([plan(charge(), ship())]);
    const resumed = await f.run([done()], undefined, { pendingToolTurn: saved });
    expect(resumed.toolResults[0]).toMatchObject({ ok: false, error: "connection lost after the charge", metadata: { replayed: true } });
    expect(f.counts()).toEqual({ charges: 1, shipments: 1 });
  });

  it("a resumed run refuses a call that started and never saved an outcome, as an indeterminate effect", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    setDefaultToolJournal({ store, runId: "host-default" });
    const f = fixture();
    const saved = await f.pause([plan(charge(), ship())]);
    const [record] = await store.list();
    store.get = async () => ({ ...record!, status: "started" });
    await expect(f.run([done()], undefined, { pendingToolTurn: saved })).rejects.toThrow("its external effect is indeterminate, so Omega will not execute it again");
    expect(f.counts().charges).toBe(1);
  });

  it("the run's scope is its own id in the checkpoint: a pending checkpoint and committed history carry it, and a history without one starts a new scope", async () => {
    setDefaultToolJournal({ store: new InMemoryOmegaDurableTaskJournalStore(), runId: "host-default" });
    const f = fixture();
    const saved = await f.pause([plan(charge(), ship())]);
    const marker = saved.messages.at(-1)?.metadata?.omegaRuntimeToolJournalCheckpoint as { scope?: unknown };
    expect(typeof marker.scope).toBe("string");
    const turns: { messages: readonly unknown[] }[] = [];
    await f.run([plan(charge()), done()], undefined, { onTurnCommitted: (turn) => { turns.push(turn); } });
    const committed = (turns[0]!.messages.at(-1) as { metadata?: Record<string, { scope?: unknown }> }).metadata?.omegaRuntimeToolJournalCommitted;
    expect(typeof committed?.scope).toBe("string");
    expect(committed?.scope).not.toBe(marker.scope);
  });

  it("an input that claims one id in every place it can still gets a key per run", async () => {
    setDefaultToolJournal({ store: new InMemoryOmegaDurableTaskJournalStore(), runId: "host-default" });
    const f = fixture();
    const claimed = "run_claimed";
    const input = {
      input: "go", sessionId: "s1", runId: claimed, id: claimed, taskId: claimed, epochId: claimed, scope: claimed, journalRunId: claimed,
      metadata: { runId: claimed, scope: claimed, epochId: claimed, journalRunId: claimed, omega: { runId: claimed, scope: claimed } }
    };
    await f.run([plan(charge()), done()], input);
    await f.run([plan(charge()), done()], input);
    expect(f.counts().charges).toBe(2);
  });

  it("an explicit journal keeps its keying: it names one run, so a second run under it replays", async () => {
    const f = fixture({ journal: "explicit" });
    await f.run([plan(charge()), done()]);
    const second = await f.run([plan(charge()), done()]);
    expect(f.counts().charges).toBe(1);
    expect(second.toolResults[0]?.metadata?.replayed).toBe(true);
  });
});

describe("a workflow under a default tool journal", () => {
  const tool: AgentWorkflow["nodes"][number] = { id: "effect", kind: "tool", config: { tool: "charge_card", arguments: { orderId: "42" } } };
  const agentNode: AgentWorkflow["nodes"][number] = { id: "step", kind: "agent", config: { agentId: agent.id } };
  const flow = (node: AgentWorkflow["nodes"][number]): AgentWorkflow => ({
    id: `per-run-${node.kind}`, name: "Per run", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [{ id: "input", kind: "input" }, node, { id: "final", kind: "output", config: { inputFrom: `nodes.${node.id}.content` } }],
    edges: [{ id: "i", source: "input", target: node.id }, { id: "o", source: node.id, target: "final" }]
  });
  function build(counter: { charges: number }, journal?: { store: InMemoryOmegaDurableTaskJournalStore; runId: string }) {
    return () => new AgentWorkflowRunner({
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register({
          id: agent.model, supports: ["text"],
          async generate(request: ModelRequest) {
            return request.messages.some((message) => message.role === "tool") ? done() : plan(charge());
          }
        }),
        tools: new ToolRegistry().register({
          name: "charge_card", description: "Record a synthetic charge.",
          inputSchema: { type: "object", properties: { orderId: { type: "string" } } },
          execute: () => { counter.charges += 1; return { receipt: `rcpt-${counter.charges}` }; }
        }),
        trace: new InMemoryTraceSink(), streaming: "off", ...(journal === undefined ? {} : { journal })
      }),
      agents: [{ ...agent, tools: ["charge_card"] }]
    });
  }

  it("two separate runs with a tool node each run the tool", async () => {
    setDefaultToolJournal({ store: new InMemoryOmegaDurableTaskJournalStore(), runId: "host-default" });
    const counter = { charges: 0 };
    const make = build(counter);
    await make().run(flow(tool), { input: "go", sessionId: "s1" });
    await make().run(flow(tool), { input: "go", sessionId: "s1" });
    expect(counter.charges).toBe(2);
  });

  it("two separate runs with an agent step in one session each run the step's tool call", async () => {
    setDefaultToolJournal({ store: new InMemoryOmegaDurableTaskJournalStore(), runId: "host-default" });
    const counter = { charges: 0 };
    const make = build(counter);
    await make().run(flow(agentNode), { input: "go", sessionId: "s1" });
    await make().run(flow(agentNode), { input: "go", sessionId: "s1" });
    expect(counter.charges).toBe(2);
  });

  it("one run resumed after its agent step's tool call succeeded replays it", async () => {
    setDefaultToolJournal({ store: new InMemoryOmegaDurableTaskJournalStore(), runId: "host-default" });
    const counter = { charges: 0 };
    const make = build(counter);
    const first = await make().run(flow(agentNode), { input: "go", sessionId: "s1" });
    const before = first.checkpoints.find((checkpoint) => checkpoint.nextNodeIds.includes("step"))!;
    const resumed = await make().resume(flow(agentNode), { input: "go", sessionId: "s1" }, { checkpoint: before });
    expect(resumed.status).toBe("succeeded");
    expect(counter.charges).toBe(1);
  });

  it("an explicit runtime journal keeps its keying for agent steps", async () => {
    const counter = { charges: 0 };
    const make = build(counter, { store: new InMemoryOmegaDurableTaskJournalStore(), runId: "one-run" });
    await make().run(flow(agentNode), { input: "go", sessionId: "s1" });
    await make().run(flow(agentNode), { input: "go", sessionId: "s1" });
    expect(counter.charges).toBe(1);
  });
});
