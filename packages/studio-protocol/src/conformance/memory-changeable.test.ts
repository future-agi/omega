import { describe, expect, it } from "vitest";
import { validateStudioJsonSchema } from "./json-schema.js";
import { studioOpenApiDocument } from "./openapi.js";

const document = studioOpenApiDocument();
const schema = { $ref: "#/components/schemas/StudioRunMemory" };
const record = { id: "memory", scope: "session", content: "A fact", tags: [], createdAt: "2026-01-01T00:00:00Z" };
describe("memory change permissions schema", () => {
  it.each([{}, { changeable: true, shared: false }, { changeable: false, shared: true }])("accepts optional boolean permissions %j", (permissions) => {
    expect(validateStudioJsonSchema(schema, { available: true, records: [{ ...record, ...permissions }] }, document)).toEqual([]);
  });
  it.each([{ changeable: "false" }, { shared: 1 }])("rejects nonboolean permissions %j", (permissions) => {
    expect(validateStudioJsonSchema(schema, { available: true, records: [{ ...record, ...permissions }] }, document).length).toBeGreaterThan(0);
  });
});
