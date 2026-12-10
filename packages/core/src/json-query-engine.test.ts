import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { scriptedModel } from "./testing/scripted-model.js";
import type { JsonValue, ModelRequest } from "./types.js";

// Loaded dynamically so that, before the module exists, each test fails by name.
const mod = (await import("./json-query-engine.js").catch(() => ({}))) as Partial<typeof import("./json-query-engine.js")>;
const createTableQuestionAnswerer = (...args: Parameters<typeof import("./json-query-engine.js").createTableQuestionAnswerer>) => mod.createTableQuestionAnswerer!(...args);
const createJsonQuestionAnswerer = (...args: Parameters<typeof import("./json-query-engine.js").createJsonQuestionAnswerer>) => mod.createJsonQuestionAnswerer!(...args);
const queryJsonPath = (...args: Parameters<typeof import("./json-query-engine.js").queryJsonPath>) => mod.queryJsonPath!(...args);
const runTablePlan = (...args: Parameters<typeof import("./json-query-engine.js").runTablePlan>) => mod.runTablePlan!(...args);
const JsonQueryError = mod.JsonQueryError ?? class MissingJsonQueryError extends Error {};

const CITIES = [
  { city: "Tokyo", country: "Japan", region: "Asia", people: 37_400_000, coastal: true },
  { city: "Delhi", country: "India", region: "Asia", people: 31_000_000, coastal: false },
  { city: "Lagos", country: "Nigeria", region: "Africa", people: 15_000_000, coastal: true }
];
const FIXTURE_VALUES = ["Tokyo", "Delhi", "Lagos", "Japan", "India", "Nigeria", "37400000"];

const STORE = {
  store: {
    book: [
      { title: "Alpha Title", price: 5, tags: ["x"] },
      { title: "Beta Title", price: 15 },
      { title: "Gamma Title", price: 25 }
    ],
    bicycle: { price: 19 }
  },
  "odd key": "odd value"
};

const textOf = (request: ModelRequest | undefined): string =>
  (request?.messages ?? []).map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");
const lastUser = (request: ModelRequest | undefined): string => {
  const message = [...(request?.messages ?? [])].reverse().find((candidate) => candidate.role === "user");
  return typeof message?.content === "string" ? message.content : "";
};

async function failure(work: Promise<unknown> | (() => unknown)): Promise<InstanceType<typeof JsonQueryError> & { code: string; refusal?: string; attempts: number }> {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (error) {
    expect(error).toBeInstanceOf(JsonQueryError);
    return error as never;
  }
  throw new Error("expected a JsonQueryError");
}

describe("createTableQuestionAnswerer", () => {
  it("a table question runs the model's plan and answers from the matching rows", async () => {
    const model = scriptedModel({
      turns: [
        { content: "```json\n{\"filter\": {\"op\": \"gt\", \"attribute\": \"people\", \"value\": 30000000}, \"select\": [\"city\"]}\n```", usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } },
        { content: "Tokyo and Delhi have more than 30 million people.", usage: { inputTokens: 50, outputTokens: 8, totalTokens: 58 } }
      ]
    });
    const qa = createTableQuestionAnswerer({ rows: CITIES, model, columnDescriptions: { people: "residents of the urban area" } });
    const result = await qa.ask("Which cities have more than 30 million people?");
    expect(result.columns).toEqual(["city"]);
    expect(result.rows).toEqual([["Tokyo"], ["Delhi"]]);
    expect(result.truncated).toBe(false);
    expect(result.plan).toEqual({ filter: { op: "gt", attribute: "people", value: 30000000 }, select: ["city"] });
    expect(result.answer).toBe("Tokyo and Delhi have more than 30 million people.");
    expect(result.attempts).toBe(1);
    expect(result.usage).toEqual({ inputTokens: 150, outputTokens: 18, totalTokens: 168 });
    const planPrompt = textOf(model.requests[0]);
    for (const part of ["city", "people", "(number)", "residents of the urban area", "Tokyo", "Which cities have more than 30 million people?"]) expect(planPrompt).toContain(part);
    expect(model.requests[0]?.tools ?? []).toEqual([]);
    const answerPrompt = textOf(model.requests[1]);
    expect(answerPrompt).toContain("Which cities have more than 30 million people?");
    expect(answerPrompt).toContain("Delhi");
  });

  it("a sortBy plan with limit 1 returns Tokyo as the most populous city", async () => {
    const model = scriptedModel({ turns: ["{\"sortBy\": [{\"column\": \"people\", \"order\": \"desc\"}], \"limit\": 1, \"select\": [\"city\"]}", "Tokyo."] });
    const result = await createTableQuestionAnswerer({ rows: CITIES, model }).ask("Which city is the most populous?");
    expect(result.rows).toEqual([["Tokyo"]]);
    const ascending = scriptedModel({ turns: ["{\"sortBy\": [{\"column\": \"people\", \"order\": \"asc\"}], \"limit\": 2}"] });
    const low = await createTableQuestionAnswerer({ rows: CITIES, model: ascending, answer: false }).ask("Which cities are smallest?");
    expect(low.columns).toEqual(["city", "country", "region", "people", "coastal"]);
    expect(low.rows.map((row) => row[0])).toEqual(["Lagos", "Delhi"]);
  });

  it("groupBy with count, sum and avg matches a hand-computed result", async () => {
    const plan = { groupBy: ["region"], aggregate: [{ op: "count", as: "n" }, { op: "sum", column: "people", as: "total" }, { op: "avg", column: "people", as: "mean" }], sortBy: [{ column: "total", order: "desc" }] };
    const model = scriptedModel({ turns: [JSON.stringify(plan)] });
    const result = await createTableQuestionAnswerer({ rows: CITIES, model, answer: false }).ask("Per region: how many cities, total people and the mean?");
    expect(result.columns).toEqual(["region", "n", "total", "mean"]);
    expect(result.rows).toEqual([["Asia", 2, 68_400_000, 34_200_000], ["Africa", 1, 15_000_000, 15_000_000]]);
    expect(runTablePlan(CITIES, { aggregate: [{ op: "count", as: "n" }, { op: "max", column: "city", as: "last" }, { op: "min", column: "people", as: "least" }] })).toEqual({
      columns: ["n", "last", "least"], rows: [[3, "Tokyo", 15_000_000]]
    });
  });

  it("filters with in, contains, and, or and not, and counts a column's non-null values", () => {
    const rows = [...CITIES, { city: "Oslo", country: "Norway", region: "Europe", people: null, coastal: true }];
    const run = (filter: unknown) => runTablePlan(rows, { filter, select: ["city"] } as never).rows.flat();
    expect(run({ op: "in", attribute: "region", value: ["Africa", "Europe"] })).toEqual(["Lagos", "Oslo"]);
    expect(run({ op: "contains", attribute: "country", value: "ndi" })).toEqual(["Delhi"]);
    expect(run({ op: "contains", attribute: "country", value: "ap" })).toEqual(["Tokyo"]);
    expect(run({ op: "and", args: [{ op: "eq", attribute: "coastal", value: true }, { op: "not", arg: { op: "eq", attribute: "region", value: "Asia" } }] })).toEqual(["Lagos", "Oslo"]);
    expect(run({ op: "or", args: [{ op: "lt", attribute: "people", value: 20_000_000 }, { op: "eq", attribute: "city", value: "Delhi" }] })).toEqual(["Delhi", "Lagos"]);
    expect(run({ op: "ne", attribute: "region", value: "Asia" })).toEqual(["Lagos", "Oslo"]);
    expect(runTablePlan(rows, { aggregate: [{ op: "count", column: "people", as: "known" }] }).rows).toEqual([[3]]);
    expect(runTablePlan(rows, { sortBy: [{ column: "people", order: "asc" }], select: ["city"] }).rows.flat()).toEqual(["Lagos", "Delhi", "Tokyo", "Oslo"]);
  });

  it("a plan naming an unknown column is refused as invalid_plan and the retry prompt carries only the refusal code", async () => {
    const bad = "{\"filter\": {\"op\": \"eq\", \"attribute\": \"mayor\", \"value\": \"Ada\"}}";
    const model = scriptedModel({ turns: [bad, "{\"filter\": {\"op\": \"eq\", \"attribute\": \"city\", \"value\": \"Lagos\"}, \"select\": [\"people\"]}", "15 million."] });
    const result = await createTableQuestionAnswerer({ rows: CITIES, model }).ask("How many people live in Lagos?");
    expect(result.attempts).toBe(2);
    expect(result.rows).toEqual([[15_000_000]]);
    const retry = model.requests[1]!;
    const feedback = lastUser(retry);
    expect(feedback).toContain("refusal: unknown_column");
    for (const value of FIXTURE_VALUES.slice(0, 3)) expect(feedback).not.toContain(value);
    expect(textOf(retry)).toContain(bad);

    const once = scriptedModel({ turns: [bad] });
    const single = await failure(createTableQuestionAnswerer({ rows: CITIES, model: once, maxAttempts: 1 }).ask("Who is the mayor?"));
    expect(single.code).toBe("invalid_plan");
    expect(single.refusal).toBe("unknown_column");
    expect(single.attempts).toBe(1);
    const twice = scriptedModel({ turns: [bad, bad] });
    const exhausted = await failure(createTableQuestionAnswerer({ rows: CITIES, model: twice }).ask("Who is the mayor?"));
    expect(exhausted.code).toBe("attempts_exhausted");
    expect(exhausted.refusal).toBe("unknown_column");
    expect(exhausted.attempts).toBe(2);
    for (const text of [single.message, exhausted.message]) {
      for (const value of ["mayor", "Ada", "Who is the mayor?", ...FIXTURE_VALUES]) expect(text).not.toContain(value);
    }
  });

  it("a plan with an unknown field, a non-JSON reply or a filter nested too deep is refused before it runs", async () => {
    let deep: unknown = { op: "eq", attribute: "city", value: "Tokyo" };
    for (let level = 0; level < 9; level += 1) deep = { op: "not", arg: deep };
    const cases: [string, string][] = [
      ["{\"where\": \"city = 'Tokyo'\"}", "unknown_field"],
      ["{\"filter\": {\"op\": \"eq\", \"attribute\": \"city\", \"value\": \"Tokyo\", \"extra\": 1}}", "unknown_field"],
      ["I think the answer is Tokyo.", "not_json"],
      ["[1, 2]", "not_json"],
      [JSON.stringify({ filter: deep }), "too_deep"],
      ["{\"filter\": {\"op\": \"gt\", \"attribute\": \"city\", \"value\": 5}}", "bad_type"],
      ["{\"filter\": {\"op\": \"gt\", \"attribute\": \"coastal\", \"value\": true}}", "bad_type"],
      ["{\"sortBy\": [{\"column\": \"people\", \"order\": \"up\"}]}", "bad_type"],
      ["{\"aggregate\": [{\"op\": \"sum\", \"column\": \"city\", \"as\": \"x\"}]}", "bad_type"],
      ["{\"limit\": 0}", "bad_limit"],
      ["{\"limit\": 51}", "bad_limit"],
      ["{\"limit\": \"3\"}", "bad_limit"],
      [`{"select": ["city"], "pad": "${"x".repeat(8_100)}"}`, "too_long"]
    ];
    for (const [reply, refusal] of cases) {
      const model = scriptedModel({ turns: [reply] });
      const error = await failure(createTableQuestionAnswerer({ rows: CITIES, model, maxAttempts: 1, answer: false }).ask("anything"));
      expect(`${refusal}: ${error.code}`).toBe(`${refusal}: invalid_plan`);
      expect(error.refusal).toBe(refusal);
      expect(model.requests).toHaveLength(1);
    }
  });

  it("plans are data only: the module source has no eval, Function or vm, and __proto__ or constructor match only own keys", () => {
    const source = readFileSync(new URL("./json-query-engine.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/\beval\s*\(/);
    expect(source).not.toMatch(/\bnew\s+Function\b|\bFunction\s*\(/);
    expect(source).not.toMatch(/node:vm|from\s+["']vm["']/);
    expect(queryJsonPath({ a: 1 }, "$.constructor").matches).toEqual([]);
    expect(queryJsonPath({ a: 1 }, "$['__proto__']").matches).toEqual([]);
    expect(queryJsonPath([1], "$..constructor").matches).toEqual([]);
    expect(queryJsonPath(JSON.parse("{\"__proto__\": {\"x\": 1}}") as JsonValue, "$['__proto__'].x").matches).toEqual([1]);
    for (const attribute of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      const error = (() => { try { runTablePlan(CITIES, { filter: { op: "eq", attribute, value: "x" } }); } catch (caught) { return caught as { refusal?: string }; } return undefined; })();
      expect(error?.refusal).toBe("unknown_column");
    }
    expect(() => runTablePlan(CITIES, { select: ["__proto__"] })).toThrow(JsonQueryError);
    const polluted = JSON.parse("{\"__proto__\": 7, \"city\": \"Tokyo\"}") as Record<string, JsonValue>;
    expect(runTablePlan([polluted], { select: ["__proto__", "city"] })).toEqual({ columns: ["__proto__", "city"], rows: [[7, "Tokyo"]] });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("answer false returns the plan and the result without a second model call", async () => {
    const model = scriptedModel({ turns: ["{\"limit\": 1}"] });
    const result = await createTableQuestionAnswerer({ rows: CITIES, model, answer: false }).ask("Show a city.");
    expect(model.requests).toHaveLength(1);
    expect(result.rows).toEqual([["Tokyo", "Japan", "Asia", 37_400_000, true]]);
    expect("answer" in result).toBe(false);
    const jsonModel = scriptedModel({ turns: ["{\"path\": \"$.store.bicycle.price\"}"] });
    const json = await createJsonQuestionAnswerer({ value: STORE, model: jsonModel, answer: false }).ask("What does the bicycle cost?");
    expect(jsonModel.requests).toHaveLength(1);
    expect(json.matches).toEqual([19]);
    expect("answer" in json).toBe(false);
  });

  it("truncates to maxRows and shows the model at most 20000 characters of the result", async () => {
    const rows = Array.from({ length: 2_000 }, (_unused, index) => ({ id: index, note: "n".repeat(40) }));
    const model = scriptedModel({ turns: ["{}", "ok"] });
    const result = await createTableQuestionAnswerer({ rows, model, maxRows: 1_000 }).ask("List everything.");
    expect(result.truncated).toBe(true);
    expect(result.rows).toHaveLength(1_000);
    expect(textOf(model.requests[1]).length).toBeLessThan(20_700);
    expect(textOf(model.requests[1])).toContain("More rows exist");
  });
});

describe("queryJsonPath and createJsonQuestionAnswerer", () => {
  it("queryJsonPath supports child, bracket, index, wildcard, slice, descendant and filter steps", () => {
    const run = (path: string): JsonValue[] => queryJsonPath(STORE, path).matches;
    expect(run("$")).toEqual([STORE]);
    expect(run("$.store.bicycle.price")).toEqual([19]);
    expect(run("$['store']['bicycle']['price']")).toEqual([19]);
    expect(run("$[\"odd key\"]")).toEqual(["odd value"]);
    expect(run("$.store.book[0].title")).toEqual(["Alpha Title"]);
    expect(run("$.store.book[-1].title")).toEqual(["Gamma Title"]);
    expect(run("$.store.book[9]")).toEqual([]);
    expect(run("$.store.book[*].title")).toEqual(["Alpha Title", "Beta Title", "Gamma Title"]);
    expect(run("$.store.book.*.price")).toEqual([5, 15, 25]);
    expect(run("$.store.book[0:2].title")).toEqual(["Alpha Title", "Beta Title"]);
    expect(run("$.store.book[1:].title")).toEqual(["Beta Title", "Gamma Title"]);
    expect(run("$.store.book[:-1].title")).toEqual(["Alpha Title", "Beta Title"]);
    expect(run("$..price")).toEqual([5, 15, 25, 19]);
    expect(run("$..tags[0]")).toEqual(["x"]);
    expect(run("$.store.book[?@.price < 20].title")).toEqual(["Alpha Title", "Beta Title"]);
    expect(run("$.store.book[?@.price >= 15].title")).toEqual(["Beta Title", "Gamma Title"]);
    expect(run("$.store.book[?@.title == 'Gamma Title'].price")).toEqual([25]);
    expect(run("$.store.book[?@.title != 'Gamma Title'].price")).toEqual([5, 15]);
    expect(run("$.store.book[?@.price == 15].title")).toEqual(["Beta Title"]);
    expect(run("$.store.book.title")).toEqual([]);
    expect(run("$.nothing.here")).toEqual([]);
  });

  it("a JSON question answers a nested lookup through the model's JSONPath", async () => {
    const model = scriptedModel({
      turns: [{ content: "{\"path\": \"$.store.book[1].title\"}", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } }, { content: "The second book is Beta Title.", usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } }]
    });
    const qa = createJsonQuestionAnswerer({ value: STORE, model });
    const result = await qa.ask("What is the second book called?");
    expect(result.path).toBe("$.store.book[1].title");
    expect(result.matches).toEqual(["Beta Title"]);
    expect(result.truncated).toBe(false);
    expect(result.answer).toBe("The second book is Beta Title.");
    expect(result.attempts).toBe(1);
    expect(result.usage).toEqual({ inputTokens: 15, outputTokens: 7, totalTokens: 22 });
    const planPrompt = textOf(model.requests[0]);
    for (const part of ["store", "book", "price", "title", "What is the second book called?"]) expect(planPrompt).toContain(part);
    for (const value of ["Alpha Title", "Beta Title", "odd value"]) expect(planPrompt).not.toContain(value);
    expect(textOf(model.requests[1])).toContain("Beta Title");
    const described = scriptedModel({ turns: ["{\"path\": \"$.store.bicycle\"}"] });
    await createJsonQuestionAnswerer({ value: STORE, model: described, schema: { store: "books and one bicycle with a price" }, answer: false }).ask("Which bicycle?");
    expect(textOf(described.requests[0])).toContain("books and one bicycle with a price");
    const wrongKey = scriptedModel({ turns: ["{\"query\": \"$.store\"}"] });
    expect((await failure(createJsonQuestionAnswerer({ value: STORE, model: wrongKey, maxAttempts: 1 }).ask("anything"))).refusal).toBe("unknown_field");
    const wrongType = scriptedModel({ turns: ["{\"path\": 5}"] });
    expect((await failure(createJsonQuestionAnswerer({ value: STORE, model: wrongType, maxAttempts: 1 }).ask("anything"))).refusal).toBe("bad_type");
  });

  it("a malformed or over-long JSONPath is invalid_plan, and matches past maxMatches set truncated", async () => {
    for (const path of ["store.book", "$.store[", "$..", "$[?@.price ~ 1]", "$[0:1:2]", "$.store.book[?price < 3]", "$['open", "$.a b"]) {
      const error = await failure(() => queryJsonPath(STORE, path));
      expect(error.code).toBe("invalid_plan");
      expect(error.refusal).toBe("bad_path");
      expect(error.message).not.toContain(path);
    }
    const long = `$.${"a".repeat(600)}`;
    const tooLong = await failure(() => queryJsonPath(STORE, long));
    expect(tooLong.code).toBe("invalid_plan");
    expect(tooLong.refusal).toBe("too_long");
    expect(tooLong.message).not.toContain("aaaa");
    const model = scriptedModel({ turns: [JSON.stringify({ path: long })] });
    const viaAsk = await failure(createJsonQuestionAnswerer({ value: STORE, model, maxAttempts: 1 }).ask("anything"));
    expect(viaAsk.code).toBe("invalid_plan");
    expect(viaAsk.message).not.toContain("aaaa");
    const wide = { items: [1, 2, 3, 4, 5] };
    expect(queryJsonPath(wide, "$.items[*]", { maxMatches: 2 })).toEqual({ matches: [1, 2], truncated: true });
    expect(queryJsonPath(wide, "$.items[*]", { maxMatches: 5 }).truncated).toBe(false);
    const capped = scriptedModel({ turns: ["{\"path\": \"$.items[*]\"}"] });
    const result = await createJsonQuestionAnswerer({ value: wide, model: capped, maxMatches: 2, answer: false }).ask("List the items.");
    expect(result.matches).toEqual([1, 2]);
    expect(result.truncated).toBe(true);
  });
});

describe("limits, options and cancellation", () => {
  it("inputs over the row, column, node or depth limits are refused as too_large at creation", async () => {
    const model = scriptedModel({ turns: ["unused"] });
    const tooLarge = async (make: () => unknown) => expect((await failure(async () => make())).code).toBe("too_large");
    await tooLarge(() => createTableQuestionAnswerer({ rows: Array.from({ length: 100_001 }, () => ({})), model }));
    await tooLarge(() => createTableQuestionAnswerer({ rows: [Object.fromEntries(Array.from({ length: 257 }, (_unused, index) => [`c${index}`, index]))], model }));
    await tooLarge(() => createJsonQuestionAnswerer({ value: Array.from({ length: 200_001 }, (_unused, index) => index), model }));
    let nested: JsonValue = 1;
    for (let level = 0; level < 70; level += 1) nested = [nested];
    await tooLarge(() => createJsonQuestionAnswerer({ value: nested, model }));
    await tooLarge(() => createJsonQuestionAnswerer({ value: { a: 1 }, schema: nested, model }));
    await tooLarge(() => runTablePlan(Array.from({ length: 100_001 }, () => ({})), {}));
    expect(() => createTableQuestionAnswerer({ rows: Array.from({ length: 100_000 }, () => ({})), model })).not.toThrow();
    expect(() => createTableQuestionAnswerer({ rows: [Object.fromEntries(Array.from({ length: 256 }, (_unused, index) => [`c${index}`, index]))], model })).not.toThrow();
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    for (const bad of [cyclic, { a: Number.NaN }, { a: Number.POSITIVE_INFINITY }, { a: () => 1 }, { a: undefined }, { a: new Date(0) }, { a: 10n }]) {
      expect(() => createJsonQuestionAnswerer({ value: bad as never, model })).toThrow(TypeError);
    }
    expect(() => createTableQuestionAnswerer({ rows: [1] as never, model })).toThrow(TypeError);
    expect(() => createTableQuestionAnswerer({ rows: "no" as never, model })).toThrow(TypeError);
  });

  it("refuses a boolean option that is not true or false, and out-of-range numbers, without naming the value", () => {
    const model = scriptedModel({ turns: ["unused"] });
    const rows = CITIES;
    const bad: [() => unknown, string, unknown][] = [
      [() => createTableQuestionAnswerer({ rows, model, answer: "yes-made-up" as never }), "answer", "yes-made-up"],
      [() => createTableQuestionAnswerer({ rows, model, answer: 1 as never }), "answer", "1"],
      [() => createTableQuestionAnswerer({ rows, model, maxAttempts: 9876 }), "maxAttempts", "9876"],
      [() => createTableQuestionAnswerer({ rows, model, maxAttempts: 0 }), "maxAttempts", "0"],
      [() => createTableQuestionAnswerer({ rows, model, maxRows: 54321 }), "maxRows", "54321"],
      [() => createTableQuestionAnswerer({ rows, model, maxRows: 1.5 }), "maxRows", "1.5"],
      [() => createTableQuestionAnswerer({ rows, model, sampleRows: 4242 }), "sampleRows", "4242"],
      [() => createJsonQuestionAnswerer({ value: STORE, model, maxMatches: 67890 }), "maxMatches", "67890"],
      [() => createJsonQuestionAnswerer({ value: STORE, model, answer: "secret-made-up" as never }), "answer", "secret-made-up"],
      [() => queryJsonPath(STORE, "$", { maxMatches: 13579 }), "maxMatches", "13579"],
      [() => createTableQuestionAnswerer({ rows, model: {} as never }), "model", ""],
      [() => createTableQuestionAnswerer({ rows, model, columnDescriptions: { city: 5 } as never }), "columnDescriptions", ""]
    ];
    for (const [make, name, value] of bad) {
      let thrown: unknown;
      try { make(); } catch (error) { thrown = error; }
      expect(thrown, name).toBeInstanceOf(Error);
      expect([TypeError, RangeError].some((type) => thrown instanceof type)).toBe(true);
      expect((thrown as Error).message).toContain(name);
      if (value !== "") expect((thrown as Error).message).not.toContain(value as string);
    }
    expect(createTableQuestionAnswerer({ rows, model, answer: false, maxAttempts: 5, maxRows: 1_000, sampleRows: 0 })).toBeDefined();
    const holder = Object.prototype as unknown as { answer?: unknown };
    holder.answer = "polluted";
    try { expect(() => createTableQuestionAnswerer({ rows, model })).not.toThrow(); } finally { delete holder.answer; }
  });

  it("an aborted signal rejects with aborted before the next model call", async () => {
    const model = scriptedModel({ turns: ["{}", "never reached"] });
    const qa = createTableQuestionAnswerer({ rows: CITIES, model });
    const early = new AbortController();
    early.abort();
    const before = await failure(qa.ask("Which?", { signal: early.signal }));
    expect(before.code).toBe("aborted");
    expect(model.requests).toHaveLength(0);
    const later = new AbortController();
    const second = scriptedModel({ turns: [() => { later.abort(); return "{}"; }, "not asked"] });
    const during = await failure(createTableQuestionAnswerer({ rows: CITIES, model: second }).ask("Which?", { signal: later.signal }));
    expect(during.code).toBe("aborted");
    expect(second.requests).toHaveLength(1);
    expect(during.message).not.toContain("Which?");
    const third = new AbortController();
    const retrying = scriptedModel({ turns: [() => { third.abort(); return "not json"; }, "{}"] });
    const between = await failure(createJsonQuestionAnswerer({ value: STORE, model: retrying }).ask("Which?", { signal: third.signal }));
    expect(between.code).toBe("aborted");
    expect(retrying.requests).toHaveLength(1);
  });

  it("createJsonQuestionAnswerer, createTableQuestionAnswerer and JsonQueryError are exported from the package root", async () => {
    const root: Record<string, unknown> = { ...(await import("./index.js")) };
    for (const name of ["createJsonQuestionAnswerer", "createTableQuestionAnswerer", "JsonQueryError", "queryJsonPath", "runTablePlan"]) expect(typeof root[name], name).toBe("function");
    expect(typeof (root.JSON_QUERY_LIMITS as { maxRows?: number } | undefined)?.maxRows).toBe("number");
  }, 60_000);
});

describe("review fixes", () => {
  it("a single match or row over 20000 characters is cut in the answer prompt, not shown as an empty list", async () => {
    const big = "x".repeat(30_000);
    const jsonModel = scriptedModel({ turns: ["{\"path\": \"$.big\"}", "ok"] });
    const json = await createJsonQuestionAnswerer({ value: { big }, model: jsonModel }).ask("What is big?");
    expect(json.matches).toEqual([big]);
    const jsonPrompt = textOf(jsonModel.requests[1]);
    expect(jsonPrompt).not.toContain("Matches: []");
    expect(jsonPrompt).toContain("x".repeat(1_000));
    expect(jsonPrompt).toContain("More matches exist");
    expect(jsonPrompt.length).toBeLessThan(20_700);
    const tableModel = scriptedModel({ turns: ["{}", "ok"] });
    const table = await createTableQuestionAnswerer({ rows: [{ note: "y".repeat(30_000) }], model: tableModel, sampleRows: 0 }).ask("Show the note.");
    expect(table.rows).toHaveLength(1);
    const tablePrompt = textOf(tableModel.requests[1]);
    expect(tablePrompt).not.toContain("Rows: []");
    expect(tablePrompt).toContain("y".repeat(1_000));
    expect(tablePrompt).toContain("More rows exist");
    expect(tablePrompt.length).toBeLessThan(20_700);
  });

  it("answer: null is refused with a TypeError naming the factory, before any model call", () => {
    const model = scriptedModel({ turns: ["unused"] });
    expect(() => createTableQuestionAnswerer({ rows: CITIES, model, answer: null as never })).toThrow(new TypeError("createTableQuestionAnswerer: answer must be true or false."));
    expect(() => createJsonQuestionAnswerer({ value: STORE, model, answer: null as never })).toThrow(new TypeError("createJsonQuestionAnswerer: answer must be true or false."));
    expect(model.requests).toHaveLength(0);
  });

  it("modelId: null is refused instead of falling back to the provider id", () => {
    const model = scriptedModel({ turns: ["unused"] });
    expect(() => createTableQuestionAnswerer({ rows: CITIES, model, modelId: null as never })).toThrow(TypeError);
    expect(() => createJsonQuestionAnswerer({ value: STORE, model, modelId: null as never })).toThrow(/modelId/);
  });

  it("the table plan prompt states the 16-entry list cap and the 100-value cap of in", async () => {
    const model = scriptedModel({ turns: ["{}"] });
    await createTableQuestionAnswerer({ rows: CITIES, model, answer: false }).ask("Show the cities.");
    const prompt = textOf(model.requests[0]);
    expect(prompt).toContain("at most 16 entries");
    expect(prompt).toContain("at most 100");
  });

  it("a filter branch is chosen from its op, so an args field on Object.prototype does not change the rows", () => {
    const holder = Object.prototype as unknown as { args?: unknown };
    holder.args = [];
    try {
      expect(runTablePlan(CITIES, { filter: { op: "eq", attribute: "city", value: "Tokyo" }, select: ["city"] }).rows).toEqual([["Tokyo"]]);
    } finally {
      delete holder.args;
    }
  });

  it("a signal that is not an AbortSignal is refused with a TypeError before any model call", async () => {
    const model = scriptedModel({ turns: ["{}", "ok"] });
    await expect(createTableQuestionAnswerer({ rows: CITIES, model }).ask("Which?", { signal: null as never })).rejects.toThrow(new TypeError("signal must be an AbortSignal"));
    const jsonModel = scriptedModel({ turns: ["{\"path\": \"$\"}", "ok"] });
    await expect(createJsonQuestionAnswerer({ value: STORE, model: jsonModel }).ask("Which?", { signal: {} as never })).rejects.toThrow(TypeError);
    expect(model.requests).toHaveLength(0);
    expect(jsonModel.requests).toHaveLength(0);
  });

  it("min and max read only values of the column's type in each group", () => {
    const rows = [{ g: "a", v: 1 }, { g: "b", v: "stray" }, { g: "b", v: 2 }] as Record<string, JsonValue>[];
    expect(runTablePlan(rows, { groupBy: ["g"], aggregate: [{ op: "min", column: "v", as: "least" }, { op: "max", column: "v", as: "most" }] }).rows).toEqual([["a", 1, 1], ["b", 2, 2]]);
  });
});
