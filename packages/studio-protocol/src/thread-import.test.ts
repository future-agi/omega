// importThread (POST /studio/v1/threads/import, omega dev only): the request parser, its JSON Schema in each published
// form, the limits, the module's registration and the client method. Every new export is reached through the
// namespace so a missing one fails its own test by name.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as protocol from "./index.js";
import * as client from "./client/index.js";
import { STUDIO_OPENAPI_MODULES } from "./conformance/openapi-modules.js";
import { validateStudioJsonSchema, type StudioJsonSchema } from "./conformance/json-schema.js";
import { studioOpenApiDocument } from "./conformance/openapi.js";

const api = protocol as unknown as Record<string, unknown>;
function parse(value: unknown): unknown {
  const parser = api["parseStudioThreadImportRequest"];
  expect(parser, "public import parser").toBeTypeOf("function");
  return (parser as (value: unknown) => unknown)(value);
}
function refusal(value: unknown): unknown {
  try { parse(value); } catch (error) { return error; }
  throw new Error("accepted a malformed import request");
}

const checkpoint = (id: string, superstep = 0, phase = "after_superstep") => ({
  id, phase, superstep, createdAt: "2026-11-19T10:00:00.000Z", completedNodeIds: superstep < 0 ? [] : ["route"], scheduledNodeIds: [],
  matchedEdgeIds: [], nextNodeIds: ["final"], state: { answer: id }
});
const initial = () => ({ ...checkpoint("cp-initial", -1), completedNodeIds: [], nextNodeIds: ["route"] });
const body = (runs: unknown = [{ runId: "run-1", checkpoints: [initial(), checkpoint("cp-1"), checkpoint("cp-2", 1, "finished")] }]) => ({
  entryId: "router", name: "From the deployment", source: { url: "https://agents.example.com", threadId: "thread-remote" }, runs
});
const runs = (count: number, each = 1) => Array.from({ length: count }, (_, i) => ({
  runId: `run-${i}`, checkpoints: Array.from({ length: each }, (_, j) => checkpoint(`cp-${i}-${j}`, j))
}));

describe("parseStudioThreadImportRequest", () => {
  it("accepts a whole thread and gives back the runs and checkpoints as sent, oldest first", () => {
    const request = body();
    expect(parse(structuredClone(request))).toEqual(request);
    const { name: _name, ...unnamed } = request;
    expect(parse(unnamed)).toEqual(unnamed);
    expect(parse({ ...request, source: { url: "http://127.0.0.1:4190", threadId: "t" } })).toMatchObject({ source: { url: "http://127.0.0.1:4190" } });
  });

  it.each([
    ["not an object", null, undefined],
    ["an unknown field", { ...body(), extra: true }, "extra"],
    ["no entry", { ...body(), entryId: undefined }, "entryId"],
    ["an empty entry", { ...body(), entryId: "" }, "entryId"],
    ["a too long name", { ...body(), name: "n".repeat(201) }, "name"],
    ["a blank name", { ...body(), name: "  " }, "name"],
    ["no source", { ...body(), source: undefined }, "source"],
    ["a source with an extra field", { ...body(), source: { url: "https://a.example", threadId: "t", token: "x" } }, "source.token"],
    ["a source url with a path", { ...body(), source: { url: "https://a.example/studio", threadId: "t" } }, "source.url"],
    ["a source url that is not http", { ...body(), source: { url: "ftp://a.example", threadId: "t" } }, "source.url"],
    ["a source url that is not a url", { ...body(), source: { url: "a.example", threadId: "t" } }, "source.url"],
    ["a too long source url", { ...body(), source: { url: `https://${"a".repeat(2050)}.example`, threadId: "t" } }, "source.url"],
    ["no source thread", { ...body(), source: { url: "https://a.example" } }, "source.threadId"],
    ["no runs", body([]), "runs"],
    ["runs that are not a list", body({}), "runs"],
    ["a run that is not an object", body([1]), "runs[0]"],
    ["a run with an extra field", body([{ runId: "r", checkpoints: [checkpoint("a")], steps: [] }]), "runs[0].steps"],
    ["a run without an id", body([{ checkpoints: [checkpoint("a")] }]), "runs[0].runId"],
    ["one run twice", body([{ runId: "r", checkpoints: [checkpoint("a")] }, { runId: "r", checkpoints: [checkpoint("b")] }]), "runs[1].runId"],
    ["a run without checkpoints", body([{ runId: "r", checkpoints: [] }]), "runs[0].checkpoints"],
    ["a checkpoint with a bad phase", body([{ runId: "r", checkpoints: [checkpoint("a"), checkpoint("b", 1, "done")] }]), "runs[0].checkpoints[1]"],
    ["a checkpoint with an extra field", body([{ runId: "r", checkpoints: [{ ...checkpoint("a"), note: 1 }] }]), "runs[0].checkpoints[0]"],
    ["a checkpoint that is not an object", body([{ runId: "r", checkpoints: [checkpoint("a")] }, { runId: "s", checkpoints: ["cp"] }]), "runs[1].checkpoints[0]"],
    ["a superstep -1 checkpoint with work", body([{ runId: "r", checkpoints: [{ ...checkpoint("a", -1), completedNodeIds: ["x"] }] }]), "runs[0].checkpoints[0]"],
    ["fields only on the prototype", Object.create(body()), "entryId"]
  ])("refuses %s with invalid_request naming the field", (_label, value, field) => {
    expect(refusal(value)).toMatchObject({ code: "invalid_request", status: 400, ...(field === undefined ? {} : { details: { field } }) });
  });

  it("takes 100 runs, 200 checkpoints in a run and 1000 in all, and refuses one more of each", () => {
    expect(api["STUDIO_THREAD_IMPORT_MAX_BYTES"]).toBe(2_000_000);
    expect([api["STUDIO_THREAD_IMPORT_MAX_RUNS"], api["STUDIO_THREAD_IMPORT_MAX_RUN_CHECKPOINTS"], api["STUDIO_THREAD_IMPORT_MAX_CHECKPOINTS"]])
      .toEqual([100, 200, 1000]);
    expect(parse(body(runs(100)))).toBeDefined();
    expect(parse(body(runs(1, 200)))).toBeDefined();
    expect(parse(body(runs(5, 200)))).toBeDefined();
    expect(refusal(body(runs(101)))).toMatchObject({ code: "invalid_request", details: { field: "runs" } });
    expect(refusal(body(runs(1, 201)))).toMatchObject({ code: "invalid_request", details: { field: "runs[0].checkpoints" } });
    expect(refusal(body([...runs(5, 200), { runId: "one-more", checkpoints: [checkpoint("x")] }])))
      .toMatchObject({ code: "invalid_request", details: { field: "runs[5].checkpoints" } });
  });
});

const fragmentOf = (name: string) => JSON.parse(readFileSync(new URL(`../openapi/fragments/${name}.json`, import.meta.url), "utf8")) as
  { paths: unknown; schemas: Record<string, StudioJsonSchema> };
const published = JSON.parse(readFileSync(new URL("../openapi/studio-v1.openapi.json", import.meta.url), "utf8")) as StudioJsonSchema;

describe.each([
  ["conformance components", () => studioOpenApiDocument() as unknown as StudioJsonSchema],
  ["published fragment", () => ({ components: { schemas: { ...fragmentOf("runs").schemas, ...fragmentOf("thread-import").schemas } } }) as StudioJsonSchema],
  ["published OpenAPI", () => published]
] as const)("thread import schema: %s", (_name, document) => {
  const valid = (value: unknown) => validateStudioJsonSchema({ $ref: "#/components/schemas/StudioThreadImportRequest" }, value, document());
  it.each([
    ["a whole thread", body()],
    ["100 runs", body(runs(100))],
    ["200 checkpoints in a run", body(runs(1, 200))]
  ])("accepts %s in parser and schema", (_label, value) => {
    expect(parse(value)).toBeDefined();
    expect(valid(value)).toEqual([]);
  });
  it.each([
    ["an unknown field", { ...body(), extra: true }],
    ["no runs", body([])],
    ["101 runs", body(runs(101))],
    ["201 checkpoints in a run", body(runs(1, 201))],
    ["a source url with a path", { ...body(), source: { url: "https://a.example/studio", threadId: "t" } }],
    ["a too long name", { ...body(), name: "n".repeat(201) }],
    ["a checkpoint with a bad phase", body([{ runId: "r", checkpoints: [checkpoint("b", 1, "done")] }])],
    ["a run with an extra field", body([{ runId: "r", checkpoints: [checkpoint("a")], steps: [] }])]
  ])("refuses %s in parser and schema", (_label, value) => {
    expect(refusal(value)).toMatchObject({ code: "invalid_request" });
    expect(valid(value)).not.toEqual([]);
  });
});

describe("importThread operation", () => {
  it("is registered as the thread-import module: POST /studio/v1/threads/import, tag Threads, answering a StudioThread", () => {
    const module = STUDIO_OPENAPI_MODULES.find((item) => item.name === "thread-import");
    expect(module, "thread-import module").toMatchObject({ place: "after-meta" });
    expect(module!.operations).toContainEqual(expect.objectContaining({
      operationId: "importThread", method: "post", path: "/studio/v1/threads/import", tag: "Threads", requestBody: "StudioThreadImportRequest"
    }));
    expect(module!.operations[0]!.responses[201]).toMatchObject({ body: "StudioThread" });
    expect(Object.keys(module!.schemas)).toEqual(["StudioThreadImportRequest"]);
  });

  it("is offered by omega serve: unmarked, with its body and answers, and no omega dev in it", () => {
    const serve = studioOpenApiDocument({ mode: "serve" }) as { paths: Record<string, Record<string, Record<string, unknown>>> };
    const operation = serve.paths["/studio/v1/threads/import"]?.post;
    expect(operation, "serve operation").toMatchObject({ operationId: "importThread" });
    expect(Object.hasOwn(operation!, "x-omega-serve-refused")).toBe(false);
    expect(String(operation!.summary)).not.toMatch(/^Refused by omega serve/);
    expect(operation!.requestBody).toBeDefined();
    expect(Object.keys(operation!.responses as object)).toContain("201");
    expect(JSON.stringify(operation)).not.toMatch(/omega dev/i);
    const dev = studioOpenApiDocument() as { paths: Record<string, Record<string, Record<string, unknown>>> };
    expect(dev.paths["/studio/v1/threads/import"]?.post?.["x-omega-serve-refused"]).toBeUndefined();
  });

  it("the client's importThread POSTs the request to /studio/v1/threads/import and answers the new thread", async () => {
    const sent: { url: string; method: string | undefined; body: unknown }[] = [];
    const thread = { id: "thread-local", name: "From the deployment", entryId: "router" };
    const studio = new client.StudioClient({
      baseUrl: "http://127.0.0.1:4190", token: "A".repeat(43), fetch: async (input, init) => {
        sent.push({ url: String(input), method: init?.method, body: JSON.parse(String(init?.body)) });
        return new Response(JSON.stringify(thread), { status: 201, headers: { "content-type": "application/json" } });
      }
    });
    const method = (studio as unknown as Record<string, unknown>)["importThread"];
    expect(method, "client importThread").toBeTypeOf("function");
    const answer = await (method as (request: unknown) => Promise<unknown>).call(studio, body());
    expect(answer).toEqual(thread);
    expect(sent).toEqual([{ url: "http://127.0.0.1:4190/studio/v1/threads/import", method: "POST", body: body() }]);
    expect((client as unknown as Record<string, unknown>)["STUDIO_THREAD_IMPORT_MAX_BYTES"]).toBe(2_000_000);
  });
});
