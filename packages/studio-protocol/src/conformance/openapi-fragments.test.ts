// The fragment seam's drift test: the checked-in document equals what the checked-in fragment files assemble to,
// the fragment files are what this package generates, and every fragment is in the module index. A hand edit of
// the document or of one fragment fails here, as does a fragment nobody registered.

import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { assembleStudioOpenApi, countStudioOperations, studioOpenApiFragmentNames, studioOpenApiFragments, type StudioOpenApiFragment } from "./openapi-fragments.js";
import { STUDIO_OPENAPI_MODULES, studioMountedOperations } from "./openapi-modules.js";
import { STUDIO_OPERATIONS, studioOpenApiDocument } from "./openapi.js";

const dir = new URL("../../openapi/fragments/", import.meta.url);
const onDisk = (): Record<string, StudioOpenApiFragment> => Object.fromEntries(readdirSync(dir).filter((file) => file.endsWith(".json"))
  .map((file) => [file.replace(/\.json$/, ""), JSON.parse(readFileSync(new URL(file, dir), "utf8")) as StudioOpenApiFragment]));
const committedDocument = () => JSON.parse(readFileSync(new URL("../../openapi/studio-v1.openapi.json", import.meta.url), "utf8")) as Record<string, unknown>;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe("OpenAPI fragments (openapi/fragments/*.json)", () => {
  it("the checked-in document equals what the checked-in fragments assemble to, and both equal the served document", () => {
    const assembled = assembleStudioOpenApi(onDisk());
    expect(assembled).toEqual(committedDocument());
    expect(assembled).toEqual(studioOpenApiDocument());
  });

  it("declares the creation window, entry and model filters on the all-runs list only", () => {
    const query = (operationId: string) => STUDIO_OPERATIONS.find(operation => operation.operationId === operationId)!.parameters
      .filter(parameter => parameter.in === "query");
    const dateTime = { type: "string", format: "date-time" };
    const label = { type: "string", minLength: 1, maxLength: 256 };
    for (const [name, schema] of [["since", dateTime], ["until", dateTime], ["entry", label], ["model", label]] as const) {
      expect(query("listRuns").filter(parameter => parameter.name === name)).toMatchObject([{ schema }]);
      expect(query("listThreadRuns").some(parameter => parameter.name === name)).toBe(false);
    }
  });

  it("every fragment file is in the module index and every module has its file, each holding exactly its operations", () => {
    expect(Object.keys(onDisk()).sort()).toEqual(studioOpenApiFragmentNames().sort());
    const fragments = onDisk();
    for (const module of STUDIO_OPENAPI_MODULES) {
      const declared = Object.entries(fragments[module.name]!.paths ?? {}).flatMap(([path, methods]) => Object.keys(methods).map((method) => `${method} ${path}`));
      expect(declared.sort(), module.name).toEqual(module.operations.map((operation) => `${operation.method} ${operation.path}`).sort());
      expect(Object.keys(fragments[module.name]!.schemas ?? {}).sort(), module.name).toEqual(Object.keys(module.schemas).sort());
    }
  });

  it("the document declares at least 52 operations, the fragments together exactly the operation table's", () => {
    const assembled = assembleStudioOpenApi(onDisk());
    expect(countStudioOperations(assembled)).toBe(STUDIO_OPERATIONS.length + studioMountedOperations().length);
    expect(STUDIO_OPERATIONS.length).toBeGreaterThanOrEqual(52);
  });

  it("fake-detector: a hand edit of one fragment, or of the document, no longer matches", () => {
    const edited = clone(onDisk());
    const getInfo = (edited.core!.paths!["/studio/v1/info"] as Record<string, { summary: string }>).get;
    getInfo.summary = "edited by hand";
    expect(assembleStudioOpenApi(edited)).not.toEqual(committedDocument());
    expect(edited.core).not.toEqual(studioOpenApiFragments().core);
    const document = committedDocument();
    (document.info as Record<string, unknown>).title = "edited by hand";
    expect(assembleStudioOpenApi(onDisk())).not.toEqual(document);
  });

  it("refuses an unregistered fragment, a missing one, a misnamed one and an operation or schema two fragments declare", () => {
    const fragments = onDisk();
    expect(() => assembleStudioOpenApi({ ...fragments, crons: { "x-omega-fragment": "crons", paths: {} } })).toThrow("not in the module index: crons");
    const { presets: _presets, ...withoutPresets } = fragments;
    expect(() => assembleStudioOpenApi(withoutPresets)).toThrow("openapi/fragments/presets.json");
    expect(() => assembleStudioOpenApi({ ...fragments, chat: { ...fragments.chat!, "x-omega-fragment": "runs" } })).toThrow("says it is \"runs\"");
    const twice = clone(fragments);
    twice.chat!.paths!["/studio/v1/info"] = { get: {} };
    expect(() => assembleStudioOpenApi(twice)).toThrow("GET /studio/v1/info is declared by both the core and the chat fragment");
    const schemaTwice = clone(fragments);
    schemaTwice.runs!.schemas!.StudioErrorBody = {};
    expect(() => assembleStudioOpenApi(schemaTwice)).toThrow("schema StudioErrorBody is declared by both");
  });
});
