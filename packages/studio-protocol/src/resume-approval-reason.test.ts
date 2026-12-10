// A Studio resume request's approval may carry `reason`: a string of at most STUDIO_DECISION_REASON_LIMIT characters.
// The server refuses a reject (approved false) without one. The schema and the generated OpenAPI declare it optional,
// and resumeRun declares the 422 a reject without a reason answers.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { StudioProtocolError } from "./errors.js";
import { STUDIO_DECISION_REASON_LIMIT } from "./interrupt.js";
import { parseStudioResumeRequest } from "./run.js";
import { STUDIO_RUN_COMPONENT_SCHEMAS } from "./conformance/components-runs.js";

type ObjectSchema = { properties: Record<string, ObjectSchema & { type?: string }>; required?: string[] };

function refusal(run: () => unknown): StudioProtocolError {
  try { run(); } catch (error) { if (error instanceof StudioProtocolError) return error; throw error; }
  throw new Error("expected a StudioProtocolError");
}

describe("resume request approval.reason", () => {
  it("parseStudioResumeRequest takes approval.reason on a reject or an approve", () => {
    for (const approval of [
      { nodeId: "review", approved: false, reason: "not safe" },
      { nodeId: "review", approved: true, reason: "Checked" },
      { nodeId: "review", approved: false, reason: "r".repeat(STUDIO_DECISION_REASON_LIMIT) }
    ]) {
      expect(parseStudioResumeRequest({ checkpointId: "c", approval })).toEqual({ checkpointId: "c", approval });
    }
  });

  it("parseStudioResumeRequest refuses an approval.reason that is not a string, or is too long, as 400 on approval.reason", () => {
    for (const reason of [1, null, { text: "x" }, "r".repeat(STUDIO_DECISION_REASON_LIMIT + 1)]) {
      const error = refusal(() => parseStudioResumeRequest({ checkpointId: "c", approval: { nodeId: "review", approved: false, reason } }));
      expect(error.status).toBe(400);
      expect(error.code).toBe("invalid_run");
      expect(error.message).toBe(`resume approval reason must be a string of at most ${STUDIO_DECISION_REASON_LIMIT} characters`);
      expect(error.details?.field).toBe("approval.reason");
    }
  });

  it("the StudioResumeRequest schema and the generated OpenAPI declare approval.reason as an optional string; resumeRun declares 422", () => {
    const component = STUDIO_RUN_COMPONENT_SCHEMAS.StudioResumeRequest as unknown as ObjectSchema;
    const approval = component.properties.approval!;
    expect(approval.properties.reason?.type).toBe("string");
    expect(approval.required ?? []).not.toContain("reason");
    expect(approval.required).toEqual(["nodeId", "approved"]);

    const document = JSON.parse(readFileSync(new URL("../openapi/studio-v1.openapi.json", import.meta.url), "utf8")) as {
      components: { schemas: Record<string, ObjectSchema> };
      paths: Record<string, { post?: { responses: Record<string, unknown> } }>;
    };
    const published = document.components.schemas.StudioResumeRequest!.properties.approval!;
    expect(published.properties.reason?.type).toBe("string");
    expect(published.required ?? []).not.toContain("reason");
    expect(Object.keys(document.paths["/studio/v1/runs/{runId}/resume"]!.post!.responses)).toContain("422");
  });
});
