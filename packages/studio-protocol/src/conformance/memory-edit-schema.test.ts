import { describe, expect, it } from "vitest";
import { validateStudioJsonSchema } from "./json-schema.js";
import { studioOpenApiDocument } from "./openapi.js";
import { findOperation } from "./shape-suite.js";

describe("Memory create schema", () => {
  it("declares POST memory with 201 and the standard guarded statuses", () => {
    expect(findOperation("post", "/studio/v1/runs/run-one/memory")).toMatchObject({ operationId: "createRunMemory", requestBody: "StudioMemoryCreate", responses: {
      201: { body: "StudioMemoryUpdated" },
      401: { description: "No valid token: open Studio from the link omega dev printed." },
      403: { description: "The Host or Origin is not this local server or an allowed origin." }
    } });
  });
  it("accepts create content and only tenant-bound scopes at the edit limits", () => {
    const create = { $ref: "#/components/schemas/StudioMemoryCreate" };
    for (const body of [{ content: "x" }, ...["session", "user", "workspace", "agent", "org"].map((scope) => ({ scope, content: "x".repeat(10000), tags: Array(20).fill("x".repeat(64)) }))]) {
      expect(validateStudioJsonSchema(create, body, document)).toEqual([]);
    }
    for (const body of [{}, { tags: [] }, { content: "" }, { content: "   " }, { content: "x".repeat(10001) }, { content: "x", scope: "global" }, { content: "x", sessionId: "foreign" }, { content: "x", tags: Array(21).fill("x") }]) {
      expect(validateStudioJsonSchema(create, body, document).length).toBeGreaterThan(0);
    }
  });
});

const document = studioOpenApiDocument();
const schema = { $ref: "#/components/schemas/StudioMemoryUpdate" };
describe("Memory edit schema", () => {
  it("accepts partial edits at the documented bounds", () => {
    for (const body of [{ content: "x" }, { content: "x".repeat(10_000) }, { tags: [] },
      { content: "Changed", tags: Array(20).fill("x".repeat(64)) }]) {
      expect(validateStudioJsonSchema(schema, body, document)).toEqual([]);
    }
  });
  it("rejects empty bodies, wrong types, unknown keys and over-limit edits", () => {
    for (const body of [{}, null, [], "content", { content: "" }, { content: 1 }, { tags: "one" }, { tags: [1] },
      { content: "x".repeat(10_001) }, { tags: Array(21).fill("x") }, { tags: ["x".repeat(65)] },
      { content: "Changed", id: "other" }]) {
      expect(validateStudioJsonSchema(schema, body, document).length).toBeGreaterThan(0);
    }
  });
  it("declares the update response wrapper and the standard guarded statuses", () => {
    const operation = findOperation("patch", "/studio/v1/runs/run-one/memory/record-one");
    expect(operation).toMatchObject({ operationId: "updateRunMemory", requestBody: "StudioMemoryUpdate", responses: {
      200: { body: "StudioMemoryUpdated" },
      401: { description: "No valid token: open Studio from the link omega dev printed." },
      403: { description: "The Host or Origin is not this local server or an allowed origin." }
    } });
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioMemoryUpdated" }, { record: {
      id: "new-id", scope: "session", content: "Changed", tags: [], createdAt: "2026-01-01T00:00:00Z", metadata: { supersedes: ["old-id"] }
    } }, document)).toEqual([]);
  });
});
