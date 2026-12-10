// The run control body (`POST /studio/v1/runs/{runId}/cancel`, `/pause`, `/resume` without a checkpointId): an optional
// bounded reason; a body actor is dropped (and reported, so the route can log it), not an error.
import { describe, expect, it } from "vitest";
import { isStudioRunControlBody, parseStudioBulkCancelRequest, parseStudioRunControlRequest, runControlReasonProblem, studioOpenApiDocument, validateStudioJsonSchema } from "./index.js";

describe("parseStudioRunControlRequest", () => {
  it("takes an empty body, {} and {reason}", () => {
    expect(parseStudioRunControlRequest(undefined)).toEqual({ request: {}, actorIgnored: false });
    expect(parseStudioRunControlRequest(null)).toEqual({ request: {}, actorIgnored: false });
    expect(parseStudioRunControlRequest({})).toEqual({ request: {}, actorIgnored: false });
    expect(parseStudioRunControlRequest({ reason: "wrong prompt" })).toEqual({ request: { reason: "wrong prompt" }, actorIgnored: false });
    expect(parseStudioRunControlRequest({ reason: "  " })).toEqual({ request: {}, actorIgnored: false });
  });

  it("drops a body actor or by and says so", () => {
    expect(parseStudioRunControlRequest({ reason: "x", actor: { kind: "operator", display: "root" } })).toEqual({ request: { reason: "x" }, actorIgnored: true });
    expect(parseStudioRunControlRequest({ by: "root" })).toEqual({ request: {}, actorIgnored: true });
  });

  it("refuses a reason that is not bounded printable text, an unknown field and a non-object with 400 invalid_request", () => {
    for (const reason of [7, "x".repeat(281), "a\nb", "a\u200bb"]) {
      expect(() => parseStudioRunControlRequest({ reason })).toThrow(expect.objectContaining({ code: "invalid_request", status: 400, details: { field: "reason" } }));
    }
    expect(() => parseStudioRunControlRequest({ reason: "ok", nope: 1 })).toThrow(expect.objectContaining({ code: "invalid_request", status: 400, details: { field: "nope" } }));
    for (const value of [[], "text", 3]) expect(() => parseStudioRunControlRequest(value)).toThrow(expect.objectContaining({ code: "invalid_request", status: 400 }));
    expect(parseStudioRunControlRequest({ reason: "x".repeat(280) }).request.reason).toHaveLength(280);
  });

  it("checks a reason as runControlReasonProblem does", () => {
    for (const reason of ["ok", "x".repeat(280), "x".repeat(281), "a\nb", "a\u200bb", "tab\there", "émoji 🙂"]) {
      let refused = false;
      try { parseStudioRunControlRequest({ reason }); } catch { refused = true; }
      expect([reason, refused]).toEqual([reason, runControlReasonProblem(reason) !== undefined]);
    }
  });

  it("lets a bulk cancel carry a reason, checked the same way", () => {
    expect(parseStudioBulkCancelRequest({ runIds: ["a"], reason: "clean up" })).toEqual({ runIds: ["a"], action: "interrupt", reason: "clean up" });
    expect(parseStudioBulkCancelRequest({ threadId: "t", status: "all", by: "root" })).toEqual({ threadId: "t", status: "all", action: "interrupt" });
    expect(() => parseStudioBulkCancelRequest({ runIds: ["a"], reason: "a\nb" }))
      .toThrow(expect.objectContaining({ code: "invalid_request", status: 400, details: { field: "reason", path: "$.reason" } }));
  });

  it("tells a control body from a decision resume body", () => {
    expect(isStudioRunControlBody(undefined)).toBe(true);
    expect(isStudioRunControlBody({})).toBe(true);
    expect(isStudioRunControlBody({ reason: "x", actor: "a" })).toBe(true);
    expect(isStudioRunControlBody({ checkpointId: "c1" })).toBe(false);
    expect(isStudioRunControlBody({ approval: { nodeId: "n", approved: true } })).toBe(false);
    expect(isStudioRunControlBody({ reason: "x", input: 1 })).toBe(false);
    expect(isStudioRunControlBody([])).toBe(false);
  });
});

describe("the OpenAPI document's run control", () => {
  const document = studioOpenApiDocument() as unknown as {
    paths: Record<string, Record<string, { operationId: string; requestBody?: { required: boolean }; responses: Record<string, unknown> }>>;
  };
  const check = (name: string, value: unknown) => validateStudioJsonSchema({ $ref: `#/components/schemas/${name}` }, value, document as unknown as Record<string, unknown>);
  const record = {
    schema: "omega.run-control/v1", scope: "run", target: "run_1", action: "cancel", actor: { kind: "user", display: "you" },
    reason: "wrong prompt", at: "2026-11-29T12:00:00.000Z", result: { status: "applied", affected: [{ runId: "run_1", from: "running", to: "cancelled" }] }
  };

  it("declares pauseRun and an optional control body on cancelRun and pauseRun", () => {
    expect(document.paths["/studio/v1/runs/{runId}/pause"]?.post?.operationId).toBe("pauseRun");
    expect(Object.keys(document.paths["/studio/v1/runs/{runId}/pause"]!.post!.responses).sort()).toEqual(["200", "202", "400", "401", "403", "404", "409"]);
    expect(document.paths["/studio/v1/runs/{runId}/cancel"]?.post?.requestBody?.required).toBe(false);
    expect(document.paths["/studio/v1/runs/{runId}/pause"]?.post?.requestBody?.required).toBe(false);
  });

  it("accepts a record, a run view with control fields, and a bulk answer with control", () => {
    expect(check("RunControlRecord", record)).toEqual([]);
    expect(check("RunControlRecord", { ...record, scope: "nowhere" })).not.toEqual([]);
    expect(check("StudioRunControl", { action: "cancel", actor: { kind: "user", display: "you" }, at: record.at })).toEqual([]);
    expect(check("StudioBulkCancelResult", { cancelled: ["run_1"], skipped: [], control: { ...record, target: "batch" } })).toEqual([]);
    expect(check("StudioBulkCancelResult", { cancelled: ["run_1"], skipped: [] })).toEqual([]);
    expect(check("StudioBulkCancelRequest", { runIds: ["run_1"], reason: "clean up" })).toEqual([]);
  });
});
