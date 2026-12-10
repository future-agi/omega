import { describe, expect, it } from "vitest";
import * as protocol from "../index.js";

const document = () => protocol.studioOpenApiDocument();

describe("configured-model list protocol", () => {
  it("declares getModels with an optional entryId query, typed success and entry-not-found response", () => {
    const operation = protocol.STUDIO_OPERATIONS.find((item) => item.operationId === "getModels");
    expect(operation).toBeDefined();
    expect(operation).toMatchObject({
      method: "get", path: "/studio/v1/models",
      parameters: [{ name: "entryId", in: "query" }],
      responses: { 200: { body: "StudioModels" }, 404: { body: "StudioErrorBody" } }
    });
    const paths = document().paths as Record<string, Record<string, { operationId: string; parameters: Array<{ name: string; required: boolean }> }>>;
    expect(paths["/studio/v1/models"]?.get).toMatchObject({
      operationId: "getModels", parameters: [{ name: "entryId", in: "query", required: false }]
    });
  });

  it("exports the model list schema with required fields and the protocol reason enum", () => {
    const schema = protocol.STUDIO_COMPONENT_SCHEMAS.StudioModels;
    expect(schema).toBeDefined();
    const body: protocol.StudioModels = { models: [{ id: "local:model", provider: "local", displayName: "Local model", available: true }] };
    const validate = (value: unknown) => protocol.validateStudioJsonSchema(schema!, value, document());
    expect(validate(body)).toEqual([]);
    expect(validate({ models: [] })).toEqual([]);
    for (const reason of ["no_credentials", "not_in_catalogue", "provider_unavailable"] as const) {
      const unavailable: protocol.StudioModels = { models: [{ ...body.models[0]!, available: false, reason }] };
      expect(validate(unavailable)).toEqual([]);
    }
    for (const field of ["id", "provider", "displayName", "available"]) {
      const incomplete: Record<string, unknown> = { ...body.models[0]! };
      delete incomplete[field];
      expect(validate({ models: [incomplete] }), field).not.toEqual([]);
    }
    expect(validate({ models: [{ ...body.models[0], reason: "invented" }] })).not.toEqual([]);
    expect(validate({ models: [{ ...body.models[0], available: "yes" }] })).not.toEqual([]);
    expect(validate({ models: [{ ...body.models[0], credential: "must-not-leak" }] })).not.toEqual([]);
  });
});
