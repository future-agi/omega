import { describe, expect, it } from "vitest";
import type { StudioRunTrace } from "../call-views.js";
import type { StudioRunListItem } from "../thread.js";
import { STUDIO_COMPONENT_SCHEMAS } from "./components.js";
import { validateStudioJsonSchema, type StudioJsonSchema } from "./json-schema.js";
import { studioOpenApiDocument } from "./openapi.js";

// A run list item and a run's local trace name the run's trace id, as the run view does, so a client can
// export or correlate a run's trace without reading the full run view.
const root: StudioJsonSchema = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } } as StudioJsonSchema;
const check = (name: string, value: unknown) => validateStudioJsonSchema({ $ref: `#/components/schemas/${name}` }, value, root);
const item: StudioRunListItem = {
  id: "run-1", workflowId: "echo", traceId: "trace-1", status: "succeeded", createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:01.000Z", lastCheckpointId: null, threadId: null, entryId: "echo", project: null
};
const trace: StudioRunTrace = { runId: "run-1", traceId: "trace-1", events: 0, spans: [] };
const without = <T extends object>(value: T, key: keyof T) => Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));

describe.each([["StudioRunListItem", item], ["StudioRunTrace", trace]] as const)("%s traceId", (name, value) => {
  it("is a required string property", () => {
    const schema = STUDIO_COMPONENT_SCHEMAS[name] as { required?: string[]; properties?: Record<string, unknown> };
    expect(schema.required).toContain("traceId");
    expect(schema.properties?.traceId).toEqual({ type: "string" });
    expect(check(name, value)).toEqual([]);
  });

  it("is refused when missing or not a string", () => {
    expect(check(name, without(value, "traceId"))).not.toEqual([]);
    expect(check(name, { ...value, traceId: 7 })).not.toEqual([]);
    expect(check(name, { ...value, traceId: null })).not.toEqual([]);
  });

  it("may be empty, as a queued run's view reports it before it starts", () => {
    expect(check(name, { ...value, traceId: "" })).toEqual([]);
  });

  it("is in the generated OpenAPI document's component", () => {
    const components = (studioOpenApiDocument() as { components: { schemas: Record<string, { required?: string[]; properties?: Record<string, unknown> }> } }).components;
    expect(components.schemas[name]!.required).toContain("traceId");
    expect(components.schemas[name]!.properties!.traceId).toEqual({ type: "string" });
  });
});

it("accepts an optional run list agent identity with its own id and name", () => {
  expect(check("StudioRunListItem", item)).toEqual([]);
  expect(check("StudioRunListItem", { ...item, agent: { id: "trip-planner-v2", name: "Trip Planner" } })).toEqual([]);
  for (const agent of [null, "Trip Planner", { name: "Trip Planner" }, { id: "trip-planner-v2" },
    { id: "trip-planner-v2", name: "" }, { id: "", name: "Trip Planner" }, { id: "trip-planner-v2", name: "Trip Planner", label: "Entry" }]) {
    expect(check("StudioRunListItem", { ...item, agent })).not.toEqual([]);
  }
});
