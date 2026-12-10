import { describe, expect, it } from "vitest";
import { parseStudioEntryRunRequest } from "./thread.js";
import { parseStudioChatSendRequest, parseStudioChatEditRequest, parseStudioChatRetryRequest } from "./chat.js";
import { STUDIO_COMPONENT_SCHEMAS as schemas } from "./conformance/components.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";

const parsers = [
  ["run", (model: unknown) => parseStudioEntryRunRequest({ input: "hello", model })],
  ["send", (model: unknown) => parseStudioChatSendRequest({ message: "hello", model })],
  ["edit", (model: unknown) => parseStudioChatEditRequest({ message: "hello", model })],
  ["retry", (model: unknown) => parseStudioChatRetryRequest({ model })]
] as const;

describe("per-run model protocol", () => {
  it.each(parsers)("%s accepts a top-level model rather than rejecting an unknown field", (_name, parse) => {
    expect(() => parse("registered:alternative")).not.toThrow();
    expect(parse("registered:alternative")).toMatchObject({ model: "registered:alternative" });
  });

  it.each(parsers)("%s accepts 200 characters and rejects empty, whitespace, overlong and non-string models", (_name, parse) => {
    expect(() => parse("x".repeat(200))).not.toThrow();
    expect(parse("x".repeat(200))).toMatchObject({ model: "x".repeat(200) });
    for (const value of ["", " x", "x y", "x\ny", "x\ty", "x y", "x".repeat(201), null, 1]) {
      expect(() => parse(value)).toThrow();
    }
  });

  it("OpenAPI run and chat components allow model and describe the run selection", () => {
    const root = { components: { schemas } };
    for (const [name, body] of [
      ["StudioEntryRunRequest", { input: "hello", model: "alt" }],
      ["StudioChatSendRequest", { message: "hello", model: "alt" }],
      ["StudioChatEditRequest", { message: "hello", model: "alt" }],
      ["StudioChatRetryRequest", { model: "alt" }]
    ] as const) expect(validateStudioJsonSchema(schemas[name]!, body, root)).toEqual([]);
    const properties = schemas.StudioRunView!.properties as Record<string, Record<string, unknown>>;
    expect(properties.model).toBeDefined();
    expect(validateStudioJsonSchema(properties.model!, { requested: "alt", effective: "alt", source: "run" }, root)).toEqual([]);
    expect(validateStudioJsonSchema(properties.model!, { effective: "alt", source: "fallback" }, root)).not.toEqual([]);
  });
});
