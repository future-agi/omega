import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseStudioProjectManifest, StudioProtocolError, STUDIO_PROJECT_MANIFEST_SCHEMA, validateStudioJsonSchema } from "./index.js";

const entry = (id: string, extra: Record<string, unknown> = {}) => ({ id, kind: "workflow", module: `./${id}.ts`, export: "workflow", ...extra });

function refusal(parse: () => unknown): StudioProtocolError {
  try { parse(); } catch (error) { return error as StudioProtocolError; }
  throw new Error("expected the manifest to be refused");
}

describe("omega.studio.json", () => {
  it("parses entries, keeping a bad declaration as that entry's own error", () => {
    const manifest = parseStudioProjectManifest({
      name: "demo", env: ".env",
      entries: [entry("router", { label: "Router", env: { TOKEN: "x" } }), entry("broken", { module: "" }), entry("odd", { extra: true })]
    });
    expect(manifest.name).toBe("demo");
    expect(manifest.env).toBe(".env");
    expect(manifest.entries[0]).toEqual({ ok: true, entry: entry("router", { label: "Router", env: { TOKEN: "x" } }) });
    expect(manifest.entries[1]).toEqual({ ok: false, id: "broken", path: "$.entries[1].module", message: "module must be a non-empty string" });
    expect(manifest.entries[2]).toEqual({ ok: false, id: "odd", path: "$.entries[2].extra", message: "unknown field extra" });
  });

  it("refuses a file whose entries cannot be told apart, naming where", () => {
    expect(refusal(() => parseStudioProjectManifest([])).details).toEqual({ path: "$" });
    expect(refusal(() => parseStudioProjectManifest({ entries: [], graphs: {} })).details).toEqual({ path: "$.graphs" });
    expect(refusal(() => parseStudioProjectManifest({ entries: {} })).details).toEqual({ path: "$.entries" });
    expect(refusal(() => parseStudioProjectManifest({ entries: [entry("a"), entry("a")] })).message).toContain('"a" is declared twice');
    expect(refusal(() => parseStudioProjectManifest({ entries: [entry("has space")] })).details).toEqual({ path: "$.entries[0].id" });
    expect(refusal(() => parseStudioProjectManifest({ entries: [], env: { "BAD-NAME": "x" } })).code).toBe("invalid_manifest");
    expect(parseStudioProjectManifest({ entries: [entry("e", { env: { NUM: 1 } })] }).entries[0]).toMatchObject({ ok: false, path: "$.entries[0].env" });
  });

  it("the published JSON Schema accepts the fixture project's manifest and refuses an unknown field", () => {
    const fixture = JSON.parse(readFileSync(new URL("../../studio/fixtures/studio-fixture/omega.studio.json", import.meta.url), "utf8"));
    expect(validateStudioJsonSchema(STUDIO_PROJECT_MANIFEST_SCHEMA, fixture)).toEqual([]);
    expect(parseStudioProjectManifest(fixture).entries.every((item) => item.ok)).toBe(true);
    const bad = { ...fixture, entries: [{ ...fixture.entries[0], graph: "x" }] };
    expect(validateStudioJsonSchema(STUDIO_PROJECT_MANIFEST_SCHEMA, bad)).toEqual([{ path: "$.entries[0].graph", message: "is not an allowed field" }]);
  });

  it("accepts the deployer's build key without reading it, and still refuses one that is not an object", () => {
    const build = { node: 24, systemPackages: ["ffmpeg"], dockerfileLines: ["RUN ffmpeg -version"] };
    expect(parseStudioProjectManifest({ entries: [entry("a")], build }).entries[0]!.ok).toBe(true);
    expect(validateStudioJsonSchema(STUDIO_PROJECT_MANIFEST_SCHEMA, { entries: [entry("a")], build })).toEqual([]);
    expect(validateStudioJsonSchema(STUDIO_PROJECT_MANIFEST_SCHEMA, { entries: [entry("a")], build: { node: 18 } })[0]!.path).toBe("$.build.node");
    expect(validateStudioJsonSchema(STUDIO_PROJECT_MANIFEST_SCHEMA, { entries: [entry("a")], build: { cache: true } })[0]!.path).toBe("$.build.cache");
    expect(refusal(() => parseStudioProjectManifest({ entries: [], build: ["RUN x"] })).details).toEqual({ path: "$.build" });
  });

  it("one manifest carries the deployer's build key and an entry's presets fields together", () => {
    // Release-line merge seam: DS-PACKAGING added `build`, studio-full added contextSchema and configurable.
    const contextSchema = { type: "object", properties: { tier: { type: "string" } } };
    const configurable = { draft: { type: "object", properties: { temperature: { type: "number" } } } };
    const manifest = { entries: [entry("a", { contextSchema, configurable })], build: { node: 22, systemPackages: ["ffmpeg"] } };
    const parsed = parseStudioProjectManifest(manifest).entries[0]!;
    expect(parsed.ok).toBe(true);
    expect(parsed.ok && parsed.entry.contextSchema).toEqual(contextSchema);
    expect(parsed.ok && parsed.entry.configurable).toEqual(configurable);
    expect(validateStudioJsonSchema(STUDIO_PROJECT_MANIFEST_SCHEMA, manifest)).toEqual([]);
    const badEntry = { ...manifest, entries: [entry("a", { contextSchema, configurable: { draft: 1 } })] };
    expect(validateStudioJsonSchema(STUDIO_PROJECT_MANIFEST_SCHEMA, badEntry)[0]!.path).toBe("$.entries[0].configurable.draft");
    expect(validateStudioJsonSchema(STUDIO_PROJECT_MANIFEST_SCHEMA, { ...manifest, build: { node: 20 } })[0]!.path).toBe("$.build.node");
  });
});

describe("custom HTTP manifest declaration", () => {
  it("preserves http alongside existing entries, build and presets", () => {
    const http = { routes: [{ method: "GET", path: "/custom/echo", module: "./routes.mjs", export: "handler", authorize: { method: "GET", path: "/studio/v1/info" } }], middleware: [] };
    const parsed = parseStudioProjectManifest({ entries: [entry("a")], build: { node: 24 }, http });
    expect(parsed).toMatchObject({ http, entries: [{ ok: true, entry: entry("a") }] });
  });
  it.each([null, [], "./routes.mjs", true])("refuses non-object http declarations", http => {
    expect(refusal(() => parseStudioProjectManifest({ entries: [], http })).details).toEqual({ path: "$.http" });
  });
  it("does not add http to projects which did not declare it", () => {
    expect(parseStudioProjectManifest({ entries: [] })).toEqual({ entries: [] });
  });
});

it("the published schema admits custom HTTP declarations (schema integration)", () => {
  const http = { routes: [{ method: "GET", path: "/custom/echo", module: "./routes.mjs", export: "handler", authorize: { method: "GET", path: "/studio/v1/info" } }], middleware: [] };
  expect(validateStudioJsonSchema(STUDIO_PROJECT_MANIFEST_SCHEMA, { entries: [], http })).toEqual([]);
});
