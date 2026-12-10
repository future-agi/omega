import { describe, expect, it } from "vitest";
import { STUDIO_COMPONENT_SCHEMAS } from "./conformance/components.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";
import { publicRunMetadata } from "./public-value.js";
import { deriveRunRecord, type RunRecordRun } from "./run-record.js";
import type { JsonObject } from "./json.js";

// A run Core refused (its workflow run status is `refused`) reaches the run record as Studio's run view carries it: status
// `refused`, and `metadata.refusal` with the runner's whole envelope (publicRunMetadata publishes it on a refused view).

const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const envelope = {
  kind: "policy", code: "WORKFLOW_APPROVAL_REJECTED", cause: "The approval step review was rejected: not safe.",
  next: "Ask the approver, or change the request and start the run again.", retryable: false
} as const;

function refusedView(metadata: JsonObject | undefined): RunRecordRun {
  return {
    id: "run_refused", workflowId: "wf_review", status: "refused", createdAt: "2026-11-29T10:00:00.000Z", updatedAt: "2026-11-29T10:00:04.000Z",
    startedAt: "2026-11-29T10:00:01.000Z", endedAt: "2026-11-29T10:00:04.000Z", threadId: null, entryId: null,
    startedBy: { kind: "person", via: "api" },
    steps: [{ nodeId: "review", kind: "approval", status: "failed", input: "ship it?" }],
    ...(metadata === undefined ? {} : { metadata })
  };
}

describe("run record of a refused run", () => {
  it("a Studio view of a WORKFLOW_APPROVAL_REJECTED run is status refused, its refusal is the run's envelope and statusReason its code", () => {
    const metadata = publicRunMetadata({ refusal: { kind: "setup" } }, "refused", { status: "refused", refusal: envelope } as never);
    expect(metadata).toEqual({ refusal: envelope });
    const record = deriveRunRecord(refusedView(metadata), [], {
      interrupts: [{ kind: "approval", status: "resolved", createdAt: "2026-11-29T10:00:02.000Z", resolution: { decision: "reject", actor: "local", resolvedAt: "2026-11-29T10:00:03.000Z" } }]
    });
    expect(record.status).toBe("refused");
    expect(record.refusal).toEqual(envelope);
    expect(record.statusReason).toBe("WORKFLOW_APPROVAL_REJECTED");
    expect(record.times.endedAt).toBe("2026-11-29T10:00:04.000Z");
    expect(record.control).toBeUndefined();
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/RunRecordV1" }, JSON.parse(JSON.stringify(record)), document)).toEqual([]);
  });

  it("a refused run of any refusal kind keeps the status refused", () => {
    for (const kind of ["setup", "limit", "trust"] as const) {
      const record = deriveRunRecord(refusedView({ refusal: { ...envelope, kind, code: "WORKFLOW_GUARDRAIL_BLOCKED" } }), []);
      expect(record.status, kind).toBe("refused");
      expect(record.refusal, kind).toMatchObject({ kind, code: "WORKFLOW_GUARDRAIL_BLOCKED" });
      expect(record.statusReason, kind).toBe("WORKFLOW_GUARDRAIL_BLOCKED");
    }
  });

  it("a refused run whose view carries no envelope is refused with the code its steps and approvals give", () => {
    const record = deriveRunRecord(refusedView(undefined), [], {
      interrupts: [{ kind: "approval", status: "resolved", resolution: { decision: "reject", actor: "local", resolvedAt: "2026-11-29T10:00:03.000Z" } }]
    });
    expect(record.status).toBe("refused");
    expect(record.refusal).toMatchObject({ kind: "policy", code: "APPROVAL_DENIED" });
    expect(record.statusReason).toBe("APPROVAL_DENIED");
  });

  it("a failed run with a refusal cause keeps its record: failed, with the setup refusal as its cause", () => {
    const run: RunRecordRun = { ...refusedView({ refusal: { kind: "setup" } }), status: "failed" };
    const record = deriveRunRecord(run, []);
    expect(record.status).toBe("failed");
    expect(record.refusal).toMatchObject({ kind: "setup", code: "RUN_SETUP_REFUSED" });
    expect(record.statusReason).toBe("RUN_SETUP_REFUSED");
  });
});
