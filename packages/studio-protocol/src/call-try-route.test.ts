// @vitest-environment node
import { describe, expect, it } from "vitest";
import { STUDIO_COMPONENT_SCHEMAS } from "./conformance/components.js";
import { STUDIO_CALL_TRY_COMPONENT_SCHEMAS, type StudioCallTryResult } from "./call-try.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";

const result: StudioCallTryResult = {
  runId: "run_1", callId: "call_1", nodeId: "node_1", model: "model-alias", temperature: null,
  tools: [], messages: 1, changed: [], startedAt: "2026-11-06T12:00:00.000Z", durationMs: 1,
  usage: null, costUsd: null, reply: "Synthetic reply", plannedToolCalls: []
};
const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const validate = (value: unknown) => validateStudioJsonSchema({ $ref: "#/components/schemas/StudioCallTryResult" }, value, document);

describe("Try result's optional route descriptor", () => {
  it("accepts an old result with no route", () => {
    expect(validate(result)).toEqual([]);
  });

  it("accepts the selected provider id as a string without interpreting its text", () => {
    const project: StudioCallTryResult = { ...result, route: { kind: "project-provider" as const, providerId: `relay<&"'>` } };
    expect(validate(project)).toEqual([]);
  });

  const studioRoutes: ReadonlyArray<NonNullable<StudioCallTryResult["route"]>> = [
    { kind: "studio-direct", vendor: "openai", host: "api.openai.com" },
    { kind: "studio-direct", vendor: "bedrock" },
    { kind: "one-key" }
  ];
  it.each(studioRoutes)("accepts an additive Studio route: %j", (route) => {
    const routed: StudioCallTryResult = { ...result, route };
    expect(validate(routed)).toEqual([]);
  });

  it("pins optional route to three closed, discriminated schema branches", () => {
    const schema = STUDIO_CALL_TRY_COMPONENT_SCHEMAS.StudioCallTryResult!;
    expect(schema.required).not.toContain("route");
    expect(schema.properties).toMatchObject({
      route: {
        anyOf: [
          { type: "object", additionalProperties: false, required: ["kind", "providerId"],
            properties: { kind: { enum: ["project-provider"] }, providerId: { type: "string" } } },
          { type: "object", additionalProperties: false, required: ["kind", "vendor"],
            properties: { kind: { enum: ["studio-direct"] }, vendor: { type: "string" }, host: { type: "string" } } },
          { type: "object", additionalProperties: false, required: ["kind"], properties: { kind: { enum: ["one-key"] } } }
        ]
      }
    });
  });

  it.each([
    null,
    { kind: "project-provider" },
    { providerId: "relay" },
    { kind: "direct", providerId: "relay" },
    { kind: "project-provider", providerId: 42 },
    { kind: "project-provider", providerId: "relay", direct: true },
    { kind: "project-provider", providerId: "relay", vendor: "openai" },
    { kind: "studio-direct" },
    { kind: "studio-direct", vendor: 42 },
    { kind: "studio-direct", vendor: "openai", host: null },
    { kind: "studio-direct", vendor: "openai", host: 42 },
    { kind: "studio-direct", vendor: "openai", extra: true },
    { kind: "studio-direct", vendor: "openai", providerId: "relay" },
    { kind: "one-key", extra: true },
    { kind: "one-key", providerId: "relay" },
    { kind: "one-key", vendor: "openai" },
    { kind: "unknown" }
  ])("rejects a malformed route descriptor: %j", (route) => {
    expect(validate({ ...result, route })).not.toEqual([]);
  });
});
