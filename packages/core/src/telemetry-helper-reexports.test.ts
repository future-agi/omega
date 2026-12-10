import { describe, expect, it } from "vitest";
import * as root from "./index.js";
import * as embeddingRecorder from "./trace-context/active-embedding-recorder.js";
import * as embeddingFields from "./trace-context/embedding-telemetry-fields.js";
import * as genAiSpans from "./otel-genai-spans.js";
import * as jsonNesting from "./json-nesting-depth.js";
import * as openapi from "./openapi.js";
import * as sensitiveFieldNames from "./sensitive-field-names.js";

describe("shared telemetry helpers stay importable from their original modules", () => {
  it("re-exports the embedding field and endpoint helpers with the same identity", () => {
    for (const name of ["embeddingField", "embeddingModelId", "modelServerEndpoints", "parseGenAiServerEndpoint"] as const) {
      expect(embeddingRecorder[name]).toBe(embeddingFields[name]);
    }
  });

  it("re-exports jsonNestsTooDeep from otel-genai-spans with the same identity", () => {
    expect(genAiSpans.jsonNestsTooDeep).toBe(jsonNesting.jsonNestsTooDeep);
  });

  it("re-exports SENSITIVE_FIELD_NAMES from openapi and the package root with the same identity", () => {
    expect(openapi.SENSITIVE_FIELD_NAMES).toBe(sensitiveFieldNames.SENSITIVE_FIELD_NAMES);
    expect(root.SENSITIVE_FIELD_NAMES).toBe(sensitiveFieldNames.SENSITIVE_FIELD_NAMES);
  });

  it("adds no new names to the package root", () => {
    for (const name of ["embeddingField", "embeddingModelId", "modelServerEndpoints", "parseGenAiServerEndpoint", "jsonNestsTooDeep"]) {
      expect(Object.hasOwn(root, name)).toBe(false);
    }
  });
});
