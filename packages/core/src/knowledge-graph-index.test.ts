import { beforeEach, describe, expect, it } from "vitest";
import { functionModel } from "./testing/scripted-model.js";
import type { GraphQueryClient, GraphQueryResult } from "./graph-question-answering.js";
import type { JsonObject, ModelRequest } from "./types.js";
import type { Doc } from "./vector-store.js";

type Module = typeof import("./knowledge-graph-index.js");
let mod: Module;
// Imported per test so that, before the module exists, every test fails by its own name.
beforeEach(async () => {
  mod = await import("./knowledge-graph-index.js");
});

const prompt = (request: ModelRequest): string => String(request.messages[0]?.content ?? "");
const isExtraction = (text: string): boolean => text.startsWith("Extract knowledge-graph triplets");
const isRetrieval = (text: string): boolean => text.startsWith("List up to");

const chunks: Doc[] = [
  { id: "c1", pageContent: "Ada Lovelace worked with Charles Babbage.", metadata: { source: "history.md" } },
  { id: "c2", pageContent: "charles babbage designed the Analytical Engine.", metadata: { source: "history.md" } }
];

/** Answers extraction by the chunk text and retrieval with a fixed entity list. */
function graphModel(entities: string[] = ["Ada Lovelace"]) {
  return functionModel({
    respond: (request) => {
      const text = prompt(request);
      if (isRetrieval(text)) return JSON.stringify({ entities });
      if (!isExtraction(text)) throw new Error("unexpected prompt");
      if (text.includes("Ada Lovelace worked")) {
        return JSON.stringify({ triplets: [{ subject: "Ada Lovelace", relation: "worked with", object: "Charles Babbage" }] });
      }
      return JSON.stringify({ triplets: [{ subject: "charles babbage", relation: "designed", object: "Analytical Engine" }] });
    }
  });
}

/** A graph client that records every statement with its parameters. */
function recordingClient(withRead: boolean, result: GraphQueryResult = { rows: [] }) {
  const calls: { method: "run" | "runRead"; statement: string; parameters: Readonly<Record<string, unknown>> }[] = [];
  const client: GraphQueryClient = {
    run: async (statement, parameters = {}) => { calls.push({ method: "run", statement, parameters }); return result; },
    ...(withRead ? { runRead: async (statement: string, parameters: Readonly<Record<string, unknown>> = {}) => { calls.push({ method: "runRead", statement, parameters }); return result; } } : {})
  };
  return { client, calls };
}

describe("triplet extractors", () => {
  it("llm extractor turns one chunk into triplets with the chunk id as source", async () => {
    const model = graphModel();
    const store = new mod.InMemoryKnowledgeGraphStore();
    const spy: unknown[] = [];
    const wrapped = { upsertTriplets: async (triplets: readonly unknown[], options: unknown) => { spy.push(...triplets); return store.upsertTriplets(triplets as never, options as never); }, paths: store.paths.bind(store) };
    const index = mod.createKnowledgeGraphIndex({ model, store: wrapped });
    const result = await index.insert([chunks[0]!]);
    expect(result).toMatchObject({ chunks: 1, triplets: 1, calls: 1 });
    expect(spy).toEqual([{
      subject: { name: "Ada Lovelace", label: "ENTITY" }, relation: "WORKED_WITH",
      object: { name: "Charles Babbage", label: "ENTITY" }, sourceId: "c1"
    }]);
  });

  it("llm extractor keeps at most maxTripletsPerChunk triplets", async () => {
    const model = functionModel({
      respond: () => JSON.stringify({ triplets: [1, 2, 3, 4].map(n => ({ subject: `A${n}`, relation: "knows", object: `B${n}` })) })
    });
    const seen: unknown[] = [];
    const store = { upsertTriplets: async (triplets: readonly unknown[]) => { seen.push(...triplets); }, paths: async () => [] };
    const index = mod.createKnowledgeGraphIndex({ model, store, extractors: [mod.llmTripletExtractor({ maxTripletsPerChunk: 2 })] });
    const result = await index.insert([chunks[0]!]);
    expect(seen).toHaveLength(2);
    expect(result.triplets).toBe(2);
    expect(prompt(model.requests[0]!)).toContain("at most 2");
    expect(() => mod.llmTripletExtractor({ maxTripletsPerChunk: 0 })).toThrow(mod.KnowledgeGraphError);
    expect(() => mod.llmTripletExtractor({ maxTripletsPerChunk: 51 })).toThrow(mod.KnowledgeGraphError);
  });

  it("schema extractor drops triplets outside the schema when strict and keeps them when not", async () => {
    const reply = JSON.stringify({ triplets: [
      { subject: "Ada", subjectLabel: "Person", relation: "WORKED_WITH", object: "Charles", objectLabel: "Person" },
      { subject: "Ada", subjectLabel: "Person", relation: "OWNS", object: "Cat", objectLabel: "Animal" },
      { subject: "Ada", subjectLabel: "Person", relation: "WORKED_WITH", object: "Engine", objectLabel: "Machine" }
    ] });
    const run = async (strict?: boolean) => {
      const seen: { relation: string; object: { label: string } }[] = [];
      const store = { upsertTriplets: async (triplets: readonly unknown[]) => { seen.push(...(triplets as typeof seen)); }, paths: async () => [] };
      const extractor = mod.schemaTripletExtractor({
        entityLabels: ["Person", "Machine"], relations: ["WORKED_WITH"],
        validationSchema: [["Person", "WORKED_WITH", "Person"]], ...(strict === undefined ? {} : { strict })
      });
      await mod.createKnowledgeGraphIndex({ model: functionModel({ respond: () => reply }), store, extractors: [extractor] }).insert([chunks[0]!]);
      return seen.map(t => `${t.relation}:${t.object.label}`);
    };
    expect(await run()).toEqual(["WORKED_WITH:Person"]);
    expect(await run(true)).toEqual(["WORKED_WITH:Person"]);
    expect(await run(false)).toEqual(["WORKED_WITH:Person", "OWNS:Animal", "WORKED_WITH:Machine"]);
  });

  it("the same entity from two chunks becomes one node", async () => {
    const store = new mod.InMemoryKnowledgeGraphStore();
    const index = mod.createKnowledgeGraphIndex({ model: graphModel(["Charles Babbage"]), store });
    await index.insert(chunks);
    const paths = await store.paths(["CHARLES BABBAGE"], { depth: 1, limit: 10 });
    expect(paths).toHaveLength(2);
    const names = new Set(paths.flatMap(path => path.edges.flatMap(edge => [edge.subject, edge.object])).map(entity => entity.name));
    expect([...names].filter(name => name.toLowerCase() === "charles babbage")).toHaveLength(1);
  });

  it("one entity labelled in two cases from two chunks becomes one node", async () => {
    const model = functionModel({
      respond: (request) => prompt(request).includes("Ada Lovelace worked")
        ? JSON.stringify({ triplets: [{ subject: "Ada", subjectLabel: "Person", relation: "WORKED_WITH", object: "Charles", objectLabel: "Person" }] })
        : JSON.stringify({ triplets: [{ subject: "ada", subjectLabel: "PERSON", relation: "WORKED_WITH", object: "Engine", objectLabel: "machine" }] })
    });
    const store = new mod.InMemoryKnowledgeGraphStore();
    const extractor = mod.schemaTripletExtractor({ entityLabels: ["Person", "Machine"], relations: ["WORKED_WITH"] });
    await mod.createKnowledgeGraphIndex({ model, store, extractors: [extractor] }).insert(chunks);
    const paths = await store.paths(["Ada"], { depth: 1, limit: 10 });
    expect(paths).toHaveLength(2);
    const ada = new Set(paths.flatMap(path => path.edges.flatMap(edge => [edge.subject, edge.object]))
      .filter(entity => entity.name.toLowerCase() === "ada").map(entity => `${entity.label}:${entity.name}`));
    expect([...ada]).toEqual(["Person:Ada"]);
  });

  it("a relation or free label with punctuation is normalized so the Cypher store accepts it", async () => {
    const { client, calls } = recordingClient(false);
    const reply = JSON.stringify({ triplets: [{ subject: "Ada", subjectLabel: "person", relation: "co-founded", object: "Lisp", objectLabel: "Programming Language" }] });
    const llm = await mod.createKnowledgeGraphIndex({ model: functionModel({ respond: () => reply }), store: mod.cypherKnowledgeGraphStore({ client }) }).insert([chunks[0]!]);
    expect(llm).toMatchObject({ triplets: 1, dropped: 0 });
    const loose = mod.schemaTripletExtractor({ entityLabels: ["Person"], relations: ["CO_FOUNDED"], strict: false });
    await mod.createKnowledgeGraphIndex({ model: functionModel({ respond: () => reply }), store: mod.cypherKnowledgeGraphStore({ client }), extractors: [loose] }).insert([chunks[0]!]);
    expect(calls).toHaveLength(2);
    expect(calls.map(call => call.parameters.relation)).toEqual(["CO_FOUNDED", "CO_FOUNDED"]);
    expect(calls[1]!.statement).toContain("PROGRAMMING_LANGUAGE");
    expect(calls[1]!.statement).toContain("PERSON");
  });

  it("schemaTripletExtractor refuses an entity label that is not a safe identifier", () => {
    expect(() => mod.schemaTripletExtractor({ entityLabels: ["Per son"], relations: ["KNOWS"] })).toThrowError(expect.objectContaining({ name: "KnowledgeGraphError", code: "invalid_option" }));
    expect(() => mod.schemaTripletExtractor({ entityLabels: ["Person"], relations: ["KNOWS"], validationSchema: [["Person", "KNOWS", "Pro-grammer"]] })).toThrowError(expect.objectContaining({ code: "invalid_option" }));
    for (const label of ["_Tmp", "Tmp_", "A__B"]) {
      expect(() => mod.schemaTripletExtractor({ entityLabels: [label], relations: ["KNOWS"] })).toThrowError(expect.objectContaining({ code: "invalid_option" }));
    }
    expect(() => mod.schemaTripletExtractor({ entityLabels: ["Person", "Programming_Language"], relations: ["worked with"] })).not.toThrow();
  });
});

describe("retrieval", () => {
  it("retrieve expands the query into entities and returns paths up to pathDepth", async () => {
    const model = graphModel(["Ada Lovelace", "A. Lovelace"]);
    const lines = async (pathDepth: number) => {
      const index = mod.createKnowledgeGraphIndex({ model, pathDepth });
      await index.insert(chunks);
      return (await index.retrieve("Who did Ada work with?")).map(doc => doc.pageContent);
    };
    expect(await lines(1)).toEqual(["Ada Lovelace -[WORKED_WITH]-> Charles Babbage"]);
    expect(await lines(2)).toEqual([
      "Ada Lovelace -[WORKED_WITH]-> Charles Babbage",
      "Ada Lovelace -[WORKED_WITH]-> Charles Babbage\nCharles Babbage -[DESIGNED]-> Analytical Engine"
    ]);
    const retrievalPrompt = model.requests.map(prompt).find(isRetrieval)!;
    expect(retrievalPrompt).toContain("Who did Ada work with?");
    expect(retrievalPrompt).toContain("up to 10");
  });

  it("retrieve includes the source chunk text only when includeText is true", async () => {
    const run = async (includeText?: boolean) => {
      const index = mod.createKnowledgeGraphIndex({ model: graphModel(), ...(includeText === undefined ? {} : { includeText }) });
      await index.insert(chunks);
      return (await index.retrieve("Ada"))[0]!.metadata;
    };
    expect(await run(true)).toEqual({ sourceIds: ["c1"], text: ["Ada Lovelace worked with Charles Babbage."] });
    expect(await run()).toEqual({ sourceIds: ["c1"], text: ["Ada Lovelace worked with Charles Babbage."] });
    expect(await run(false)).toEqual({ sourceIds: ["c1"] });
  });
});

describe("the Cypher store", () => {
  const triplet = (relation: string, label = "Person") => ({
    subject: { name: "Ada'}) DETACH DELETE (n //", label }, relation,
    object: { name: "Charles", label }, sourceId: "c1"
  });

  it("cypher store passes names only as parameters and refuses an unsafe label or relation", async () => {
    const { client, calls } = recordingClient(false);
    const store = mod.cypherKnowledgeGraphStore({ client });
    await store.upsertTriplets([triplet("worked_with")], {});
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.statement).toContain("MERGE");
    expect(call.statement).toContain("PERSON");
    expect(call.statement).toContain("WORKED_WITH");
    expect(call.statement).not.toContain("DETACH");
    expect(call.statement).not.toContain("Charles");
    expect(call.statement).not.toContain("c1");
    expect(Object.values(call.parameters)).toContain("Ada'}) DETACH DELETE (n //");
    expect(Object.values(call.parameters)).toContain("Charles");
    expect(Object.values(call.parameters)).toContain("c1");
    for (const bad of [triplet("KNOWS]->(x) DELETE x //"), triplet("OK", "Per son"), triplet("OK", "`"), triplet("A".repeat(65)), triplet("")]) {
      await expect(store.upsertTriplets([bad], {})).rejects.toMatchObject({ name: "KnowledgeGraphError", code: "store_failed", stage: "store" });
    }
    expect(calls).toHaveLength(1);
  });

  it("cypher store reads with runRead when the client has it", async () => {
    const row = { subjectName: "Ada", subjectLabel: "PERSON", relation: "WORKED_WITH", objectName: "Charles", objectLabel: "PERSON", sourceIds: ["c1"] };
    for (const withRead of [true, false]) {
      const { client, calls } = recordingClient(withRead, { rows: [row] });
      const store = mod.cypherKnowledgeGraphStore({ client });
      const paths = await store.paths(["Ada"], { depth: 1, limit: 5 });
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every(call => call.method === (withRead ? "runRead" : "run"))).toBe(true);
      expect(calls.every(call => !/\b(CREATE|MERGE|DELETE|SET)\b/.test(call.statement))).toBe(true);
      expect(Object.values(calls[0]!.parameters).flat()).toContain("ada");
      expect(paths).toHaveLength(1);
      expect(paths[0]!.edges[0]).toMatchObject({ relation: "WORKED_WITH", sourceIds: ["c1"] });
    }
  });
});

describe("model output, budget and cancellation", () => {
  it("an over-cap or non-JSON model output fails with invalid_output and no payload", async () => {
    const secret = "SECRET-DOCUMENT-TEXT";
    const doc: Doc = { id: "s1", pageContent: secret, metadata: {} };
    const failure = async (reply: string) => {
      const index = mod.createKnowledgeGraphIndex({ model: functionModel({ respond: () => reply }) });
      return index.insert([doc]).then(() => undefined, (error: unknown) => error);
    };
    for (const reply of ["not json at all " + secret, JSON.stringify({ triplets: [] }) + " ".repeat(64_001)]) {
      const error = await failure(reply);
      expect(error).toBeInstanceOf(mod.KnowledgeGraphError);
      expect(error).toMatchObject({ code: "invalid_output", stage: "extract", index: 0 });
      expect(JSON.stringify(error) + String((error as Error).message)).not.toContain(secret);
    }
  });

  it("stops at maxCalls with max_calls and an aborted signal stops before the next call", async () => {
    const model = graphModel();
    const index = mod.createKnowledgeGraphIndex({ model, maxCalls: 1 });
    await expect(index.insert(chunks)).rejects.toMatchObject({ code: "max_calls", stage: "extract", calls: 0 });
    expect(model.requests).toHaveLength(0);

    const second = graphModel();
    const controller = new AbortController();
    controller.abort();
    await expect(mod.createKnowledgeGraphIndex({ model: second }).insert(chunks, { signal: controller.signal })).rejects.toMatchObject({ code: "aborted" });
    await expect(mod.createKnowledgeGraphIndex({ model: second }).retrieve("Ada", { signal: controller.signal })).rejects.toMatchObject({ code: "aborted" });
    expect(second.requests).toHaveLength(0);
  });

  it("refuses an insert that needs more model calls than maxCalls before the first call", async () => {
    const model = graphModel();
    const extractors = [mod.llmTripletExtractor(), mod.llmTripletExtractor({ maxTripletsPerChunk: 2 })];
    const index = mod.createKnowledgeGraphIndex({ model, extractors, maxCalls: 3 });
    const error = await index.insert(chunks).then(() => undefined, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(mod.KnowledgeGraphError);
    expect(error).toMatchObject({ code: "max_calls", stage: "extract", calls: 0 });
    expect(model.requests).toHaveLength(0);
    await expect(mod.createKnowledgeGraphIndex({ model, extractors, maxCalls: 4 }).insert(chunks)).resolves.toMatchObject({ calls: 4 });
  });

  it("both stores refuse a path depth or limit out of range", async () => {
    const memory = new mod.InMemoryKnowledgeGraphStore();
    const cypher = mod.cypherKnowledgeGraphStore({ client: recordingClient(true).client });
    for (const options of [{ depth: 4, limit: 5 }, { depth: 0, limit: 5 }, { depth: 1, limit: Number.NaN }, { depth: 1, limit: Number.POSITIVE_INFINITY }]) {
      await expect(memory.paths(["Ada"], options)).rejects.toMatchObject({ name: "KnowledgeGraphError", code: "invalid_option" });
    }
    await expect(cypher.paths(["Ada"], { depth: 4, limit: 5 })).rejects.toMatchObject({ code: "invalid_option" });
  });
});

describe("agent tools", () => {
  it("the insert tool is on by default behind approval and insertTool false omits it", async () => {
    const index = mod.createKnowledgeGraphIndex({ model: graphModel() });
    const tools = mod.knowledgeGraphTools(index);
    expect(tools.map(tool => tool.name)).toEqual(["knowledge_graph_retrieve", "knowledge_graph_insert"]);
    expect(tools[0]!.annotations).toMatchObject({ readOnly: true });
    expect(tools[1]!.annotations).toMatchObject({ destructive: false, approval: { mode: "always" } });
    expect(mod.knowledgeGraphTools(index, { insertTool: false }).map(tool => tool.name)).toEqual(["knowledge_graph_retrieve"]);

    const context = {} as never;
    const inserted = await tools[1]!.execute({ documents: [{ id: "c1", text: chunks[0]!.pageContent }] } as JsonObject, context);
    expect(inserted).toMatchObject({ chunks: 1, triplets: 1 });
    const found = await tools[0]!.execute({ query: "Ada" } as JsonObject, context);
    expect(JSON.stringify(found)).toContain("Ada Lovelace -[WORKED_WITH]-> Charles Babbage");
  });

  it("the tools pass the run's signal on, so an aborted run makes no model call", async () => {
    const model = graphModel();
    const tools = mod.knowledgeGraphTools(mod.createKnowledgeGraphIndex({ model }));
    const controller = new AbortController();
    controller.abort();
    const context = { signal: controller.signal } as never;
    await expect(tools[1]!.execute({ documents: [{ id: "c1", text: chunks[0]!.pageContent }] } as JsonObject, context)).rejects.toMatchObject({ code: "aborted" });
    await expect(tools[0]!.execute({ query: "Ada" } as JsonObject, context)).rejects.toMatchObject({ code: "aborted" });
    expect(model.requests).toHaveLength(0);
  });

  it("a non-boolean insertTool, includeText or strict throws a TypeError naming the factory and option", () => {
    const model = graphModel();
    const index = mod.createKnowledgeGraphIndex({ model });
    const thrown = (fn: () => unknown): unknown => { try { fn(); } catch (error) { return error; } return undefined; };
    for (const bad of ["yes", 1, null, {}]) {
      const cases: [() => unknown, string][] = [
        [() => mod.knowledgeGraphTools(index, { insertTool: bad as never }), "knowledgeGraphTools: insertTool must be true or false."],
        [() => mod.createKnowledgeGraphIndex({ model, includeText: bad as never }), "createKnowledgeGraphIndex: includeText must be true or false."],
        [() => mod.schemaTripletExtractor({ entityLabels: ["A"], relations: ["R"], strict: bad as never }), "schemaTripletExtractor: strict must be true or false."]
      ];
      for (const [fn, message] of cases) {
        const error = thrown(fn);
        expect(error).toBeInstanceOf(TypeError);
        expect((error as Error).message).toBe(message);
      }
    }
    expect(mod.knowledgeGraphTools(index, { insertTool: false })).toHaveLength(1);
    expect(mod.knowledgeGraphTools(index, { insertTool: true })).toHaveLength(2);
    expect(mod.knowledgeGraphTools(index, {})).toHaveLength(2);
  });
});

describe("option hygiene", () => {
  it("ignores options inherited from an Object.create base", async () => {
    const model = graphModel();
    const inheritedOptions = Object.create({ model, maxCalls: 1, includeText: false, pathDepth: 3, store: {} }) as never;
    expect(() => mod.createKnowledgeGraphIndex(inheritedOptions)).toThrowError(expect.objectContaining({ code: "invalid_option" }));
    const index = mod.createKnowledgeGraphIndex(Object.assign(Object.create({ maxCalls: 1, includeText: false, insertTool: false }), { model }));
    await index.insert(chunks);
    expect((await index.retrieve("Ada"))[0]!.metadata).toHaveProperty("text");
    expect(mod.knowledgeGraphTools(index, Object.create({ insertTool: false }) as never)).toHaveLength(2);
    const extractor = mod.llmTripletExtractor(Object.create({ maxTripletsPerChunk: 1 }) as never);
    const many = functionModel({ respond: () => JSON.stringify({ triplets: [1, 2].map(n => ({ subject: `A${n}`, relation: "r", object: `B${n}` })) }) });
    const seen: unknown[] = [];
    await mod.createKnowledgeGraphIndex({ model: many, extractors: [extractor], store: { upsertTriplets: async (t: readonly unknown[]) => { seen.push(...t); }, paths: async () => [] } }).insert([chunks[0]!]);
    expect(seen).toHaveLength(2);
  });

  it("sends only chunk text to the model, never metadata", async () => {
    const model = graphModel();
    const doc: Doc = { id: "m1", pageContent: "Ada Lovelace worked with Charles Babbage.", metadata: { source: "SECRET-METADATA-VALUE", owner: { name: "SECRET-OWNER" } } };
    const index = mod.createKnowledgeGraphIndex({ model });
    await index.insert([doc]);
    await index.retrieve("Ada");
    const sent = JSON.stringify(model.requests.map(request => request.messages));
    expect(sent).toContain("Ada Lovelace worked with Charles Babbage.");
    expect(sent).not.toContain("SECRET-METADATA-VALUE");
    expect(sent).not.toContain("SECRET-OWNER");
    expect(sent).not.toContain("m1");
  });
});
