// The chat API's agent message may carry outputTruncation (R605), and the served document says so: a strict schema
// (additionalProperties: false) that omitted it would make every capped reply fail conformance.
import { describe, expect, it } from "vitest";
import { studioOpenApiDocument } from "./openapi.js";

describe("the chat agent message schema", () => {
  it("allows an optional outputTruncation of { reason: output_limit, providerStopReason } or a byte_limit marker", () => {
    type Schema = { properties?: Record<string, any>; required?: string[]; anyOf?: Schema[] };
    const doc = studioOpenApiDocument() as { components: { schemas: Record<string, Schema> } };
    const message = (doc.components.schemas.StudioChatMessage?.anyOf ?? [])
      .find((schema) => schema.properties?.role?.const === "agent" && schema.properties?.toolCalls !== undefined);
    expect(message, "the agent chat message schema").toBeDefined();
    expect(message!.properties!.outputTruncation).toEqual({ $ref: "#/components/schemas/StudioChatOutputTruncation" });
    expect(message!.required).not.toContain("outputTruncation");
    const [outputLimit, byteLimit] = doc.components.schemas.StudioChatOutputTruncation!.anyOf!;
    expect(outputLimit!.properties!.reason).toEqual({ const: "output_limit" });
    expect(outputLimit!.required!.sort()).toEqual(["providerStopReason", "reason"]);
    expect(byteLimit!.properties!.reason).toEqual({ const: "byte_limit" });
    expect(byteLimit!.required!.sort()).toEqual(["keptBytes", "limitBytes", "originalBytes", "reason"]);
  });
});
