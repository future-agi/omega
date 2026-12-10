// LangGraph's assistants.update(graph_id, name, description, context, metadata) as a preset request: a next version that may rename
// the preset, move it to another entry, or set its context or metadata on top of the latest configuration.
import { expect, it } from "vitest";
import { STUDIO_COMPONENT_SCHEMAS } from "./conformance/components.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";
import { parseStudioPresetVersionRequest } from "./presets.js";

const fieldOf = (run: () => unknown) => {
  try { run(); } catch (error) { return [(error as { code?: string }).code, (error as { details?: { field?: string } }).details?.field]; }
  throw new Error("expected a refusal");
};

it("a version takes a name, a description (null clears it), an entry, a context and metadata, with or without config", () => {
  expect(parseStudioPresetVersionRequest({ name: "Renamed" })).toEqual({ name: "Renamed" });
  expect(parseStudioPresetVersionRequest({ description: null })).toEqual({ description: null });
  expect(parseStudioPresetVersionRequest({ entryId: "support", note: "moved" })).toEqual({ entryId: "support", note: "moved" });
  expect(parseStudioPresetVersionRequest({ context: { tier: "pro" } })).toEqual({ context: { tier: "pro" } });
  expect(parseStudioPresetVersionRequest({ metadata: { team: "a" } })).toEqual({ metadata: { team: "a" } });
  const whole = { config: { model: "m" }, name: "N", description: "D", entryId: "router", context: { a: 1 }, metadata: {} };
  expect(parseStudioPresetVersionRequest(whole)).toEqual(whole);
  expect(parseStudioPresetVersionRequest({ config: {} })).toEqual({ config: {} });
});

it("refuses a version that changes nothing it could change, and each malformed field by name", () => {
  expect(fieldOf(() => parseStudioPresetVersionRequest({}))).toEqual(["invalid_request", "config"]);
  expect(fieldOf(() => parseStudioPresetVersionRequest({ note: "only a note" }))).toEqual(["invalid_request", "config"]);
  for (const name of ["", " ", "x".repeat(121), 1, null]) expect(fieldOf(() => parseStudioPresetVersionRequest({ name }))).toEqual(["invalid_request", "name"]);
  for (const description of [1, {}, "x".repeat(32_001)]) {
    expect(fieldOf(() => parseStudioPresetVersionRequest({ description }))).toEqual(["invalid_request", "description"]);
  }
  for (const entryId of ["", "-a", "a/b", "a".repeat(65), 1, null]) {
    expect(fieldOf(() => parseStudioPresetVersionRequest({ entryId }))).toEqual(["invalid_request", "entryId"]);
  }
  for (const field of ["context", "metadata"]) {
    for (const value of [[], "x", 1, null]) expect(fieldOf(() => parseStudioPresetVersionRequest({ [field]: value }))).toEqual(["invalid_request", field]);
  }
  // One context, one metadata: the top-level field sets config's, so both together are ambiguous.
  expect(fieldOf(() => parseStudioPresetVersionRequest({ config: { context: {} }, context: {} }))).toEqual(["invalid_request", "context"]);
  expect(fieldOf(() => parseStudioPresetVersionRequest({ config: { metadata: {} }, metadata: {} }))).toEqual(["invalid_request", "metadata"]);
  expect(fieldOf(() => parseStudioPresetVersionRequest({ name: "A", graphId: "g" }))).toEqual(["invalid_request", undefined]);
});

it("documents the version fields in the OpenAPI schemas", () => {
  const root = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
  const version = STUDIO_COMPONENT_SCHEMAS.StudioPresetVersionRequest!;
  for (const body of [{ name: "N" }, { description: null }, { entryId: "router" }, { context: {} }, { metadata: {} }, { config: {}, note: "n" }]) {
    expect(validateStudioJsonSchema(version, body, root), JSON.stringify(body)).toEqual([]);
  }
  for (const body of [{}, { note: "n" }, { entryId: "-x" }, { name: "" }]) {
    expect(validateStudioJsonSchema(version, body, root).length, JSON.stringify(body)).toBeGreaterThan(0);
  }
  const stored = STUDIO_COMPONENT_SCHEMAS.StudioPresetVersion!;
  const row = { version: 1, config: {}, createdAt: "2026-01-01T00:00:00.000Z", note: null };
  expect(validateStudioJsonSchema(stored, { ...row, name: "N", description: null, entryId: "router" }, root)).toEqual([]);
  // A version written before versions kept these reads as null for each.
  expect(validateStudioJsonSchema(stored, { ...row, name: null, description: null, entryId: null }, root)).toEqual([]);
});
