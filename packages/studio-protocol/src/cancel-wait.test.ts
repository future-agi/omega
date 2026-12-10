import { describe, expect, it } from "vitest";
import { parseStudioCancelAction, parseStudioCancelRequest } from "./stream-modes.js";
import { STUDIO_RUN_OPERATIONS } from "./conformance/openapi-runs.js";

const q = (text: string) => new URLSearchParams(text);

describe("parseStudioCancelRequest", () => {
  it("reads action and wait together; wait is absent unless given", () => {
    expect(parseStudioCancelRequest(q(""))).toEqual({ action: "interrupt" });
    expect(parseStudioCancelRequest(q("wait=false"))).toEqual({ action: "interrupt", wait: false });
    expect(parseStudioCancelRequest(q("wait=true&action=rollback"))).toEqual({ action: "rollback", wait: true });
  });
  it("refuses a wait that is not exactly true or false, naming the parameter", () => {
    for (const bad of ["maybe", "", "1", "FALSE"]) {
      expect(() => parseStudioCancelRequest(q(`wait=${bad}`))).toThrowError(
        expect.objectContaining({ status: 400, message: "wait must be true or false", details: { parameter: "wait" } }));
    }
  });
  it("still refuses any other key", () => {
    expect(() => parseStudioCancelRequest(q("nowait=1"))).toThrowError(expect.objectContaining({ status: 400, details: { parameter: "nowait" } }));
  });
  it("refuses a repeated wait with 400 naming the parameter", () => {
    expect(() => parseStudioCancelRequest(q("wait=true&wait=false"))).toThrowError(
      expect.objectContaining({ status: 400, details: { parameter: "wait" } }));
  });
  it("leaves parseStudioCancelAction refusing wait", () => {
    expect(() => parseStudioCancelAction(q("wait=false"))).toThrowError(expect.objectContaining({ status: 400 }));
  });
});

describe("cancelRun in the OpenAPI operations", () => {
  const op = () => STUDIO_RUN_OPERATIONS.find((entry) => entry.operationId === "cancelRun")!;
  it("documents the wait query parameter and a 202 answer", () => {
    expect(op().parameters!.some((p) => p.name === "wait" && p.in === "query")).toBe(true);
    expect(Object.keys(op().responses)).toContain("202");
  });
});
