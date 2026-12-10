import { describe, expect, it } from "vitest";
import * as thread from "../thread.js";
import { validateStudioJsonSchema } from "./json-schema.js";
import { studioOpenApiDocument } from "./openapi.js";

const document = studioOpenApiDocument();
const component = (name: string) => ({ $ref: `#/components/schemas/${name}` });

describe("S4b thread model protocol", () => {
  it("thread parsers accept a model-only PATCH and nullable model on create and update", () => {
    for (const model of ["registered:model", null]) {
      expect(() => thread.parseStudioThreadCreate({ model })).not.toThrow();
      expect(thread.parseStudioThreadCreate({ model })).toEqual({ model });
      expect(() => thread.parseStudioThreadUpdate({ model })).not.toThrow();
      expect(thread.parseStudioThreadUpdate({ model })).toEqual({ model });
    }
    expect(() => thread.parseStudioThreadUpdate({})).toThrow();
    for (const model of ["", "has space", "x".repeat(201), 1, {}, []]) {
      expect(() => thread.parseStudioThreadCreate({ model })).toThrow();
      expect(() => thread.parseStudioThreadUpdate({ model })).toThrow();
    }
  });

  it("OpenAPI declares nullable model on thread POST and PATCH requests", () => {
    for (const schema of ["StudioThreadCreateRequest", "StudioThreadUpdateRequest"]) {
      for (const model of ["registered:model", null]) {
        expect(validateStudioJsonSchema(component(schema), { model }, document), schema).toEqual([]);
      }
      for (const model of ["", "with space", "x".repeat(201), 1]) {
        expect(validateStudioJsonSchema(component(schema), { model }, document).length, schema).toBeGreaterThan(0);
      }
    }
  });

  it("OpenAPI declares the persisted thread field and thread model source on runs", () => {
    const value = { id: "thread_1", entryId: "support", name: "Thread", metadata: {}, status: "idle", runs: [],
      runCount: 0, lastRunId: null, lastRunStatus: null, createdAt: "before", updatedAt: "after", model: "registered:model" };
    expect(validateStudioJsonSchema(component("StudioThread"), value, document)).toEqual([]);
    expect(validateStudioJsonSchema(component("StudioThread"), { ...value, model: null }, document)).toEqual([]);
    const run = { id: "run_1", workflowId: "support", traceId: "", status: "queued", createdAt: "before", updatedAt: "after",
      startedAt: "before", endedAt: null, output: null, supersteps: 0, steps: [], checkpoints: [], threadId: "thread_1", entryId: "support",
      model: { effective: "registered:model", source: "thread" } };
    expect(validateStudioJsonSchema(component("StudioRunView"), run, document)).toEqual([]);
  });
});
