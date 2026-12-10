// Baseline-only imports keep RED collection independent of the new index helper.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { MemoryEmbedder, MemoryEmbeddingKind } from "@omega/core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const ITEMS = "/studio/v1/store/items";
const SEARCH = `${ITEMS}/search`;
const NS = ["index"];
let directory: string;
let sequence = 0;
const handles: AgentServerHandle[] = [];
beforeAll(async () => { directory = await mkdtemp(path.join(tmpdir(), "omega-store-index-")); });
afterEach(async () => { for (const handle of handles.splice(0)) await handle.close(); });
afterAll(async () => { await rm(directory, { recursive: true, force: true }); });
const itemUrl = (key: string) => `${ITEMS}?${new URLSearchParams({ namespace: JSON.stringify(NS), key })}`;
const keys = (answer: { body: any }) => answer.body.items.map((item: any) => item.key);

async function serve(extra: Partial<AgentServerOptions> = {}, time = { now: 1_000 }) {
  const token = mintServeToken();
  const location = extra.storePath ?? path.join(directory, `store-${++sequence}.sqlite`);
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, ...extra,
    storePath: location, memoryStore: { clock: () => time.now, ...extra.memoryStore } });
  handles.push(handle);
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(handle.url + route, { method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  return { call, location, close: async () => {
    await handle.close();
    handles.splice(handles.indexOf(handle), 1);
  }, put: async (key: string, value: Record<string, unknown>, index?: unknown, fields: Record<string, unknown> = {}) => {
    const answer = await call("PUT", ITEMS, { namespace: NS, key, value, ...fields,
      ...(index === undefined ? {} : { index }) });
    expect(answer.status).toBe(200);
  } };
}
function fakeEmbedder() {
  const calls: Array<{ texts: readonly string[]; kind: MemoryEmbeddingKind | undefined }> = [];
  const vector = (text: string, kind?: MemoryEmbeddingKind) =>
    kind === "query" || text === "best" ? [1, 0] : text === "middle" ? [0.8, 0.6] : [0, 1];
  const embedder: MemoryEmbedder = { id: "store-index-test-v1",
    embed: (text, kind) => { calls.push({ texts: [text], kind }); return vector(text, kind); },
    embedMany: async (texts, kind) => {
      calls.push({ texts: [...texts], kind });
      return texts.map((text) => ({ vector: vector(text, kind) }));
    } };
  const texts = (kind: MemoryEmbeddingKind) => calls.filter((call) => call.kind === kind).flatMap((call) => call.texts);
  return { embedder, calls, texts };
}

 describe("store S3 per-item indexing", () => {
  it("S3 INDEX CONTROL omitted index embeds the whole object", async () => {
    const fake = fakeEmbedder();
    const served = await serve({ memoryStore: { embedder: fake.embedder } });
    const value = { title: "best", nested: { enabled: true }, nil: null };
    await served.put("row", value);
    expect(fake.calls).toEqual([]);
    const result = await served.call("POST", SEARCH, { namespace: NS, query: "question" });
    expect(result.status).toBe(200);
    expect(result.body.mode).toBe("semantic");
    expect(keys(result)).toEqual(["row"]);
    expect(fake.texts("document")).toEqual([JSON.stringify(value)]);
    expect(fake.texts("query")).toEqual(["question"]);
  });

  it("S3 INDEX null selects the whole object default", async () => {
    const fake = fakeEmbedder();
    const served = await serve({ memoryStore: { embedder: fake.embedder } });
    const value = { title: "best", extra: [1, null] };
    await served.put("row", value, null);
    expect(fake.calls).toEqual([]);
    const result = await served.call("POST", SEARCH, { namespace: NS, query: "question" });
    expect(result.status).toBe(200);
    expect(keys(result)).toEqual(["row"]);
    expect(fake.texts("document")).toEqual([JSON.stringify(value)]);
    expect(fake.texts("query")).toEqual(["question"]);
  });

  it.each([
    { label: "false", index: false }, { label: "empty", index: [] }, { label: "missing", index: ["absent"] }
  ])("S3 INDEX $label skips semantic work but retains GET and list", async ({ index }) => {
    const fake = fakeEmbedder();
    const served = await serve({ memoryStore: { embedder: fake.embedder } });
    const value = { title: "best", excluded: "still readable" };
    await served.put("row", value, index);
    const got = await served.call("GET", itemUrl("row"));
    expect(got.status).toBe(200);
    expect(got.body.value).toEqual(value);
    const listed = await served.call("POST", SEARCH, { namespace: NS });
    expect(listed.status).toBe(200);
    expect(listed.body.mode).toBe("list");
    expect(keys(listed)).toEqual(["row"]);
    expect(listed.body.items[0].score).toBeNull();
    const result = await served.call("POST", SEARCH, { namespace: NS, query: "question" });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ mode: "semantic", items: [] });
    expect(fake.calls).toEqual([]);
  });

  it("S3 INDEX selection changes the winner without embedding excluded values", async () => {
    const fake = fakeEmbedder();
    const served = await serve({ memoryStore: { embedder: fake.embedder } });
    await served.put("a-cold", { title: "cold", excluded: "best" }, ["title"]);
    await served.put("z-best", { title: "best", excluded: "excluded sentinel" }, ["title"]);
    expect(fake.calls).toEqual([]);
    const result = await served.call("POST", SEARCH, { namespace: NS, query: "question", limit: 1 });
    expect(result.status).toBe(200);
    expect(keys(result)).toEqual(["z-best"]);
    expect(result.body.items[0].score).toBeCloseTo(1);
    expect(fake.texts("document")).toEqual(["cold", "best"]);
    expect(fake.texts("query")).toEqual(["question"]);
    expect(result.body.items[0].value.excluded).toBe("excluded sentinel");
  });

  it("S3 INDEX multiple fields embed separately deduplicate and rank by maximum", async () => {
    const fake = fakeEmbedder();
    const served = await serve({ memoryStore: { embedder: fake.embedder } });
    await served.put("a-middle", { title: "middle", excluded: "not a document" }, ["title"]);
    await served.put("z-best", { first: "cold", second: "best", excluded: "not a document" },
      ["first", "second", "first", "missing"]);
    const result = await served.call("POST", SEARCH, { namespace: NS, query: "question" });
    expect(result.status).toBe(200);
    expect(keys(result)).toEqual(["z-best", "a-middle"]);
    expect(result.body.items[0].score).toBeCloseTo(1);
    expect(result.body.items[1].score).toBeCloseTo(0.8);
    expect(fake.texts("document")).toEqual(["middle", "cold", "best"]);
    expect(fake.texts("query")).toEqual(["question"]);
  });

  it("S3 INDEX serializes nonstrings and explicit dollar without duplicate documents", async () => {
    const fake = fakeEmbedder();
    const served = await serve({ memoryStore: { embedder: fake.embedder } });
    const selected = { text: "raw text", n: 3, flag: false, nil: null, array: [1, "x"], nested: { a: true }, excluded: "omit" };
    const whole = { text: "whole", $: "not just this field" };
    await served.put("a-fields", selected, ["text", "n", "flag", "nil", "array", "nested"]);
    await served.put("b-whole", whole, ["$", "$"]);
    const result = await served.call("POST", SEARCH, { namespace: NS, query: "question" });
    expect(result.status).toBe(200);
    expect(keys(result)).toEqual(["a-fields", "b-whole"]);
    expect(fake.texts("document")).toEqual(["raw text", "3", "false", "null", '[1,"x"]', '{"a":true}', JSON.stringify(whole)]);
    expect(fake.texts("query")).toEqual(["question"]);
  });

  it("S3 INDEX reads own prototype-named fields and skips inherited ones", async () => {
    const fake = fakeEmbedder();
    const served = await serve({ memoryStore: { embedder: fake.embedder } });
    const index = ["__proto__", "constructor", "toString", "hasOwnProperty"];
    await served.put("a-inherited", { text: "not selected" }, index);
    const value = JSON.parse('{"__proto__":{"flag":true},"constructor":"best","toString":"cold","hasOwnProperty":false}');
    await served.put("z-own", value, index);
    const result = await served.call("POST", SEARCH, { namespace: NS, query: "question" });
    expect(result.status).toBe(200);
    expect(keys(result)).toEqual(["z-own"]);
    expect(fake.texts("document")).toEqual(['{"flag":true}', "best", "cold", "false"]);
    expect(fake.texts("query")).toEqual(["question"]);
    expect((await served.call("GET", itemUrl("z-own"))).body.value).toEqual(value);
    expect(Object.prototype).not.toHaveProperty("flag");
  });

  it("S3 INDEX persists selection and disabled metadata then resets on overwrite", async () => {
    const fake = fakeEmbedder();
    const first = await serve({ memoryStore: { embedder: fake.embedder } });
    const value = { selected: "best", other: "cold" };
    await first.put("a-disabled", value, false);
    await first.put("b-empty", value, []);
    await first.put("c-missing", value, ["absent"]);
    await first.put("z-selected", value, ["selected"]);
    expect(fake.calls).toEqual([]);
    await first.close();
    const second = await serve({ storePath: first.location, memoryStore: { embedder: fake.embedder } });
    const search = async (expectedKeys: string[], expectedTexts: string[]) => {
      fake.calls.length = 0;
      const answer = await second.call("POST", SEARCH, { namespace: NS, query: "question" });
      expect(answer.status).toBe(200);
      expect(keys(answer)).toEqual(expectedKeys);
      expect(fake.texts("document")).toEqual(expectedTexts);
      expect(fake.texts("query")).toEqual(expectedTexts.length ? ["question"] : []);
    };
    await search(["z-selected"], ["best"]);
    for (const key of ["a-disabled", "b-empty", "c-missing", "z-selected"]) {
      expect((await second.call("GET", itemUrl(key))).body.value).toEqual(value);
    }
    await second.put("z-selected", value, ["other"]);
    await search(["z-selected"], ["cold"]);
    await second.put("z-selected", value, false);
    await search([], []);
    await second.put("z-selected", value);
    await search(["z-selected"], [JSON.stringify(value)]);
    await second.put("z-selected", value, ["selected"]);
    await second.put("z-selected", value, null);
    await search(["z-selected"], [JSON.stringify(value)]);
  });

  it("S3 INDEX disabled and selective fields do not change lexical or list behavior", async () => {
    const served = await serve();
    for (const [key, index] of [["a-false", false], ["b-empty", []], ["c-missing", ["absent"]],
      ["d-selected", ["title"]]] as Array<[string, unknown]>) {
      await served.put(key, { title: "cold", excluded: "GREEN" }, index);
      expect((await served.call("GET", itemUrl(key))).body.value.excluded).toBe("GREEN");
    }
    const expected = ["a-false", "b-empty", "c-missing", "d-selected"];
    const listed = await served.call("POST", SEARCH, { namespace: NS });
    expect(listed.status).toBe(200);
    expect(keys(listed)).toEqual(expected);
    const lexical = await served.call("POST", SEARCH, { namespace: NS, query: "green" });
    expect(lexical.status).toBe(200);
    expect(lexical.body.mode).toBe("lexical");
    expect(keys(lexical)).toEqual(expected);
    expect(lexical.body.items.map((item: any) => item.score)).toEqual([1, 1, 1, 1]);
  });

  it("S3 INDEX CONTROL invalid shapes bounds and selectors fail before embedding", async () => {
    const fake = fakeEmbedder();
    const served = await serve({ memoryStore: { embedder: fake.embedder } });
    const invalid = [true, 0, "title", {}, [null], [false], [1], [{}], [[]], [""],
      Array(33).fill("same"), Array.from({ length: 33 }, (_, i) => `field${i}`),
      ["x".repeat(129)], ["é".repeat(65)], ["private.selector"], ["array[0]"], ["array]"], ["$.title"]];
    for (const index of invalid) {
      const answer = await served.call("PUT", ITEMS, { namespace: NS, key: "row", value: { title: "best" }, index });
      expect(answer.status, JSON.stringify(index)).toBe(400);
      expect(answer.body.error.code).toBe("invalid_request");
      expect(JSON.stringify(answer.body)).not.toContain("private.selector");
      expect((await served.call("GET", itemUrl("row"))).status).toBe(404);
    }
    expect((await served.call("POST", SEARCH, { namespace: NS, query: "question" })).body.items).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  it("S3 INDEX accepts thirty-two fields and exact UTF8 byte boundaries", async () => {
    const fake = fakeEmbedder();
    const served = await serve({ memoryStore: { embedder: fake.embedder } });
    const fields = ["é".repeat(64), "x".repeat(128), ...Array.from({ length: 30 }, (_, i) => `field${i}`)];
    const value = Object.fromEntries(fields.map((field, i) => [field, `value-${i}`]));
    await served.put("row", value, fields);
    const result = await served.call("POST", SEARCH, { namespace: NS, query: "question" });
    expect(result.status).toBe(200);
    expect(keys(result)).toEqual(["row"]);
    expect(fake.texts("document")).toEqual(fields.map((field) => value[field]));
    expect(fake.texts("query")).toEqual(["question"]);
  });

  it("S3 INDEX excludes TTL filter and namespace rows before projecting documents", async () => {
    const time = { now: 1_000 };
    const fake = fakeEmbedder();
    const served = await serve({ memoryStore: { embedder: fake.embedder } }, time);
    await served.put("a-visible", { keep: true, selected: "cold", excluded: "visible private" }, ["selected"]);
    await served.put("z-child", { keep: true, selected: "best", excluded: "child private" }, ["selected"], { namespace: [...NS, "child"] });
    await served.put("expired", { keep: true, selected: "expired private" }, ["selected"], { ttlSeconds: 1 });
    await served.put("filtered", { keep: false, selected: "filtered private" }, ["selected"]);
    await served.put("outside", { keep: true, selected: "outside private" }, ["selected"], { namespace: ["index-other"] });
    await served.put("disabled", { keep: true, selected: "disabled private" }, false);
    time.now = 2_000;
    expect(fake.calls).toEqual([]);
    const result = await served.call("POST", SEARCH, { namespace_prefix: NS, filter: { keep: true }, query: "question" });
    expect(result.status).toBe(200);
    expect(keys(result)).toEqual(["z-child", "a-visible"]);
    expect(fake.texts("document")).toEqual(["cold", "best"]);
    expect(fake.texts("query")).toEqual(["question"]);
    fake.calls.length = 0;
    const empty = await served.call("POST", SEARCH, { namespace_prefix: NS, filter: { keep: "missing" }, query: "question" });
    expect(empty.status).toBe(200);
    expect(keys(empty)).toEqual([]);
    expect(fake.calls).toEqual([]);
  });
});
