// walk-lead's Agents QC, step 12: serve's Studio links a live local deployment to its own Studio's Runs page with its run count.
// The list item and the detail carry an optional `runCount` (a whole number); the strict readers accept it on either answer and
// refuse a count that is not a whole number, and the schema and committed OpenAPI document name it as optional.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseStudioLocalDeploymentDetail, parseStudioLocalDeployments, STUDIO_COMPONENT_SCHEMAS, studioLocalDeploymentDetailOf } from "./index.js";

const ITEM = { name: "alpha", source: "local-docker", status: "live", url: "http://127.0.0.1:18761", currentRevision: 2, updatedAt: "2026-11-29T10:00:00.000Z", project: "fixture" };

describe("a local deployment's run count", () => {
  it("is read on a list item and on the detail, and left out where the answer has none", () => {
    expect(parseStudioLocalDeployments([{ ...ITEM, runCount: 2 }])).toEqual([{ ...ITEM, runCount: 2 }]);
    expect(parseStudioLocalDeploymentDetail({ ...ITEM, runCount: 0, revisions: [] })).toEqual({ ...ITEM, runCount: 0, revisions: [] });
    expect(Object.hasOwn(parseStudioLocalDeployments([ITEM])[0]!, "runCount")).toBe(false);
  });

  it("refuses a count that is not a whole number", () => {
    for (const runCount of [-1, 1.5, "2", null]) expect(() => parseStudioLocalDeployments([{ ...ITEM, runCount }])).toThrow(/runCount/);
  });

  it("is built from a live record's count and is optional in the schema and the committed document", () => {
    const record = { name: "alpha", port: 18761, current: 1, revisions: [{ revision: 1, createdAt: "2026-11-29T10:00:00.000Z", status: "live" }] };
    expect(studioLocalDeploymentDetailOf(record, [], "fixture", undefined, false, 4)).toMatchObject({ name: "alpha", status: "live", runCount: 4 });
    expect(Object.hasOwn(studioLocalDeploymentDetailOf(record, [], "fixture"), "runCount")).toBe(false);
    for (const schemas of [STUDIO_COMPONENT_SCHEMAS as Record<string, { required?: string[]; properties?: Record<string, unknown> }>,
      (JSON.parse(readFileSync(new URL("../openapi/studio-v1.openapi.json", import.meta.url), "utf8")) as { components: { schemas: Record<string, { required?: string[]; properties?: Record<string, unknown> }> } }).components.schemas]) {
      for (const name of ["StudioLocalDeployment", "StudioLocalDeploymentDetail"]) {
        expect(schemas[name]!.properties!.runCount).toMatchObject({ type: "integer", minimum: 0 });
        expect(schemas[name]!.required).not.toContain("runCount");
      }
    }
  });
});
