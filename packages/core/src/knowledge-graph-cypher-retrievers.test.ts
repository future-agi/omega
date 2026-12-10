import { describe, expect, it } from "vitest";
import { functionModel } from "./testing/scripted-model.js";
import type { ModelRequest } from "./types.js";

// Loaded dynamically so that, before the module exists, each test fails by its own name.
type Module = typeof import("./knowledge-graph-cypher-retrievers.js");
const mod = (await import("./knowledge-graph-cypher-retrievers.js").catch(() => ({}))) as Partial<Module>;
const createTextToCypherRetriever = (...args: Parameters<Module["createTextToCypherRetriever"]>) => mod.createTextToCypherRetriever!(...args);
const createCypherTemplateRetriever = (...args: Parameters<Module["createCypherTemplateRetriever"]>) => mod.createCypherTemplateRetriever!(...args);
const knowledge = (await import("./knowledge-graph-index.js")) as typeof import("./knowledge-graph-index.js");

const SCHEMA = "Node labels: Person {name: STRING, role: STRING}";
const SECRET = "planted-secret-value";

type Call = { readonly statement: string; readonly parameters: unknown; readonly read: boolean };

function fakeGraph(answer: (statement: string, parameters: unknown) => { fields: string[]; values: unknown[][] } | Promise<{ fields: string[]; values: unknown[][] }>) {
  const calls: Call[] = [];
  const client = {
    run: async (statement: string, parameters?: Readonly<Record<string, unknown>>) => { calls.push({ statement, parameters, read: false }); return answer(statement, parameters); },
    runRead: async (statement: string, parameters?: Readonly<Record<string, unknown>>) => { calls.push({ statement, parameters, read: true }); return answer(statement, parameters); }
  };
  return { client, calls };
}

const ROWS = { fields: ["name", "role"], values: [["Ada", "engineer"], ["Grace", "admiral"]] };
const textOf = (request: ModelRequest) => request.messages.map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");

describe("createTextToCypherRetriever: a KnowledgeGraphRetriever that writes and runs one checked Cypher statement", () => {
  it("answers a query with one Doc per row from a read-only run, without an answering model call", async () => {
    const graph = fakeGraph(() => ROWS);
    let calls = 0;
    const model = functionModel({ respond: () => { calls += 1; return "```cypher\nMATCH (p:Person) RETURN p.name AS name, p.role AS role\n```"; } });
    const retriever = createTextToCypherRetriever({ client: graph.client, model, schema: SCHEMA });
    const docs = await retriever.retrieve("Who works here?");
    expect(calls).toBe(1);
    expect(graph.calls).toHaveLength(1);
    expect(graph.calls[0]!.read).toBe(true);
    expect(graph.calls[0]!.statement).toContain("MATCH (p:Person)");
    expect(docs.map((doc) => doc.pageContent)).toEqual(["name: Ada; role: engineer", "name: Grace; role: admiral"]);
    expect(docs[0]!.metadata).toMatchObject({ sourceIds: [] });
  });

  it("refuses a write statement before any database call and rejects with a payload-free KnowledgeGraphError", async () => {
    const graph = fakeGraph(() => ROWS);
    const model = functionModel({ respond: () => `MATCH (p:Person {name: '${SECRET}'}) DETACH DELETE p` });
    const retriever = createTextToCypherRetriever({ client: graph.client, model, schema: SCHEMA, maxAttempts: 1 });
    const failure = await retriever.retrieve("remove people").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(knowledge.KnowledgeGraphError);
    expect((failure as { code: string }).code).toBe("retriever_failed");
    expect(String((failure as Error).message)).not.toContain(SECRET);
    expect(graph.calls).toHaveLength(0);
  });

  it("keeps only the allowed output fields in each Doc", async () => {
    const graph = fakeGraph(() => ROWS);
    const model = functionModel({ respond: () => "MATCH (p:Person) RETURN p.name AS name, p.role AS role" });
    const retriever = createTextToCypherRetriever({ client: graph.client, model, schema: SCHEMA, allowedOutputFields: ["name"] });
    const docs = await retriever.retrieve("names");
    expect(docs.map((doc) => doc.pageContent)).toEqual(["name: Ada", "name: Grace"]);
  });

  it("joins createKnowledgeGraphRetriever as a sub-retriever and its failure is listed, not thrown", async () => {
    const good = { retrieve: async () => [{ pageContent: "Ada -[KNOWS]-> Grace", metadata: { sourceIds: ["c1"] } }] };
    const bad = createTextToCypherRetriever({
      client: fakeGraph(() => ROWS).client, model: functionModel({ respond: () => "DROP DATABASE x" }), schema: SCHEMA, maxAttempts: 1
    });
    const composed = knowledge.createKnowledgeGraphRetriever({ retrievers: [good, bad] });
    const report = await composed.retrieveWithReport("who");
    expect(report.docs.map((doc) => doc.pageContent)).toEqual(["Ada -[KNOWS]-> Grace"]);
    expect(report.failures.map((failure) => failure.retriever)).toEqual([1]);
  });

  it("rejects with aborted and makes no model or database call after the signal aborts", async () => {
    const graph = fakeGraph(() => ROWS);
    let calls = 0;
    const model = functionModel({ respond: () => { calls += 1; return "MATCH (p:Person) RETURN p.name"; } });
    const retriever = createTextToCypherRetriever({ client: graph.client, model, schema: SCHEMA });
    const controller = new AbortController();
    controller.abort();
    const failure = await retriever.retrieve("q", { signal: controller.signal }).catch((error: unknown) => error);
    expect((failure as { code: string }).code).toBe("aborted");
    expect(calls).toBe(0);
    expect(graph.calls).toHaveLength(0);
  });

  it("validates its options", () => {
    const model = functionModel({ respond: () => "" });
    const client = fakeGraph(() => ROWS).client;
    expect(() => createTextToCypherRetriever({ client, model, schema: SCHEMA, allowedOutputFields: "name" as never })).toThrow(/allowedOutputFields/);
    expect(() => createTextToCypherRetriever({ client: null as never, model, schema: SCHEMA })).toThrow(/client/);
  });
});

describe("createCypherTemplateRetriever: a fixed parameterized statement filled from model-extracted parameters", () => {
  const template = "MATCH (p:Person) WHERE p.name = $name AND p.role = $role RETURN p.name AS name, p.role AS role";
  const parameters = { name: { type: "string", description: "A person's name" }, role: { type: "string", description: "A role", optional: true } } as const;

  it("runs the template with the extracted parameters, never the model's text, and returns one Doc per row", async () => {
    const graph = fakeGraph(() => ROWS);
    const model = functionModel({ respond: () => JSON.stringify({ name: "Ada", role: "engineer" }) });
    const retriever = createCypherTemplateRetriever({ client: graph.client, model, cypherQuery: template, parameters });
    const docs = await retriever.retrieve("Is Ada an engineer?");
    expect(graph.calls).toHaveLength(1);
    expect(graph.calls[0]!.read).toBe(true);
    expect(graph.calls[0]!.statement.startsWith(template)).toBe(true);
    expect(graph.calls[0]!.parameters).toEqual({ name: "Ada", role: "engineer" });
    expect(docs).toHaveLength(2);
  });

  it("sends null for an absent optional parameter and refuses an absent required one before the database", async () => {
    const graph = fakeGraph(() => ROWS);
    const ok = createCypherTemplateRetriever({ client: graph.client, model: functionModel({ respond: () => JSON.stringify({ name: "Ada" }) }), cypherQuery: template, parameters });
    await ok.retrieve("q");
    expect(graph.calls[0]!.parameters).toEqual({ name: "Ada", role: null });
    const missing = createCypherTemplateRetriever({ client: graph.client, model: functionModel({ respond: () => JSON.stringify({ role: "x" }) }), cypherQuery: template, parameters });
    const failure = await missing.retrieve("q").catch((error: unknown) => error);
    expect((failure as { code: string }).code).toBe("retriever_failed");
    expect(graph.calls).toHaveLength(1);
  });

  it("refuses wrong types, undeclared names and non-object replies", async () => {
    for (const reply of [JSON.stringify({ name: 7 }), JSON.stringify({ name: "Ada", extra: "x" }), "[]", "not json"]) {
      const graph = fakeGraph(() => ROWS);
      const retriever = createCypherTemplateRetriever({ client: graph.client, model: functionModel({ respond: () => reply }), cypherQuery: template, parameters });
      const failure = await retriever.retrieve("q").catch((error: unknown) => error);
      expect((failure as { code: string }).code).toBe("retriever_failed");
      expect(graph.calls).toHaveLength(0);
    }
  });

  it("refuses at creation a template that writes, names an undeclared $parameter, or leaves a declared one unused", () => {
    const model = functionModel({ respond: () => "{}" });
    const client = fakeGraph(() => ROWS).client;
    expect(() => createCypherTemplateRetriever({ client, model, cypherQuery: "MATCH (p:Person) WHERE p.name = $name DETACH DELETE p", parameters: { name: { type: "string" } } })).toThrow(/read-only|not_read_only/);
    expect(() => createCypherTemplateRetriever({ client, model, cypherQuery: "MATCH (p:Person) WHERE p.name = $other RETURN p", parameters: { name: { type: "string" } } })).toThrow(/\$other/);
    expect(() => createCypherTemplateRetriever({ client, model, cypherQuery: "MATCH (p:Person) RETURN p", parameters: { name: { type: "string" } } })).toThrow(/\$name/);
  });

  it("reads a // comment as ending at \\n or \\r\\n, so a $parameter after it is still checked", async () => {
    const model = functionModel({ respond: () => "{}" });
    const client = fakeGraph(() => ROWS).client;
    for (const eol of ["\n", "\r\n"]) {
      expect(() => createCypherTemplateRetriever({ client, model, cypherQuery: `MATCH (p:Person) // note${eol}WHERE p.name = $other RETURN p`, parameters: { name: { type: "string" } } })).toThrow(/\$other/);
      expect(() => createCypherTemplateRetriever({ client, model, cypherQuery: `MATCH (p:Person) // $hidden${eol}WHERE p.name = $name RETURN p`, parameters: { name: { type: "string" } } })).not.toThrow();
      const graph = fakeGraph(() => ROWS);
      const retriever = createCypherTemplateRetriever({ client: graph.client, model: functionModel({ respond: () => JSON.stringify({ name: "Ada" }) }), cypherQuery: `MATCH (p:Person) // $hidden${eol}WHERE p.name = $name RETURN p`, parameters: { name: { type: "string" } } });
      await retriever.retrieve("who is Ada?");
      expect(graph.calls).toHaveLength(1);
      expect(graph.calls[0]!.statement.startsWith(`MATCH (p:Person) // $hidden${eol}WHERE p.name = $name RETURN p`)).toBe(true);
    }
    expect(() => createCypherTemplateRetriever({ client, model, cypherQuery: "MATCH (p:Person) WHERE p.name = $name RETURN p // the end", parameters: { name: { type: "string" } } })).toThrow(/semicolon|comment/);
  });

  it.each([
    ["U+2028", "\u2028"],
    ["U+2029", "\u2029"],
    ["U+0085", "\u0085"],
    ["a lone CR", "\r"]
  ] as const)("refuses a template with a // comment ended by %s as unsupported_syntax, as checkReadOnlyCypher does", (_name, terminator) => {
    const model = functionModel({ respond: () => "{}" });
    const client = fakeGraph(() => ROWS).client;
    const parameters = { name: { type: "string" } } as const;
    for (const cypherQuery of [
      `MATCH (p:Person) WHERE p.name = $name WITH p // x${terminator}'\nCREATE (m:N) //'\nRETURN p`,
      `MATCH (p:Person) // $hidden${terminator}WHERE p.name = $name RETURN p`,
      `MATCH (p:Person) // x${terminator}y\nWHERE p.name = $name RETURN p`,
      `MATCH (p:Person) WHERE p.role = $name // note${terminator}AND p.name = $other RETURN p`
    ]) {
      expect(() => createCypherTemplateRetriever({ client, model, cypherQuery, parameters }), JSON.stringify(cypherQuery)).toThrow(/unsupported_syntax/);
    }
    expect(() => createCypherTemplateRetriever({ client, model, cypherQuery: `MATCH (p:Person) WHERE p.age > $n RETURN p // note${terminator}LIMIT $n`, parameters: { n: { type: "number" } } })).toThrow(/unsupported_syntax/);
  });

  it("refuses a LIMIT or SKIP taken from a parameter after U+0085, a parenthesis or no space, as checkReadOnlyCypher reads them", () => {
    const model = functionModel({ respond: () => "{}" });
    const client = fakeGraph(() => ROWS).client;
    for (const cypherQuery of [
      "MATCH (p:Person) RETURN p.name LIMIT\u0085$n",
      "MATCH (p:Person) RETURN p.name SKIP\u0085$n LIMIT 5",
      "MATCH (p:Person) RETURN p.name LIMIT$n",
      "MATCH (p:Person) RETURN p.name SKIP ($n) LIMIT 5",
      "MATCH (p:Person) WITH p LIMIT$n RETURN p.name"
    ]) {
      expect(() => createCypherTemplateRetriever({ client, model, cypherQuery, parameters: { n: { type: "number" } } }), cypherQuery).toThrow(/LIMIT or SKIP/);
    }
    expect(() => createCypherTemplateRetriever({ client, model, cypherQuery: "MATCH (p:Person) WHERE p.age > $n RETURN p.name LIMIT\u00855", parameters: { n: { type: "number" } } })).not.toThrow();
  });

  it("reads a backslash before a line terminator inside a string as checkReadOnlyCypher does, so a $parameter after the string is still checked", () => {
    const model = functionModel({ respond: () => "{}" });
    const client = fakeGraph(() => ROWS).client;
    for (const eol of ["\n", "\r", "\u2028", "\u2029"]) {
      for (const quote of ["'", "\""]) {
        expect(() => createCypherTemplateRetriever({ client, model, cypherQuery: `MATCH (p:Person) WHERE p.role = $name AND p.note = ${quote}a\\${eol}${quote} AND p.name = $other AND p.team = ${quote}b${quote} RETURN p`, parameters: { name: { type: "string" } } })).toThrow(/\$other/);
        expect(() => createCypherTemplateRetriever({ client, model, cypherQuery: `MATCH (p:Person) WHERE p.note = ${quote}a\\${eol}${quote} AND p.name = $name AND p.team = ${quote}b${quote} RETURN p`, parameters: { name: { type: "string" } } })).not.toThrow();
      }
    }
  });

  it("joins createKnowledgeGraphRetriever beside another sub-retriever", async () => {
    const graph = fakeGraph(() => ROWS);
    const model = functionModel({ respond: () => JSON.stringify({ name: "Ada" }) });
    const templated = createCypherTemplateRetriever({ client: graph.client, model, cypherQuery: template, parameters });
    const other = { retrieve: async () => [{ pageContent: "name: Ada; role: engineer", metadata: { sourceIds: ["c1"] } }] };
    const docs = await knowledge.createKnowledgeGraphRetriever({ retrievers: [other, templated] }).retrieve("Ada");
    expect(docs.map((doc) => doc.pageContent)).toEqual(["name: Ada; role: engineer", "name: Grace; role: admiral"]);
  });

  it("shows the model the parameter names and descriptions", async () => {
    const seen: string[] = [];
    const graph = fakeGraph(() => ROWS);
    const model = functionModel({ respond: (request) => { seen.push(textOf(request)); return JSON.stringify({ name: "Ada" }); } });
    await createCypherTemplateRetriever({ client: graph.client, model, cypherQuery: template, parameters }).retrieve("q");
    expect(seen[0]).toContain("A person's name");
  });
});

describe("review follow-ups", () => {
  const model = functionModel({ respond: () => JSON.stringify({ n: 5 }) });
  const client = fakeGraph(() => ROWS).client;

  it("refuses a LIMIT or SKIP taken from a parameter, which would bypass the row cap", () => {
    expect(() => createCypherTemplateRetriever({ client, model, cypherQuery: "MATCH (p:Person) RETURN p.name LIMIT $n", parameters: { n: { type: "number" } } })).toThrow(/LIMIT or SKIP/);
    expect(() => createCypherTemplateRetriever({ client, model, cypherQuery: "MATCH (p:Person) RETURN p.name SKIP $n", parameters: { n: { type: "number" } } })).toThrow(/LIMIT or SKIP/);
  });

  it("does not read a $name inside a string or a comment as a parameter", () => {
    expect(() => createCypherTemplateRetriever({ client, model, cypherQuery: "MATCH (p:Person) WHERE p.note = '$n' RETURN p", parameters: { n: { type: "string" } } })).toThrow(/does not use/);
    expect(() => createCypherTemplateRetriever({ client, model, cypherQuery: "MATCH (p:Person) WHERE p.name = $n RETURN p // $other", parameters: { n: { type: "string" } } })).toThrow(/semicolon|comment/);
  });

  it("rejects with aborted when the signal fires while the template's database call is pending", async () => {
    const controller = new AbortController();
    const hung = { runRead: () => new Promise<never>(() => undefined), run: () => new Promise<never>(() => undefined) };
    const retriever = createCypherTemplateRetriever({ client: hung, model, cypherQuery: "MATCH (p:Person) WHERE p.name = $n RETURN p.name AS name", parameters: { n: { type: "number" } } });
    const pending = retriever.retrieve("q", { signal: controller.signal }).catch((error: unknown) => error);
    setTimeout(() => controller.abort(), 20);
    expect(((await pending) as { code: string }).code).toBe("aborted");
  });

  it("rejects with retriever_failed when the database call misses timeoutMs, for both retrievers", async () => {
    const hung = { run: () => new Promise<never>(() => undefined) };
    const template = createCypherTemplateRetriever({ client: hung, model, timeoutMs: 20, cypherQuery: "MATCH (p:Person) WHERE p.name = $n RETURN p.name AS name", parameters: { n: { type: "number" } } });
    expect(((await template.retrieve("q").catch((error: unknown) => error)) as { code: string }).code).toBe("retriever_failed");
    const text = createTextToCypherRetriever({ client: hung, model: functionModel({ respond: () => "MATCH (p:Person) RETURN p.name" }), schema: SCHEMA, timeoutMs: 20, maxAttempts: 1 });
    expect(((await text.retrieve("q").catch((error: unknown) => error)) as { code: string }).code).toBe("retriever_failed");
  });

  it("reads a {rows} result, fills a missing key with null, and applies allowedOutputFields to the template", async () => {
    const objects = { run: async () => ({ rows: [{ name: "Ada", role: "engineer" }, { name: "Grace" }, 7] }) };
    const retriever = createCypherTemplateRetriever({
      client: objects as never, model, allowedOutputFields: ["role", "name"],
      cypherQuery: "MATCH (p:Person) WHERE p.name = $n RETURN p.name AS name", parameters: { n: { type: "number" } }
    });
    expect((await retriever.retrieve("q")).map((doc) => doc.pageContent)).toEqual(["role: engineer; name: Ada", "role: null; name: Grace"]);
  });

  it("keeps at most maxRows docs", async () => {
    const many = { run: async () => ({ fields: ["n"], values: [[1], [2], [3]] }) };
    const retriever = createTextToCypherRetriever({ client: many, model: functionModel({ respond: () => "MATCH (p) RETURN p.n AS n" }), schema: SCHEMA, maxRows: 2 });
    expect(await retriever.retrieve("q")).toHaveLength(2);
  });
});


describe("integration review follow-ups", () => {
  const model = functionModel({ respond: () => JSON.stringify({ name: "Ada" }) });

  it("accepts a template with surrounding whitespace or blank lines and runs it with the row cap", async () => {
    const graph = fakeGraph(() => ROWS);
    const multiLine = "\n  MATCH (p:Person) WHERE p.name = $name\n  RETURN p.name AS name\n";
    const retriever = createCypherTemplateRetriever({ client: graph.client, model, cypherQuery: multiLine, parameters: { name: { type: "string" } } });
    await retriever.retrieve("q");
    expect(graph.calls[0]!.statement).toBe("MATCH (p:Person) WHERE p.name = $name\n  RETURN p.name AS name\nLIMIT 51");
    for (const padded of [
      "MATCH (p:Person) WHERE p.name = $name RETURN p LIMIT 5\n",
      "MATCH (p:Person) WHERE p.name = $name RETURN p LIMIT 5   ",
      "MATCH (p:Person) WHERE p.name = $name RETURN p\n\n",
      "MATCH (p:Person) WHERE p.name = $name RETURN p\n    \n",
      "\t\r\nMATCH (p:Person) WHERE p.name = $name RETURN p"
    ]) {
      expect(() => createCypherTemplateRetriever({ client: graph.client, model, cypherQuery: padded, parameters: { name: { type: "string" } } })).not.toThrow();
    }
  });

  it("still refuses a template with a leading or trailing comment when whitespace surrounds it", () => {
    const client = fakeGraph(() => ROWS).client;
    for (const commented of [
      "MATCH (p:Person) WHERE p.name = $name RETURN p // note\n",
      "  /* note */ MATCH (p:Person) WHERE p.name = $name RETURN p",
      "MATCH (p:Person) WHERE p.name = $name RETURN p;\n"
    ]) {
      expect(() => createCypherTemplateRetriever({ client, model, cypherQuery: commented, parameters: { name: { type: "string" } } })).toThrow(/semicolon|comment/);
    }
  });

  it("renders a row's bigints and dates as the text-to-Cypher retriever does, so equal rows give equal docs", async () => {
    const row = { fields: ["name", "ages", "born", "info"], values: [["Ada", [36n, 41n], new Date("2024-01-01T00:00:00.000Z"), { count: 2n, at: new Date("2024-01-02T00:00:00.000Z") }]] };
    const templated = createCypherTemplateRetriever({ client: fakeGraph(() => row).client, model, cypherQuery: "MATCH (p:Person) WHERE p.name = $name RETURN p.name AS name", parameters: { name: { type: "string" } } });
    const text = createTextToCypherRetriever({ client: fakeGraph(() => row).client, model: functionModel({ respond: () => "MATCH (p:Person) RETURN p.name AS name" }), schema: SCHEMA, maxAttempts: 1 });
    const [fromTemplate] = await templated.retrieve("q");
    const [fromText] = await text.retrieve("q");
    expect(fromTemplate!.pageContent).toBe('name: Ada; ages: [36,41]; born: 2024-01-01T00:00:00.000Z; info: {"count":2,"at":"2024-01-02T00:00:00.000Z"}');
    expect(fromTemplate).toEqual(fromText);
  });

  it("accepts a template padded with U+0085, which the Cypher tokenizer reads as whitespace", async () => {
    const graph = fakeGraph(() => ROWS);
    const retriever = createCypherTemplateRetriever({ client: graph.client, model, cypherQuery: "\u0085MATCH (p:Person) WHERE p.name = $name RETURN p LIMIT 5\u0085", parameters: { name: { type: "string" } } });
    await retriever.retrieve("q");
    expect(graph.calls[0]!.statement).toBe("MATCH (p:Person) WHERE p.name = $name RETURN p LIMIT 5");
  });

  it("reads a {rows} result as the text-to-Cypher retriever does: cells converted, array entries skipped", async () => {
    const result = { rows: [{ name: "Ada", ages: [36n, 41n], born: new Date("2024-01-01T00:00:00.000Z") }, ["Grace", 7]] };
    const templated = createCypherTemplateRetriever({ client: { run: async () => result } as never, model, cypherQuery: "MATCH (p:Person) WHERE p.name = $name RETURN p.name AS name", parameters: { name: { type: "string" } } });
    const text = createTextToCypherRetriever({ client: { run: async () => result } as never, model: functionModel({ respond: () => "MATCH (p:Person) RETURN p.name AS name" }), schema: SCHEMA, maxAttempts: 1 });
    const fromTemplate = await templated.retrieve("q");
    expect(fromTemplate.map((doc) => doc.pageContent)).toEqual(["name: Ada; ages: [36,41]; born: 2024-01-01T00:00:00.000Z"]);
    expect(fromTemplate).toEqual(await text.retrieve("q"));
  });
});
