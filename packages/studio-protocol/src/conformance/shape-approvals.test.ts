import { describe, expect, it } from "vitest";
import { toApprovalRecord, type ApprovalRecordV1, type StudioInterrupt } from "../index.js";
import { validateStudioJsonSchema, type StudioJsonSchema } from "./json-schema.js";
import { STUDIO_OPERATIONS, studioOpenApiDocument } from "./openapi.js";
import { STUDIO_OPENAPI_MODULES } from "./openapi-modules.js";
import { exerciseApprovals } from "./shape-approvals.js";
import { checkResponse, findOperation } from "./shape-suite.js";
import type { StudioShapeCall } from "./shape-runs.js";

const at = "2026-11-29T10:00:00.000Z";
const document = studioOpenApiDocument() as StudioJsonSchema;
const violations = (name: string, value: unknown) => validateStudioJsonSchema({ $ref: `#/components/schemas/${name}` }, value, document);

function toolInterrupt(overrides: Partial<StudioInterrupt> = {}): StudioInterrupt {
  return {
    id: "int-1", runId: "run-1", threadId: "thread-1", entryId: "entry", workflowId: "wf", kind: "tool", nodeId: "agent", label: null,
    key: "call-1", checkpointId: "cp-1", reason: "send_email writes outside the run.", input: { to: "a@example.test" }, answerSchema: null,
    breakpoint: null, tool: { toolName: "send_email", callId: "call-1", inputSchema: null, tag: "writes", risk: null },
    decisions: ["approve", "reject"], status: "pending", createdAt: at, updatedAt: at, expiresAt: "2026-11-30T00:00:00.000Z", resolution: null,
    ...overrides
  };
}

describe("approvals OpenAPI module", () => {
  it("registers the four approval operations with the interrupt id path parameter", () => {
    const module = STUDIO_OPENAPI_MODULES.find((item) => item.name === "approvals");
    expect(module?.operations.map((operation) => `${operation.operationId} ${operation.method} ${operation.path}`)).toEqual([
      "listApprovals get /studio/v1/approvals", "streamApprovals get /studio/v1/approvals/stream",
      "getApproval get /studio/v1/approvals/{interruptId}", "decideApproval post /studio/v1/approvals/{interruptId}/decide"
    ]);
    for (const id of ["listApprovals", "streamApprovals", "getApproval", "decideApproval"]) {
      expect(STUDIO_OPERATIONS.filter((operation) => operation.operationId === id)).toHaveLength(1);
    }
  });

  it("matches the stream literal ahead of an approval id", () => {
    expect(findOperation("get", "/studio/v1/approvals/stream")?.operationId).toBe("streamApprovals");
    expect(findOperation("get", "/studio/v1/approvals/int-1")?.operationId).toBe("getApproval");
    expect(findOperation("post", "/studio/v1/approvals/int-1/decide")?.operationId).toBe("decideApproval");
    expect(findOperation("get", "/studio/v1/approvals?status=all")?.operationId).toBe("listApprovals");
  });

  it("validates records from every source against ApprovalRecordV1", () => {
    const records: ApprovalRecordV1[] = [
      toApprovalRecord({ studio: toolInterrupt() }),
      toApprovalRecord({ studio: toolInterrupt({ status: "resolved", resolution: { decision: "approve", reason: null, answer: null,
        edits: { to: "b@example.test" }, actor: "token", resolvedAt: at, receiptId: "r1" } }) }, { contentCapture: false }),
      toApprovalRecord({ studio: toolInterrupt({ status: "resolved", resolution: { decision: "reject", reason: "No", answer: null,
        response: "Use drafts", actor: "local", resolvedAt: at, receiptId: "r2" } }) }),
      toApprovalRecord({ workflow: { id: "run-9:gate", runId: "run-9", workflowId: "wf", checkpointId: "cp", checkpointCreatedAt: at,
        nodeId: "gate", approvalId: "gate", reason: "", input: null } }, { approvers: ["ana"] }),
      toApprovalRecord({ chat: { id: "c1", runId: "run-c", requestedAt: at, command: "Plan", risk: "low",
        script: { sha256: "ab".repeat(32), bytes: 10, lines: 1, networkUse: false } } }),
      toApprovalRecord({ channel: { id: "a1", runId: "run-s", threadId: "t-s", reason: "Deploy?", status: "pending", decisions: ["approve", "reject"],
        channel: "slack", requestedAt: at } })
    ];
    for (const record of records) expect(violations("ApprovalRecordV1", record), record.id).toEqual([]);
    expect(violations("ApprovalList", { approvals: records, pending: 3, next: "c2" })).toEqual([]);
    expect(violations("ApprovalDecided", { approval: records[1], duplicate: true, receiptId: "r1" })).toEqual([]);
    expect(violations("ApprovalRecordV1", { ...records[0], status: "done" })).not.toEqual([]);
  });

  it("validates decide request bodies and the interrupt resolve response field", () => {
    for (const body of [{ decision: "approve" }, { decision: "deny", reason: "No" }, { decision: "edit", edits: { a: 1 } },
      { decision: "respond", response: "words" }, { decision: "answer", answer: [1] }]) {
      expect(violations("ApprovalDecideRequest", body)).toEqual([]);
    }
    expect(violations("ApprovalDecideRequest", { decision: "reject" })).not.toEqual([]);
    expect(violations("StudioInterruptResolveRequest", { decision: "reject", reason: "r", response: "words" })).toEqual([]);
    expect(violations("StudioInterruptResolution", { decision: "reject", reason: "r", answer: null, response: "words", actor: "local",
      resolvedAt: at, receiptId: "r" })).toEqual([]);
  });

  it("checks a decide answer and a refusal as declared responses", () => {
    const decided = JSON.stringify({ approval: toApprovalRecord({ studio: toolInterrupt() }) });
    expect(checkResponse(document, "post", "/studio/v1/approvals/int-1/decide", 200, "application/json", decided).ok).toBe(true);
    const refusal = JSON.stringify({ error: { code: "approval_already_decided", message: "m", details: { refusal: { code: "APPROVAL_ALREADY_DECIDED" } } } });
    expect(checkResponse(document, "post", "/studio/v1/approvals/int-1/decide", 409, "application/json", refusal).ok).toBe(true);
    expect(checkResponse(document, "get", "/studio/v1/approvals", 200, "application/json", JSON.stringify({ approvals: [], pending: 0 })).ok).toBe(true);
  });
});

describe("shape approvals pass", () => {
  it("lists, reads, refuses and decides an approval run's approval", async () => {
    const seen: string[] = [];
    let runs = 0;
    const call: StudioShapeCall = async (method, path, init) => {
      seen.push(`${method} ${path}${init?.body === undefined ? "" : ` ${JSON.stringify(init.body)}`}${init?.headers?.prefer === undefined ? "" : " async"}`);
      let body: unknown;
      if (method === "POST" && path === "/studio/v1/runs") body = { id: `run-${++runs}` };
      else if (path.startsWith("/studio/v1/approvals?runId=")) body = { approvals: [{ id: `ap-${runs}`, status: "pending" }], pending: 1 };
      return { status: 200, body, text: "", headers: new Headers() };
    };
    await exerciseApprovals(call, { input: {} }, { entryId: "approve", nodeId: "gate" });
    expect(seen).toContain("GET /studio/v1/approvals?bogus=1");
    expect(seen).toContain("GET /studio/v1/approvals/stream");
    expect(seen).toContain("POST /studio/v1/approvals/no-such-approval/decide {\"decision\":\"approve\"}");
    expect(seen).toContain("POST /studio/v1/approvals/ap-1/decide {\"decision\":\"deny\"}");
    expect(seen.filter((line) => line === "POST /studio/v1/approvals/ap-1/decide {\"decision\":\"approve\",\"reason\":\"shape suite\"}")).toHaveLength(2);
    expect(seen).toContain("POST /studio/v1/approvals/ap-1/decide {\"decision\":\"deny\",\"reason\":\"shape suite\"}");
    expect(seen).toContain("POST /studio/v1/approvals/ap-2/decide {\"decision\":\"approve\"} async");
  });

  it("reads only the list, the stream and missing ids without an approval entry", async () => {
    const seen: string[] = [];
    const call: StudioShapeCall = async (method, path) => {
      seen.push(`${method} ${path}`);
      return { status: 200, body: undefined, text: "", headers: new Headers() };
    };
    await exerciseApprovals(call, { input: {} }, undefined);
    expect(seen.some((line) => line.startsWith("POST /studio/v1/runs"))).toBe(false);
    expect(seen).toContain("GET /studio/v1/approvals/no-such-approval");
  });
});

describe("approvals OpenAPI r3 fields", () => {
  const sha = "0f".repeat(32);

  it("declares subjectSha256 on the record and the decide request, as 64 lowercase hex", () => {
    expect(violations("ApprovalRecordV1", toApprovalRecord({ studio: toolInterrupt() }, { subjectSha256: sha }))).toEqual([]);
    expect(violations("ApprovalRecordV1", { ...toApprovalRecord({ studio: toolInterrupt() }), subjectSha256: "ABC" })).not.toEqual([]);
    expect(violations("ApprovalDecideRequest", { decision: "approve", subjectSha256: sha })).toEqual([]);
    expect(violations("ApprovalDecideRequest", { decision: "approve", subjectSha256: "x" })).not.toEqual([]);
  });

  it("declares actor, actorDisplay and decidedBy as accepted and ignored", () => {
    expect(violations("ApprovalDecideRequest", { decision: "approve", actor: { display: "CEO" }, actorDisplay: "CEO", decidedBy: "ceo" })).toEqual([]);
  });
});
