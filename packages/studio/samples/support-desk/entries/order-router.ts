// Sample `order-router` (STUDIO-10X §6.2.1): a workflow with no model, so every run is the same for the same input.
//
//   input -> check (tool check_order: lane = fast when amount < fast_lane_limit, else slow) -> lane (decision "Which lane?")
//   lane --fast--> fast (tool reserve_same_day) ---------------------------> sync (tool sync_crm) -> final
//   lane --slow--> review (wait "Ask a person") --approved--------------> sync
//                                               --not approved--> held (tool hold_order) ---------> final
//
// Every edge spans one row of the map, so no branch label sits under a step. The person's answer is the wait step's
// output `value`, so the review's branches read `output.value.approve`. `sync` fails the first time it syncs each
// order, on purpose, so the sample shows a failed step you can replay; the next try for that order succeeds. The
// shipping slot, the hold and the CRM are pretend: nothing leaves this machine.

import { createOmega, decisionStep, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep, waitStep, workflowEdge } from "@omega/core";

export const DEFAULT_FAST_LANE_LIMIT = 100;
// It names the failure card's own action (STUDIO-10X §6.9), so what it says to do is on screen beside it.
export const SYNC_FAILURE = "The CRM did not answer. (This sample fails the first sync of each order on purpose; press Retry this step.)";
export const REVIEW_QUESTION = "This order is over the fast-lane limit. Send it down the slow lane?";
export const REVIEW_SCHEMA = {
  type: "object",
  title: "Slow-lane review",
  properties: {
    approve: { type: "boolean", title: "Send it down the slow lane" },
    // Only keywords Studio checks an answer against (it refuses the answer otherwise): no maxLength here.
    note: { type: "string", title: "Note", description: "Kept with the hold, when the order is not sent down the slow lane." }
  },
  required: ["approve"],
  additionalProperties: false
};

/** The lane for an amount: fast below the limit (default 100), slow at or above it. */
export function laneFor(amount: number, limit: number = DEFAULT_FAST_LANE_LIMIT): "fast" | "slow" {
  return amount < limit ? "fast" : "slow";
}

export const checkOrder = tool({
  name: "check_order",
  description: "Check an order and pick its lane: fast below the fast-lane limit, slow at or above it.",
  inputSchema: {
    type: "object",
    properties: {
      order_id: { type: "string" }, amount: { type: "number" }, country: { type: "string" }, limit: {}
    },
    required: ["order_id", "amount", "country"]
  },
  annotations: { readOnly: true, idempotent: true },
  execute: async (args) => {
    const amount = Number(args.amount);
    if (!Number.isFinite(amount) || amount < 0) throw new Error(`check_order needs an amount of 0 or more; got ${JSON.stringify(args.amount)}.`);
    const limit = typeof args.limit === "number" && args.limit > 0 ? args.limit : DEFAULT_FAST_LANE_LIMIT;
    return { order_id: String(args.order_id), country: String(args.country), amount, limit, lane: laneFor(amount, limit) };
  }
});

/** Orders whose first sync already failed in this worker (the next one succeeds). */
const failedOnce = new Set<string>();

export const syncCrm = tool({
  name: "sync_crm",
  description: "Sync the order to the CRM (pretend). Fails the first time for each order, on purpose.",
  inputSchema: { type: "object", properties: { order_id: { type: "string" }, lane: { type: "string" } }, required: ["order_id"] },
  annotations: { readOnly: false, idempotent: true },
  execute: async (args) => {
    const order = String(args.order_id);
    if (!failedOnce.has(order)) {
      failedOnce.add(order);
      throw new Error(SYNC_FAILURE);
    }
    return { synced: order, lane: typeof args.lane === "string" ? args.lane : null };
  }
});

export const reserveSameDay = tool({
  name: "reserve_same_day",
  description: "Reserve a same-day shipping slot for a fast-lane order (pretend: nothing leaves this machine).",
  inputSchema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
  annotations: { readOnly: false, idempotent: true },
  execute: async (args) => ({ order_id: String(args.order_id), ships: "today" })
});

export const holdOrder = tool({
  name: "hold_order",
  description: "Hold an order a person did not send down the slow lane, with their note (pretend: nothing leaves this machine).",
  inputSchema: { type: "object", properties: { order_id: { type: "string" }, note: {} }, required: ["order_id"] },
  annotations: { readOnly: false, idempotent: true },
  execute: async (args) => ({
    order_id: String(args.order_id), held: true, note: typeof args.note === "string" && args.note.trim() !== "" ? args.note.trim() : null
  })
});

export const workflow = defineWorkflow({
  id: "order-router",
  name: "Order router",
  description: "Sends each order to the fast or slow lane, then syncs it to a CRM.",
  steps: [
    inputStep("input"),
    toolStep("check", checkOrder, {
      label: "Check the order",
      arguments: { order_id: "{{input.order_id}}", amount: "{{input.amount}}", country: "{{input.country}}", limit: "{{input.fast_lane_limit}}" }
    }),
    decisionStep("lane", { label: "Which lane?" }),
    toolStep("fast", reserveSameDay, { label: "Fast lane", arguments: { order_id: "{{input.order_id}}" } }),
    waitStep("review", { label: "Ask a person", resumeKey: "slow-lane-review", reason: REVIEW_QUESTION, config: { answerSchema: REVIEW_SCHEMA } }),
    toolStep("held", holdOrder, { label: "Held", arguments: { order_id: "{{input.order_id}}", note: "{{nodes.review.value.note}}" } }),
    toolStep("sync", syncCrm, { label: "Sync to CRM", arguments: { order_id: "{{input.order_id}}", lane: "{{nodes.check.content.lane}}" } }),
    outputStep("final", { label: "Result" })
  ],
  edges: [
    workflowEdge("input", "check"),
    workflowEdge("check", "lane"),
    // The decision passes check's output on, so its branches read the lane check_order picked.
    workflowEdge("lane", "fast", { kind: "branch", label: "fast", condition: { path: "output.content.lane", equals: "fast" } }),
    workflowEdge("lane", "review", { kind: "branch", label: "slow", condition: { path: "output.content.lane", equals: "slow" } }),
    workflowEdge("fast", "sync"),
    // A wait step's output keeps the person's answer under `value`.
    workflowEdge("review", "sync", { kind: "branch", label: "approved", condition: { path: "output.value.approve", equals: true } }),
    workflowEdge("review", "held", { kind: "branch", label: "not approved", condition: { path: "output.value.approve", equals: false } }),
    workflowEdge("sync", "final"),
    workflowEdge("held", "final")
  ]
});

export const app = createOmega({ trace: new InMemoryTraceSink() });
