import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseStudioForkRequest } from "../fork.js";
import { validateStudioJsonSchema, type StudioJsonSchema } from "./json-schema.js";
import { studioOpenApiDocument } from "./openapi.js";

const schema = { $ref: "#/components/schemas/StudioForkRequest" };
const nodes = [{ nodeId: "start", op: "add", path: "/note", value: "edited" }];
const state = [{ channel: "count", update: 2 }, { channel: "count", update: 3 }, { channel: "meta", update: { keep: true } }];
const nodeOps = (count: number) => Array.from({ length: count }, () => nodes[0]!);
const stateOps = (count: number) => Array.from({ length: count }, () => state[0]!);
const fragment = JSON.parse(readFileSync(new URL("../../openapi/fragments/fork.json", import.meta.url), "utf8")) as { paths: StudioJsonSchema; schemas: Record<string, StudioJsonSchema> };
const presets = JSON.parse(readFileSync(new URL("../../openapi/fragments/presets.json", import.meta.url), "utf8")) as { schemas: Record<string, StudioJsonSchema> };
const published = JSON.parse(readFileSync(new URL("../../openapi/studio-v1.openapi.json", import.meta.url), "utf8")) as StudioJsonSchema;

describe.each([
  ["conformance components", studioOpenApiDocument()],
  ["published fragment", { paths: fragment.paths, components: { schemas: { ...fragment.schemas, StudioPresetRef: presets.schemas.StudioPresetRef } } }],
  ["published OpenAPI", published]
] as const)("fork patch contract: %s", (_name, document) => {
  it.each([
    ["state-only envelope", { state }],
    ["mixed envelope", { nodes, state }],
    ["node-only envelope", { nodes }],
    ["empty envelope", {}],
    ["legacy array", nodes],
    ["legacy empty array", []],
    ["100 legacy operations", nodeOps(100)],
    ["100 envelope nodes", { nodes: nodeOps(100) }],
    ["100 envelope state contributions", { state: stateOps(100) }],
    ["100 mixed operations", { nodes: nodeOps(51), state: stateOps(49) }],
    ["null contribution", { state: [{ channel: "latest", update: null }] }]
  ])("accepts %s in parser and schema", (_label, patch) => {
    const request = { checkpointId: "cp", patch };
    const expected = structuredClone(request);
    expect(parseStudioForkRequest(request)).toEqual(expected);
    expect(validateStudioJsonSchema(schema, request, document)).toEqual([]);
  });

  it.each([
    ["malformed envelope node", { nodes: [{}] }],
    ["101 legacy operations", nodeOps(101)],
    ["101 envelope nodes", { nodes: nodeOps(101) }],
    ["101 envelope state contributions", { state: stateOps(101) }],
    ["missing update", { state: [{ channel: "count" }] }],
    ["missing channel", { state: [{ update: 2 }] }],
    ["non-string channel", { state: [{ channel: 1, update: 2 }] }],
    ["unknown operation field", { state: [{ channel: "count", update: 2, extra: true }] }],
    ["unknown envelope field", { extra: [] }],
    ["non-array state", { state: {} }],
    ["non-array nodes", { nodes: {} }]
  ])("rejects %s in parser and schema", (_label, patch) => {
    const request = { checkpointId: "cp", patch };
    expect(() => parseStudioForkRequest(request)).toThrow();
    expect(validateStudioJsonSchema(schema, request, document).length).toBeGreaterThan(0);
  });

  it("documents the combined limit enforced by the parser for mixed patches", () => {
    const request = { checkpointId: "cp", patch: { nodes: nodeOps(51), state: stateOps(50) } };
    expect(() => parseStudioForkRequest(request)).toThrow(/100 operations/);
    const components = document.components as { schemas: Record<string, StudioJsonSchema> };
    expect(components.schemas.StudioForkPatch?.description).toMatch(/100 operations (?:in )?total/i);
  });

  it("describes reducer contributions without implying state-only forks reroute", () => {
    const paths = document.paths as Record<string, { post: { summary: string } }>;
    const summary = paths["/studio/v1/runs/{runId}/fork"]!.post.summary;
    expect(summary).toMatch(/reducer/i);
    expect(summary).toMatch(/state-only[^.]*without rerouting/i);
  });
});
