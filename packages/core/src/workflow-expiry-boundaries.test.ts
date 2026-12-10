import { workflowWaitExpiry } from "./workflow-expiry.js";
import { describe, expect, it } from "vitest";
import { OmegaRuntime, AgentWorkflowRunner, workflowRunExpiresAt, workflowRunRecord, type AgentWorkflow, type AgentWorkflowNode } from "./index.js";

const wait = (expiresAfterMs: number): AgentWorkflowNode => ({ id: "w", kind: "wait", config: { resumeKey: "k", expiresAfterMs } });

describe("workflowWaitExpiry boundary", () => {
  it("is expired exactly at the expiry instant, not one millisecond before", () => {
    const first = workflowWaitExpiry(wait(1_000), [], 5_000)!;
    const at = Date.parse(first.expiresAt);
    expect(at).toBe(6_000);
    const steps = [{ nodeId: "w", status: "waiting", waiting: { expiresAt: first.expiresAt } }] as never;
    expect(workflowWaitExpiry(wait(1_000), steps, at - 1)!.expired).toBe(false);
    expect(workflowWaitExpiry(wait(1_000), steps, at)!.expired).toBe(true);
    expect(workflowWaitExpiry(wait(1_000), steps, at + 1)!.expired).toBe(true);
  });
  it("has no expiry for a step without a positive finite expiresAfterMs", () => {
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) expect(workflowWaitExpiry(wait(bad), [], 1)).toBeUndefined();
  });
});

describe("workflowRunExpiresAt", () => {
  it("returns the EARLIEST of several pending expiries, so a sweep is scheduled for the first one", async () => {
    const flow: AgentWorkflow = {
      id: "two-waits",
      name: "two waits",
      entryNodeIds: ["in"],
      nodes: [
        { id: "in", kind: "input" },
        { id: "slow", kind: "wait", config: { resumeKey: "slow", expiresAfterMs: 600_000 } },
        { id: "fast", kind: "wait", config: { resumeKey: "fast", expiresAfterMs: 60_000 } }
      ],
      edges: [
        { id: "a", source: "in", target: "slow" },
        { id: "b", source: "in", target: "fast" }
      ]
    };
    const run = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({}) }).run(flow, { input: "x" });
    expect(run.status).toBe("waiting");
    const record = workflowRunRecord({ workflow: flow, input: { input: "x" }, run });
    const expiresAt = Date.parse(workflowRunExpiresAt(record)!);
    expect(expiresAt).toBeLessThan(Date.now() + 120_000);
    expect(expiresAt).toBeGreaterThan(Date.now() + 30_000);
  });
});
