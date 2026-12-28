// Experiment controls (concurrency, repetitions, a split filter), a row's split, and bulk dataset rows: the request
// shapes, the bulk parsers (JSONL and CSV, all or nothing, errors by line and reason, never the value), and their place
// in the OpenAPI table.
import { describe, expect, it } from "vitest";
import * as datasets from "./dataset.js";
import { StudioProtocolError } from "./errors.js";
import { parseStudioExperimentCreate } from "./experiment.js";
import { STUDIO_OPERATIONS, studioOpenApiDocument } from "./conformance/openapi.js";

function refusal(parse: () => unknown): StudioProtocolError {
  try { parse(); } catch (error) { return error as StudioProtocolError; }
  throw new Error("expected a refusal");
}
const base = { dataset: "lanes", entry: "router" };
const bulk = (text: string, format: "jsonl" | "csv") => (datasets as unknown as Record<string, (text: string, format: string) => unknown>).parseStudioDatasetBulk!(text, format);

describe("Experiment request controls", () => {
  it("accepts concurrency 1..16, repetitions 1..10 and a split, all optional", () => {
    expect(parseStudioExperimentCreate(base)).toEqual(base);
    expect(parseStudioExperimentCreate({ ...base, concurrency: 16, repetitions: 10, split: "test" })).toEqual({ ...base, concurrency: 16, repetitions: 10, split: "test" });
    expect(parseStudioExperimentCreate({ ...base, concurrency: 1, repetitions: 1 })).toEqual({ ...base, concurrency: 1, repetitions: 1 });
  });

  it("takes a pass mark above 0 and at most 1", () => {
    for (const passMark of [2 / 3, 1]) expect(parseStudioExperimentCreate({ ...base, passMark })).toEqual({ ...base, passMark });
    for (const passMark of [0, -1, 1.01, "0.5", null]) {
      const error = refusal(() => parseStudioExperimentCreate({ ...base, passMark }));
      expect([error.status, error.details?.field], String(passMark)).toEqual([400, "passMark"]);
    }
  });

  it("refuses a control out of range, not a whole number, or a split that is not a split name, naming the field", () => {
    expect(parseStudioExperimentCreate({ ...base, concurrency: 2, repetitions: 3, split: "dev" })).toMatchObject({ concurrency: 2, repetitions: 3, split: "dev" });
    for (const [field, value] of [["concurrency", 0], ["concurrency", 17], ["concurrency", 1.5], ["concurrency", "2"], ["repetitions", 0], ["repetitions", 11], ["repetitions", -1],
      ["split", ""], ["split", "a".repeat(65)], ["split", "has space"], ["split", 3], ["split", null]] as const) {
      const error = refusal(() => parseStudioExperimentCreate({ ...base, [field]: value }));
      expect([error.status, error.details?.field], `${field}=${String(value)}`).toEqual([400, field]);
    }
  });
});

describe("A dataset row's split", () => {
  it("is optional on a hand-written row and on a step row, and is a split name (1 to 64 of the feedback-key pattern)", () => {
    expect(datasets.parseStudioDatasetRowRequest({ input: 1, split: "train" })).toEqual({ input: 1, split: "train" });
    const step = { runId: "r", nodeId: "route" };
    expect(datasets.parseStudioDatasetRowRequest({ step, split: "dev" })).toEqual({ step, split: "dev" });
    expect(refusal(() => datasets.parseStudioDatasetRowRequest({ input: 1, split: "bad split" })).details).toEqual({ field: "split" });
    expect(refusal(() => datasets.parseStudioDatasetRowRequest({ input: 1, split: "" })).details).toEqual({ field: "split" });
  });

  it("is editable: an update may set it, or clear it with null, and a split alone is a change", () => {
    expect(datasets.parseStudioDatasetRowUpdate({ split: "test" })).toEqual({ split: "test" });
    expect(datasets.parseStudioDatasetRowUpdate({ split: null })).toEqual({ split: null });
    expect(refusal(() => datasets.parseStudioDatasetRowUpdate({ split: "no way" })).details).toEqual({ field: "split" });
  });

  it("is kept on a stored row and written on its line, and a row without one has none", () => {
    const row = datasets.parseStudioDatasetRow({ id: "a", input: 1, split: "train" }, 1, "d");
    expect(row.split).toBe("train");
    expect(JSON.parse(datasets.studioDatasetRowLine(row))).toMatchObject({ id: "a", split: "train" });
    const plain = datasets.parseStudioDatasetRow({ id: "b", input: 1 }, 2, "d");
    expect(Object.hasOwn(plain, "split")).toBe(false);
    expect(Object.hasOwn(JSON.parse(datasets.studioDatasetRowLine(plain)) as object, "split")).toBe(false);
  });
});

describe("Bulk rows: parsing", () => {
  it("reads JSONL, one row object per line, blank lines skipped, input required, output and split optional", () => {
    expect(bulk('{"input":{"q":1},"output":"a","split":"train"}\n\n{"input":"x"}\n', "jsonl")).toEqual([
      { input: { q: 1 }, output: "a", split: "train" }, { input: "x" }
    ]);
  });

  it("reads CSV with a header, input and reference columns as JSON cells, quoted cells with doubled quotes and line breaks", () => {
    const text = 'input,reference,split\r\n"{""q"":""a,b""}","""yes""",train\r\n"{""a"":1,\n""b"":2}",,\r\n';
    expect(bulk(text, "csv")).toEqual([{ input: { q: "a,b" }, output: "yes", split: "train" }, { input: { a: 1, b: 2 } }]);
  });

  it("is all or nothing: every bad line is listed with its line number and a reason, and never the value", () => {
    const secret = "sk-super-secret-value";
    const error = refusal(() => bulk(`{"input":1}\n{"input":"${secret}" oops\n{"output":2}\n[1]\n{"input":1,"id":"x"}\n`, "jsonl"));
    expect([error.status, error.code]).toEqual([422, "invalid_rows"]);
    const errors = (error.details as { errors: Array<{ line: number; reason: string }> }).errors;
    expect(errors.map((item) => item.line)).toEqual([2, 3, 4, 5]);
    expect(JSON.stringify(error.details) + error.message).not.toContain(secret);
    const csv = refusal(() => bulk(`input,split\nnot-json-${secret},train\n1,bad split\n`, "csv"));
    expect((csv.details as { errors: Array<{ line: number }> }).errors.map((item) => item.line)).toEqual([2, 3]);
    expect(JSON.stringify(csv.details) + csv.message).not.toContain(secret);
  });

  it("limits a request to 1..1000 rows", () => {
    expect(refusal(() => bulk("\n\n", "jsonl")).status).toBe(422);
    expect(refusal(() => bulk("input\n", "csv")).status).toBe(422);
    const thousand = Array.from({ length: 1000 }, (_, index) => JSON.stringify({ input: index })).join("\n");
    expect((bulk(thousand, "jsonl") as unknown[]).length).toBe(1000);
    expect(refusal(() => bulk(`${thousand}\n{"input":1000}`, "jsonl")).status).toBe(422);
  });

  it("a CSV needs an input column and takes no column it does not know", () => {
    expect(refusal(() => bulk("reference\n1\n", "csv")).status).toBe(422);
    expect(refusal(() => bulk("input,id\n1,a\n", "csv")).status).toBe(422);
  });
});

describe("The OpenAPI table", () => {
  it("declares the bulk dataset operation with text request types and keyed replay responses", () => {
    const operation = STUDIO_OPERATIONS.find((item) => item.operationId === "addDatasetRows");
    expect(operation).toMatchObject({ method: "post", path: "/studio/v1/datasets/{datasetName}/rows:bulk" });
    const document = studioOpenApiDocument() as { paths: Record<string, { post?: unknown }> };
    expect(document.paths["/studio/v1/datasets/{datasetName}/rows:bulk"]?.post).toMatchObject({
      parameters: expect.arrayContaining([expect.objectContaining({ name: "Idempotency-Key", in: "header" })]),
      requestBody: { content: { "application/x-ndjson": expect.any(Object), "text/csv": expect.any(Object) } },
      responses: {
        201: {
          description: expect.stringContaining("`replayed`"),
          headers: { "Idempotent-Replayed": { schema: { type: "string", const: "true" } } }
        },
        400: expect.any(Object),
        409: { description: expect.stringContaining("`idempotency_in_flight`") },
        413: expect.any(Object),
        422: { description: expect.stringContaining("`idempotency_conflict`") }
      }
    });
  });

  it("the experiment request and the dataset row schemas carry the new fields", () => {
    const schemas = (studioOpenApiDocument() as { components: { schemas: Record<string, { properties?: Record<string, unknown>; anyOf?: Array<{ properties?: Record<string, unknown> }> }> } }).components.schemas;
    expect(Object.keys(schemas.StudioExperimentCreateRequest!.properties ?? {})).toEqual(expect.arrayContaining(["concurrency", "repetitions", "split", "passMark"]));
    expect(Object.keys(schemas.StudioDatasetRow!.properties ?? {})).toContain("split");
    expect(Object.keys(schemas.StudioDatasetRowUpdate!.properties ?? {})).toContain("split");
  });
});
