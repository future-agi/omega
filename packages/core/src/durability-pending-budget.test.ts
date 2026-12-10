import { describe, expect, it } from "vitest";
import {
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentSpec,
  type JsonObject,
  type ModelRequest,
  type ModelResponse,
  type RuntimePendingToolTurn,
  type ToolCall
} from "./index.js";
import type { OmegaRuntimeRunOptions } from "./runtime.js";

const BUDGET_CHECKPOINT = "omegaRuntimeToolBudgetCheckpoint";
const agent: AgentSpec = {
  id: "pending-budget-agent",
  name: "Pending budget",
  instructions: "Complete the checkout.",
  model: "scripted-pending-budget",
  tools: ["charge_card", "ship_order"],
  sandbox: { mode: "none" }
};
const input = { input: "Charge and ship order 42.", sessionId: "checkout-session-42" };
const charge = (): ToolCall => ({
  id: "charge-call", name: "charge_card", arguments: { orderId: "42", amount: 30 }
});
const ship = (): ToolCall => ({
  id: "ship-call", name: "ship_order", arguments: { orderId: "42" }
});
const plan = (...toolCalls: ToolCall[]): ModelResponse => ({ content: "", toolCalls });
const done = (): ModelResponse => ({ content: "Checkout complete." });

function fixture(slots: number | null = 2, journalEnabled = true) {
  const store = new InMemoryOmegaDurableTaskJournalStore();
  const claims: number[] = [];
  const requests: ModelRequest[] = [];
  let remaining = slots ?? 0;
  let charges = 0;
  let shipments = 0;
  let approvals = 0;
  const toolCallBudget = slots === null ? undefined : {
    claim(requested: number) {
      claims.push(requested);
      const admitted = Math.min(requested, remaining);
      remaining -= admitted;
      return { admitted, remaining };
    }
  };
  const tools = new ToolRegistry()
    .register({
      name: "charge_card",
      description: "Record a synthetic charge receipt.",
      inputSchema: {
        type: "object", properties: { orderId: { type: "string" }, amount: { type: "number" } },
        required: ["orderId", "amount"]
      },
      execute: () => ({ orderId: "42", charged: 30, receipt: `rcpt-${++charges}` })
    })
    .register({
      name: "ship_order",
      description: "Record a synthetic shipment after approval.",
      inputSchema: {
        type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"]
      },
      annotations: { approval: { mode: "always" } },
      execute: () => ({ orderId: "42", shipment: ++shipments })
    });
  const run = (responses: ModelResponse[], options: OmegaRuntimeRunOptions = {}, suspend = false) => {
    // A fresh runtime stands in for another process; only host-owned durable state is shared.
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register({
        id: agent.model,
        supports: ["text"],
        async generate(request: ModelRequest) {
          requests.push(request);
          const response = responses.shift();
          if (response === undefined) throw new Error("Unexpected model dispatch.");
          return response;
        }
      }),
      tools,
      trace: new InMemoryTraceSink(),
      maxTurns: 8,
      toolConcurrency: 1,
      streaming: "off",
      approveTool: () => {
        approvals += 1;
        if (suspend) throw new Error("Approval suspended.");
        return { approved: true };
      },
      ...(journalEnabled ? { journal: { store, runId: "checkout-order-42" } } : {})
    });
    return runtime.run(agent, input, {
      ...(toolCallBudget === undefined ? {} : { toolCallBudget }),
      ...options
    });
  };
  const pause = async (responses: ModelResponse[], options: OmegaRuntimeRunOptions = {}) => {
    let saved: RuntimePendingToolTurn | undefined;
    await expect(run(responses, {
      ...options,
      onToolApprovalPending: ({ index, messages }) => {
        // The documented host saves only index/messages, through a real JSON round trip.
        saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn;
      }
    }, true)).rejects.toThrow("Approval suspended.");
    expect(saved).toBeDefined();
    return saved!;
  };
  return {
    store, claims, requests, run, pause,
    remaining: () => remaining,
    counts: () => ({ charges, shipments, approvals })
  };
}

function legacyCheckpoint(): RuntimePendingToolTurn {
  return {
    index: 0,
    messages: [
      { role: "user", content: input.input },
      { role: "assistant", content: "", toolCalls: [charge(), ship()] }
    ]
  };
}

describe("shared tool budget across serialized approval suspension", () => {
  it("replays the charged receipt and ships using the original two-slot reservation", async () => {
    const f = fixture();
    const saved = await f.pause([plan(charge(), ship())]);
    expect(f.claims).toEqual([2]);
    expect(f.remaining()).toBe(0);
    expect(f.counts()).toEqual({ charges: 1, shipments: 0, approvals: 1 });
    expect(f.requests).toHaveLength(1);
    const [charged] = await f.store.list({ taskId: "checkout-order-42", status: "succeeded" });
    expect(charged).toBeDefined();

    const result = await f.run([done()], { pendingToolTurn: saved });
    expect(result.toolResults).toHaveLength(2);
    expect(result.toolResults[0]).toMatchObject({
      name: "charge_card", ok: true,
      content: { orderId: "42", charged: 30, receipt: "rcpt-1" },
      metadata: { replayed: true, journalStepId: charged!.stepId }
    });
    expect(result.toolResults[1]).toMatchObject({ name: "ship_order", ok: true });
    expect(f.counts()).toEqual({ charges: 1, shipments: 1, approvals: 2 });
    expect(f.claims).toEqual([2]);
    expect(f.remaining()).toBe(0);
    expect(f.requests).toHaveLength(2); // Initial plan, then terminal text; no replacement plan.
    expect(f.requests[1]?.toolChoice).toBe("none");
    expect(result.content).toBe("Checkout complete.");
    expect(await f.store.list({ taskId: "checkout-order-42", status: "succeeded" })).toHaveLength(2);
    // Reservation metadata belongs to the checkpoint, not the model-facing transcript.
    expect(saved.messages.at(-1)?.metadata?.[BUDGET_CHECKPOINT]).toBeDefined();
    expect(f.requests.every((request) => request.messages.every(
      (message) => message.metadata?.[BUDGET_CHECKPOINT] === undefined
    ))).toBe(true);
  });

  it("keeps the same reservation through a second serialized suspension", async () => {
    const f = fixture();
    const first = await f.pause([plan(charge(), ship())]);
    const second = await f.pause([], { pendingToolTurn: first });
    expect(f.requests).toHaveLength(1);
    expect(f.counts()).toEqual({ charges: 1, shipments: 0, approvals: 2 });
    const result = await f.run([done()], { pendingToolTurn: second });
    expect(result.toolResults.every((result) => result.ok)).toBe(true);
    expect(result.toolResults[0]?.metadata?.replayed).toBe(true);
    expect(f.counts()).toEqual({ charges: 1, shipments: 1, approvals: 3 });
    expect(f.claims).toEqual([2]);
    expect(f.remaining()).toBe(0);
  });

  it("retains the denied suffix by plan index, even when two positions share a call id and object", async () => {
    const f = fixture();
    const shared = ship();
    const saved = await f.pause([plan(charge(), shared, shared)]);
    const result = await f.run([done()], { pendingToolTurn: saved });
    expect(result.toolResults.map((result) => result.ok)).toEqual([true, true, false]);
    expect(result.toolResults[0]?.metadata?.replayed).toBe(true);
    expect(result.toolResults[2]?.metadata).toMatchObject({
      runtimeToolCallBudgetDenied: true, runtimeSharedToolCallBudgetDenied: true
    });
    expect(f.counts()).toEqual({ charges: 1, shipments: 1, approvals: 2 });
    expect(f.claims).toEqual([3]);
    expect(f.remaining()).toBe(0);
    expect(await f.store.list({ taskId: "checkout-order-42", status: "succeeded" })).toHaveLength(2);
  });

  it("charges a genuinely new provider plan after resume, even if its calls are identical", async () => {
    const f = fixture(3);
    const saved = await f.pause([plan(charge(), ship())]);
    expect(f.remaining()).toBe(1);
    const result = await f.run([plan(charge(), ship()), done()], { pendingToolTurn: saved });
    expect(result.toolResults.map((result) => result.ok)).toEqual([true, true, true, false]);
    expect(result.toolResults[0]?.metadata).toMatchObject({ replayed: true, journalOccurrence: 1 });
    expect(result.toolResults[2]?.metadata?.journalOccurrence).toBe(2);
    expect(result.toolResults[2]?.metadata?.replayed).not.toBe(true);
    expect(result.toolResults[3]?.metadata?.runtimeSharedToolCallBudgetDenied).toBe(true);
    expect(f.counts()).toEqual({ charges: 2, shipments: 1, approvals: 2 });
    expect(f.claims).toEqual([2, 2]);
    expect(f.remaining()).toBe(0);
    expect(f.requests).toHaveLength(3);
    expect(f.requests[1]?.toolChoice).not.toBe("none");
    expect(f.requests[2]?.toolChoice).toBe("none");
  });

  it("reuses an approval reservation without requiring a journal", async () => {
    const f = fixture(1, false);
    const saved = await f.pause([plan(ship())]);
    const result = await f.run([done()], { pendingToolTurn: saved });
    expect(result.toolResults).toHaveLength(1);
    expect(result.toolResults[0]).toMatchObject({ name: "ship_order", ok: true });
    expect(f.claims).toEqual([1]);
    expect(f.counts()).toEqual({ charges: 0, shipments: 1, approvals: 2 });
    expect(await f.store.list({ taskId: "checkout-order-42" })).toHaveLength(0);
  });

  it("still enforces a stricter local call limit on resume without another shared claim", async () => {
    const f = fixture();
    const saved = await f.pause([plan(charge(), ship())]);
    const result = await f.run([done()], { pendingToolTurn: saved, maxToolCalls: 1 });
    expect(result.toolResults[0]).toMatchObject({ ok: true, metadata: { replayed: true } });
    expect(result.toolResults[1]).toMatchObject({
      ok: false, metadata: { runtimeToolCallBudgetDenied: true, maxToolCalls: 1 }
    });
    expect(result.toolResults[1]?.metadata?.runtimeSharedToolCallBudgetDenied).toBeUndefined();
    expect(f.claims).toEqual([2]);
    expect(f.counts()).toEqual({ charges: 1, shipments: 0, approvals: 1 });
  });

  it("does not apply a reservation to a changed pending plan", async () => {
    const f = fixture();
    const saved = await f.pause([plan(charge(), ship())]);
    const changed: RuntimePendingToolTurn = {
      ...saved,
      messages: saved.messages.map((message, index) => index === saved.messages.length - 1
        ? { ...message, toolCalls: [charge(), { ...ship(), arguments: { orderId: "43" } }] }
        : message)
    };
    await expect(f.run([], { pendingToolTurn: changed }))
      .rejects.toThrow("Invalid runtime tool budget checkpoint.");
    expect(f.claims).toEqual([2]);
    expect(f.counts()).toEqual({ charges: 1, shipments: 0, approvals: 1 });
    expect(f.requests).toHaveLength(1);
  });

  it.each([
    { protocol: "unsupported" },
    { admitted: -1 },
    { admitted: 3 },
    { remaining: -1 }
  ] as JsonObject[])("rejects malformed saved admission without consuming more budget: %j", async (invalid) => {
    const f = fixture();
    const saved = await f.pause([plan(charge(), ship())]);
    const changed: RuntimePendingToolTurn = {
      ...saved,
      messages: saved.messages.map((message, index) => index === saved.messages.length - 1
        ? {
            ...message,
            metadata: {
              ...message.metadata,
              [BUDGET_CHECKPOINT]: {
                ...(message.metadata?.[BUDGET_CHECKPOINT] as JsonObject), ...invalid
              }
            }
          }
        : message)
    };
    await expect(f.run([], { pendingToolTurn: changed }))
      .rejects.toThrow("Invalid runtime tool budget checkpoint.");
    expect(f.claims).toEqual([2]);
    expect(f.counts()).toEqual({ charges: 1, shipments: 0, approvals: 1 });
  });

  it("control: admits an ordinary unsuspended plan only once", async () => {
    const f = fixture();
    const result = await f.run([plan(charge(), ship()), done()]);
    expect(result.toolResults.every((result) => result.ok)).toBe(true);
    expect(f.claims).toEqual([2]);
    expect(f.remaining()).toBe(0);
    expect(f.counts()).toEqual({ charges: 1, shipments: 1, approvals: 1 });
  });

  it("control: a legacy checkpoint without reservation metadata claims normally", async () => {
    const f = fixture();
    const result = await f.run([done()], { pendingToolTurn: legacyCheckpoint() });
    expect(result.toolResults.map((result) => result.ok)).toEqual([true, true]);
    expect(f.claims).toEqual([2]);
    expect(f.remaining()).toBe(0);
    expect(f.counts()).toEqual({ charges: 1, shipments: 1, approvals: 1 });
    expect(f.requests).toHaveLength(1);
  });

  it("control: approval checkpoints without a shared budget still replay the journal", async () => {
    const f = fixture(null);
    const saved = await f.pause([plan(charge(), ship())]);
    expect(saved.messages.at(-1)?.metadata?.[BUDGET_CHECKPOINT]).toBeUndefined();
    const result = await f.run([done()], { pendingToolTurn: saved });
    expect(result.toolResults.map((result) => result.ok)).toEqual([true, true]);
    expect(result.toolResults[0]?.metadata?.replayed).toBe(true);
    expect(f.claims).toEqual([]);
    expect(f.counts()).toEqual({ charges: 1, shipments: 1, approvals: 2 });
  });

  it("control: a throwing fresh host budget still denies every call before approval", async () => {
    const f = fixture();
    const result = await f.run([plan(charge(), ship()), done()], {
      toolCallBudget: { claim() { throw new Error("Ledger unavailable."); } }
    });
    expect(result.toolResults.map((result) => result.ok)).toEqual([false, false]);
    expect(result.toolResults.every((result) => result.metadata?.runtimeSharedToolCallBudgetDenied)).toBe(true);
    expect(f.claims).toEqual([]);
    expect(f.counts()).toEqual({ charges: 0, shipments: 0, approvals: 0 });
  });
});
