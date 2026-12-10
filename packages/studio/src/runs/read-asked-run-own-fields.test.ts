import { expect, it } from "vitest";
import type { JsonObject } from "@omega/core";
import type { StudioServerState } from "../routes/route.js";
import type { StudioAskedRunRecord } from "./asked-run-store.js";
import { readAskedRun } from "./read-asked-run.js";

const timestamp = "2026-11-27T12:00:00.000Z";
const run: StudioAskedRunRecord = {
  id: "run_child", parentId: "parent", agentId: "child", traceId: "trace", startedAt: timestamp, askId: "ask-1",
  askedBy: { runId: "parent", agentId: "caller", callId: "call" }
};

async function readStatus(metadata: JsonObject) {
  const state = {
    devStore: {
      askedRuns: { read: async () => ({ run, events: [{ seq: 1, event: { kind: "workflow.failed", timestamp, metadata } }] }) },
      records: { threads: { linkOf: async () => undefined } }
    },
    calls: { contentLane: "local" }
  } as unknown as StudioServerState;
  return (await readAskedRun(state, run.id))?.view.status;
}

it("projects a terminal asked run from the event metadata's own status", async () => {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, "status");
  let statuses: unknown[];
  try {
    Object.defineProperty(Object.prototype, "status", { value: "cancelled", configurable: true, writable: true });
    statuses = [await readStatus({}), await readStatus({ status: "cancelled" })];
  } finally {
    if (previous === undefined) Reflect.deleteProperty(Object.prototype, "status");
    else Object.defineProperty(Object.prototype, "status", previous);
  }
  expect(statuses).toEqual(["failed", "cancelled"]);
});
