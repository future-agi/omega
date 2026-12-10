import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type AgentMailboxDelivery,
  type AgentReference,
  type JsonObject
} from "@omega/core";
import {
  codeWorkerMailboxRunArtifactRefs,
  codeWorkerMailboxRunChildFailurePacket,
  codeWorkerMailboxRunEvidenceRefs,
  codeWorkerMailboxRunFailureAcknowledgementInput,
  codeWorkerMailboxRunHandledAcknowledgementInput,
  codeWorkerMailboxRunIterationToJson
} from "./code-worker-mailbox-run-result.js";

describe("code-worker mailbox-run result helpers", () => {
  it("extracts acknowledgement evidence and artifact refs from child runs", () => {
    const run = childRun();

    expect(codeWorkerMailboxRunEvidenceRefs(run)).toEqual([
      "omega://traces/trace-1",
      "omega://code-worker-runs/run-1",
      "omega://delegated-work-artifact-records/delegated-record",
      "omega://delegated-work-artifact-records/patch-record",
      "omega://agent-mailbox-deliveries/source-delivery",
      `file:${path.resolve("out.json")}`,
      `file:${path.resolve("trace.json")}`,
      `file:${path.resolve("patch.diff")}`
    ]);
    expect(codeWorkerMailboxRunArtifactRefs(run)).toEqual([
      "omega://code-worker-runs/run-1",
      "omega://delegated-work-artifact-records/delegated-record",
      "omega://delegated-work-artifact-records/patch-record",
      `file:${path.resolve("out.json")}`,
      `file:${path.resolve("patch.diff")}`
    ]);
  });

  it("omits malformed delegated-work refs without non-empty ids", () => {
    const run = {
      protocol: "omega-code-worker-chat-run/v0",
      delegatedWorkRecord: {},
      patchCaptureRecord: { id: "" }
    } as unknown as JsonObject;

    expect(codeWorkerMailboxRunEvidenceRefs(run)).toEqual([]);
    expect(codeWorkerMailboxRunArtifactRefs(run)).toEqual([]);
  });

  it("builds handled acknowledgement inputs for successful and failed child exits", () => {
    const worker = workerRef();
    const handled = codeWorkerMailboxRunHandledAcknowledgementInput({
      args: [],
      worker,
      run: childRun(),
      exitCode: 0,
      now: "2026-06-05T00:00:00.000Z"
    });
    const failed = codeWorkerMailboxRunHandledAcknowledgementInput({
      args: ["--ack-summary", "custom summary"],
      worker,
      run: { protocol: "omega-code-worker-chat-run/v0" } as unknown as JsonObject,
      exitCode: 1,
      now: "2026-06-05T00:00:00.000Z"
    });

    expect(handled).toMatchObject({
      by: worker,
      status: "handled",
      at: "2026-06-05T00:00:00.000Z",
      summary: "Handled by native code-worker run run-1.",
      evidenceRefs: expect.arrayContaining(["omega://code-worker-runs/run-1"]),
      artifactRefs: expect.arrayContaining(["omega://code-worker-runs/run-1"]),
      metadata: {
        source: "omega-cli",
        surface: "code-worker-mailbox-run",
        runId: "run-1",
        traceId: "trace-1",
        delegatedWorkRecordId: "delegated-record"
      }
    });
    expect(failed).toMatchObject({
      status: "failed",
      summary: "custom summary",
      metadata: {
        source: "omega-cli",
        surface: "code-worker-mailbox-run"
      }
    });
  });

  it("builds failure child packets and failure acknowledgement inputs", () => {
    const error = new Error("model unavailable");
    expect(codeWorkerMailboxRunChildFailurePacket({
      claimedDeliveryId: "delivery-1",
      error
    })).toEqual({
      protocol: "omega-code-worker-mailbox-run-child/v0",
      action: "code-worker.mailbox-run.child",
      status: "failed",
      claimedDeliveryId: "delivery-1",
      error: "model unavailable"
    });

    expect(codeWorkerMailboxRunFailureAcknowledgementInput({
      args: [],
      worker: workerRef(),
      claimedDeliveryId: "delivery-1",
      now: "2026-06-05T00:00:00.000Z",
      error
    })).toMatchObject({
      status: "failed",
      summary: "Native code-worker run failed: model unavailable",
      evidenceRefs: ["omega://agent-mailbox-deliveries/delivery-1"],
      metadata: {
        source: "omega-cli",
        surface: "code-worker-mailbox-run",
        error: "model unavailable"
      }
    });
  });

  it("projects mailbox-run iterations to JSON", () => {
    expect(codeWorkerMailboxRunIterationToJson({
      claimedDelivery: delivery("claimed"),
      acknowledgedDelivery: delivery("acknowledged"),
      run: childRun(),
      exitCode: 0
    })).toMatchObject({
      claimedDelivery: {
        id: "delivery-1",
        status: "claimed"
      },
      acknowledgedDelivery: {
        id: "delivery-1",
        status: "acknowledged"
      },
      run: expect.objectContaining({
        runId: "run-1"
      }),
      exitCode: 0
    });
  });
});

function childRun(): JsonObject {
  return {
    protocol: "omega-code-worker-chat-run/v0",
    runId: "run-1",
    traceId: "trace-1",
    delegatedWorkRecord: { id: "delegated-record" },
    patchCaptureRecord: { id: "patch-record" },
    mailbox: {
      deliveryRefs: [
        "omega://agent-mailbox-deliveries/source-delivery",
        "omega://agent-mailbox-deliveries/source-delivery"
      ]
    },
    out: "out.json",
    traceOut: "trace.json",
    patchOut: "patch.diff"
  } as unknown as JsonObject;
}

function workerRef(): AgentReference {
  return { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" };
}

function delivery(status: "claimed" | "acknowledged"): AgentMailboxDelivery {
  return {
    protocol: "omega-agent-mailbox-delivery/v0",
    id: "delivery-1",
    fingerprint: `delivery-1-${status}`,
    sessionId: "session-1",
    sequence: 1,
    status,
    message: {
      id: "message-1",
      from: { id: "agent:main", kind: "agent", agentId: "main" },
      to: workerRef(),
      intent: "delegation",
      content: "Implement the mailbox task.",
      timestamp: "2026-06-05T00:00:00.000Z"
    },
    createdAt: "2026-06-05T00:00:00.000Z",
    updatedAt: "2026-06-05T00:00:00.000Z",
    requiresAck: true,
    attempts: 1,
    evidenceRefs: []
  } as unknown as AgentMailboxDelivery;
}
