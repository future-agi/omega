import { describe, expect, it } from "vitest";
import { scriptedModel, functionModel } from "./testing/scripted-model.js";
import type { ModelRequest } from "./types.js";

// Loaded dynamically so that, before the module exists, each test fails by name.
type Module = typeof import("./graph-question-answering.js");
const mod = (await import("./graph-question-answering.js").catch(() => ({}))) as Partial<Module>;
const checkReadOnlyCypher = (...args: Parameters<Module["checkReadOnlyCypher"]>) => mod.checkReadOnlyCypher!(...args);
const createGraphQuestionAnswerer = (...args: Parameters<Module["createGraphQuestionAnswerer"]>) => mod.createGraphQuestionAnswerer!(...args);
const GraphQuestionError = mod.GraphQuestionError ?? class MissingGraphQuestionError extends Error {};

// A row value that must never appear in an error, a retry prompt or a refusal.
const SECRET = "grace-private@example.com";

type Call = { readonly statement: string; readonly parameters: unknown; readonly read: boolean };

/** A recording fake graph client in the Neo4j Query API shape: column names and positional rows. */
function fakeGraph(answer: (statement: string) => { fields: string[]; values: unknown[][] } | Promise<{ fields: string[]; values: unknown[][] }>, readMode = false) {
  const calls: Call[] = [];
  const run = async (statement: string, parameters?: Readonly<Record<string, unknown>>) => {
    calls.push({ statement, parameters, read: false });
    return answer(statement);
  };
  const client = readMode
    ? { run, runRead: async (statement: string, parameters?: Readonly<Record<string, unknown>>) => {
      calls.push({ statement, parameters, read: true });
      return answer(statement);
    } }
    : { run };
  return { client, calls };
}

const PEOPLE = { fields: ["name", "email"], values: [["Ada", "ada@example.com"], ["Grace", SECRET], ["Linus", "linus@example.com"]] };
const SCHEMA = "Node labels: Person {name: STRING, email: STRING}, Company {name: STRING}\nRelationships: (:Person)-[:WORKS_AT]->(:Company)";
const promptOf = (request: ModelRequest | undefined) =>
  (request?.messages ?? []).map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");

describe("checkReadOnlyCypher: one read-only statement with a bounded LIMIT", () => {
  it.each([
    "MATCH (p:Person) RETURN p.name",
    "match (p:Person)-[:WORKS_AT]->(c:Company) where c.name = 'Acme' return p.name, c.name order by p.name",
    "OPTIONAL MATCH (p:Person)-[r:KNOWS]-(q) WITH p, count(q) AS friends WHERE friends > 2 RETURN p.name, friends ORDER BY friends DESC SKIP 1 LIMIT 5",
    "UNWIND [1, 2, 3] AS x RETURN x",
    "MATCH (p:Person) WHERE p.name STARTS WITH 'A' AND NOT p.name ENDS WITH 'z' RETURN DISTINCT p.name AS name",
    "MATCH (p:Person) RETURN CASE WHEN p.age > 30 THEN 'old' ELSE 'young' END AS band",
    "MATCH (p:Person) WHERE p.bio CONTAINS 'CREATE (x)' RETURN p.name",
    "MATCH (p:Person) WHERE p.note = \"DELETE everything; DROP all\" RETURN p",
    "MATCH (n:`CREATE`) RETURN n.`SET` AS `DELETE`",
    "MATCH (p:Person) // DELETE p\nRETURN p.name",
    "MATCH (p:Person) /* MERGE (x) ; SET p.a = 1 */ RETURN p.name",
    "MATCH (p:Person) WHERE exists { MATCH (p)-[:WORKS_AT]->(:Company) } RETURN p.name",
    "MATCH (p:Person) RETURN [(p)-[:KNOWS]->(f) | f.name] AS friends, size(p.tags) AS tags",
    "MATCH (p:Person) RETURN p.set, p.delete, p.create, p.call",
    "MATCH path = shortestPath((a:Person {name: 'Ada'})-[*..4]-(b:Person {name: 'Linus'})) RETURN length(path)",
    "RETURN 1",
    "MATCH (p:Person) RETURN p.name;",
    "MATCH (p:Person) RETURN p.name LIMIT 10 ; // done",
    "MATCH (a)-[:KNOWS*1..3]->(b) RETURN b.name, 1.5e3 AS x, 0.25 AS y, 0x1F AS z",
    "MATCH (p:Person) // a comment\r\nRETURN p.name"
  ])("allows %j", (statement) => {
    const verdict = checkReadOnlyCypher(statement, { maxRows: 50 });
    expect(verdict, statement).toMatchObject({ ok: true });
  });

  it.each([
    ["CREATE (p:Person {name: 'x'})", "not_read_only"],
    ["MATCH (p) DETACH DELETE p", "not_read_only"],
    ["MATCH (p) DELETE p", "not_read_only"],
    ["MERGE (p:Person {name: 'x'}) RETURN p", "not_read_only"],
    ["MATCH (p:Person) SET p.admin = true RETURN p", "not_read_only"],
    ["MATCH (p:Person) REMOVE p.email RETURN p", "not_read_only"],
    ["DROP INDEX person_name", "not_read_only"],
    ["LOAD CSV FROM 'file:///etc/passwd' AS line RETURN line", "not_read_only"],
    ["MATCH (p) FOREACH (x IN [1] | SET p.n = x) RETURN p", "not_read_only"],
    ["CALL db.labels()", "not_read_only"],
    ["CALL apoc.cypher.runWrite('CREATE (n)', {}) YIELD value RETURN value", "not_read_only"],
    ["CALL dbms.security.createUser('x', 'y', false)", "not_read_only"],
    ["MATCH (p) CALL { WITH p DETACH DELETE p } RETURN 1", "not_read_only"],
    ["MATCH (p) CALL { WITH p RETURN p.name AS n } IN TRANSACTIONS RETURN n", "not_read_only"],
    ["USE other MATCH (p) RETURN p", "not_read_only"],
    ["match (p) detach delete p", "not_read_only"],
    ["MaTcH (p) SeT p.x = 1 ReTuRn p", "not_read_only"],
    ["MATCH (p) RETURN p UNION MATCH (q) RETURN q", "not_read_only"],
    ["MATCH (p) RETURN apoc.create.uuid() AS id", "not_read_only"],
    ["MATCH (p) WITH p /* hide */ SET/**/p.x = 1 RETURN p", "not_read_only"],
    ["MATCH (p) RETURN p; MATCH (q) DETACH DELETE q", "multiple_statements"],
    ["MATCH (p) RETURN p; RETURN 1", "multiple_statements"],
    ["MATCH (p) WHERE p.name = $name RETURN p", "unsupplied_parameter"],
    ["MATCH (p) RETURN p LIMIT $n", "unsupplied_parameter"],
    ["MATCH (p) RETURN p LIMIT 1000", "limit_too_large"],
    ["MATCH (p) RETURN p LIMIT 10 * 100", "unsupported_syntax"],
    ["MATCH (p) WHERE p.name = 'unterminated RETURN p", "unsupported_syntax"],
    ["MATCH (p) /* never closed RETURN p", "unsupported_syntax"],
    ["MATCH (p) WHERE p.x = `open RETURN p", "unsupported_syntax"],
    ["MATCH (p) WHERE p.x = 1", "unsupported_syntax"],
    ["EXPLAIN MATCH (p) RETURN p", "unsupported_syntax"],
    ["PROFILE MATCH (p) RETURN p", "unsupported_syntax"],
    ["MATCH (n) // c\r CREATE (m:X) \n RETURN n", "unsupported_syntax"],
    ["MATCH (n) // x\rDETACH DELETE n\nRETURN 1", "unsupported_syntax"],
    ["MATCH (n) // x\r\nSET n.a = 1 RETURN n", "not_read_only"],
    ["MATCH (n) // x\u2028SET n.a = 1\nRETURN n", "unsupported_syntax"],
    ["MATCH (n) // x\u2029SET n.a = 1\nRETURN n", "unsupported_syntax"],
    ["MATCH (n) // x\u0085SET n.a = 1\nRETURN n", "unsupported_syntax"],
    ["MATCH (n) WITH n, 1SET n.a = 2 RETURN n", "unsupported_syntax"],
    ["MATCH (n) WITH 1CREATE (m) RETURN n", "unsupported_syntax"],
    ["MATCH (n) WITH 0x1FDELETE n RETURN 1", "unsupported_syntax"],
    ["MATCH (n) RETURN apoc.coll.`sum`([1, 2])", "not_read_only"],
    ["MATCH (n) RETURN `apoc`.`coll`.`sum`([1])", "not_read_only"],
    ["MATCH (n) RETURN `apoc.create.uuid`() AS id", "not_read_only"],
    ["RETURN apoc.cypher.`runFirstColumnSingle`(\"CALL apoc.load.json('file:///etc/passwd') YIELD value RETURN value\", {})", "not_read_only"],
    ["RETURN nextval('seq') AS v", "not_read_only"],
    ["RETURN setval('seq', 10) AS v", "not_read_only"],
    ["MATCH (n) FILTER n.x > 1 RETURN n", "unsupported_syntax"],
    ["MATCH (n) LET y = n.x RETURN y", "unsupported_syntax"],
    ["MATCH (n) RETURN n NEXT MATCH (m) RETURN m", "unsupported_syntax"],
    ["CYPHER 25 MATCH (n) RETURN n", "unsupported_syntax"],
    ["MATCH (n) USING INDEX n:Person(name) WHERE n.name = 'x' RETURN n", "unsupported_syntax"],
    ["", "no_statement"],
    ["  // only a comment\n ; ", "no_statement"],
    [`MATCH (p) WHERE p.x = '${"a".repeat(20_000)}' RETURN p`, "too_long"]
  ] as const)("refuses %j as %s", (statement, reason) => {
    expect(checkReadOnlyCypher(statement, { maxRows: 50 })).toEqual({ ok: false, reason });
  });

  it.each([
    ["U+2028", "\u2028"],
    ["U+2029", "\u2029"],
    ["U+0085", "\u0085"],
    ["a lone CR", "\r"]
  ] as const)("refuses a // comment ended by %s, which a lexer ending comments at LF reads differently", (_name, terminator) => {
    // Ended at the terminator, the quote after it opens a string up to the second comment; ended at LF, CREATE runs.
    expect(checkReadOnlyCypher(`WITH 1 AS a // x${terminator}'\nCREATE (m:N) //'\nRETURN a`, { maxRows: 50 })).toEqual({ ok: false, reason: "unsupported_syntax" });
    // The same character inside a comment that a later LF ends.
    expect(checkReadOnlyCypher(`MATCH (p:Person) // x${terminator}y\nRETURN p.name`, { maxRows: 50 })).toEqual({ ok: false, reason: "unsupported_syntax" });
    expect(checkReadOnlyCypher(`MATCH (p:Person) RETURN p.name // x${terminator}`, { maxRows: 50 })).toEqual({ ok: false, reason: "unsupported_syntax" });
  });

  it("accepts a // comment ended by LF or CRLF, and a comment at the very end with no terminator", () => {
    for (const eol of ["\n", "\r\n"]) {
      expect(checkReadOnlyCypher(`WITH 1 AS a // x${eol}RETURN a`, { maxRows: 50 }), JSON.stringify(eol))
        .toEqual({ ok: true, statement: "WITH 1 AS a // x" + eol + "RETURN a\nLIMIT 51", limit: 51 });
      expect(checkReadOnlyCypher(`MATCH (p:Person) // one${eol}// two${eol}RETURN p.name LIMIT 5`, { maxRows: 50 })).toMatchObject({ ok: true, limit: 5 });
    }
    expect(checkReadOnlyCypher("MATCH (p:Person) RETURN p.name // all of them", { maxRows: 50 })).toMatchObject({ ok: true, limit: 51 });
    expect(checkReadOnlyCypher("MATCH (p:Person) RETURN p.name LIMIT 5 //", { maxRows: 50 })).toEqual({ ok: true, statement: "MATCH (p:Person) RETURN p.name LIMIT 5", limit: 5 });
  });

  it("appends a LIMIT one past maxRows on its own line when the query has none, after a trailing comment or semicolon", () => {
    expect(checkReadOnlyCypher("MATCH (p:Person) RETURN p.name", { maxRows: 50 }))
      .toEqual({ ok: true, statement: "MATCH (p:Person) RETURN p.name\nLIMIT 51", limit: 51 });
    expect(checkReadOnlyCypher("MATCH (p:Person) RETURN p.name // all of them", { maxRows: 5 }))
      .toEqual({ ok: true, statement: "MATCH (p:Person) RETURN p.name\nLIMIT 6", limit: 6 });
    expect(checkReadOnlyCypher("MATCH (p:Person) RETURN p.name;", { maxRows: 5 }))
      .toEqual({ ok: true, statement: "MATCH (p:Person) RETURN p.name\nLIMIT 6", limit: 6 });
  });

  it("keeps a LIMIT at or below maxRows, and ignores LIMITs inside WITH clauses and subqueries", () => {
    expect(checkReadOnlyCypher("MATCH (p) RETURN p LIMIT 7", { maxRows: 50 })).toEqual({ ok: true, statement: "MATCH (p) RETURN p LIMIT 7", limit: 7 });
    expect(checkReadOnlyCypher("MATCH (p) RETURN p LIMIT 50", { maxRows: 50 })).toMatchObject({ ok: true, limit: 50 });
    expect(checkReadOnlyCypher("MATCH (p) WITH p LIMIT 3 RETURN p", { maxRows: 50 }))
      .toEqual({ ok: true, statement: "MATCH (p) WITH p LIMIT 3 RETURN p\nLIMIT 51", limit: 51 });
  });

  it("defaults maxRows to 50 and validates it", () => {
    expect(checkReadOnlyCypher("MATCH (p) RETURN p")).toMatchObject({ ok: true, limit: 51 });
    expect(() => checkReadOnlyCypher("MATCH (p) RETURN p", { maxRows: 0 })).toThrow(RangeError);
    expect(() => checkReadOnlyCypher("MATCH (p) RETURN p", { maxRows: 1.5 })).toThrow(RangeError);
  });

  it("finishes fast on adversarial input: long runs of newlines, comments and quotes", () => {
    const started = performance.now();
    for (const statement of ["\n".repeat(9_000), "/*".repeat(4_000), "'\\".repeat(4_000), "(".repeat(9_000), "`".repeat(9_999)]) {
      expect(checkReadOnlyCypher(statement).ok).toBe(false);
    }
    expect(checkReadOnlyCypher("MATCH (p) RETURN p " + "// x\n".repeat(1_800))).toMatchObject({ ok: true });
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("createGraphQuestionAnswerer: question in, checked Cypher, grounded answer out", () => {
  it("writes the Cypher, runs the checked statement and answers from the rows", async () => {
    const { client, calls } = fakeGraph(() => ({ fields: ["name"], values: [["Ada"]] }));
    const model = scriptedModel({ turns: [
      { content: "```cypher\nMATCH (p:Person)-[:WORKS_AT]->(:Company {name: 'Acme'}) RETURN p.name AS name\n```", usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } },
      { content: "Ada works at Acme.", usage: { inputTokens: 40, outputTokens: 6, totalTokens: 46 } }
    ] });
    const qa = createGraphQuestionAnswerer({ client, model, schema: SCHEMA });
    const result = await qa.ask("Who works at Acme?");
    expect(result).toEqual({
      cypher: "MATCH (p:Person)-[:WORKS_AT]->(:Company {name: 'Acme'}) RETURN p.name AS name\nLIMIT 51",
      columns: ["name"], rows: [["Ada"]], truncated: false, answer: "Ada works at Acme.", attempts: 1,
      usage: { inputTokens: 140, outputTokens: 16, totalTokens: 156 }
    });
    expect(calls).toEqual([{ statement: result.cypher, parameters: {}, read: false }]);
    expect(promptOf(model.requests[0])).toContain(SCHEMA);
    expect(promptOf(model.requests[0])).toContain("Who works at Acme?");
    expect(promptOf(model.requests[1])).toContain("Ada");
  });

  it("uses the client's read-mode run when it has one", async () => {
    const { client, calls } = fakeGraph(() => PEOPLE, true);
    const model = scriptedModel({ turns: [{ content: "MATCH (p:Person) RETURN p.name, p.email" }] });
    await createGraphQuestionAnswerer({ client, model, schema: SCHEMA, answer: false }).ask("Everyone?");
    expect(calls.map((call) => call.read)).toEqual([true]);
  });

  it("never runs a refused statement, and retries with a refusal code only", async () => {
    const { client, calls } = fakeGraph(() => PEOPLE);
    const model = scriptedModel({ turns: [
      { content: "MATCH (p:Person) DETACH DELETE p" },
      { content: "MATCH (p:Person) RETURN p.name" },
      { content: "Three people." }
    ] });
    const result = await createGraphQuestionAnswerer({ client, model, schema: SCHEMA }).ask("How many people?");
    expect(result.attempts).toBe(2);
    expect(calls.map((call) => call.statement)).toEqual(["MATCH (p:Person) RETURN p.name\nLIMIT 51"]);
    expect(promptOf(model.requests[1])).toContain("not_read_only");
  });

  it("fails with refused when every attempt is refused, without calling the client", async () => {
    const { client, calls } = fakeGraph(() => PEOPLE);
    const model = scriptedModel({ turns: [{ content: "CREATE (x)" }] });
    const error = await createGraphQuestionAnswerer({ client, model, schema: SCHEMA, maxAttempts: 1 }).ask("Make one").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GraphQuestionError);
    expect(error).toMatchObject({ code: "refused", refusal: "not_read_only", attempts: 1 });
    expect(calls).toEqual([]);
    const twice = scriptedModel({ turns: [{ content: "CREATE (x)" }, { content: "MATCH (p) SET p.a = 1 RETURN p" }] });
    await expect(createGraphQuestionAnswerer({ client, model: twice, schema: SCHEMA }).ask("Make one"))
      .rejects.toMatchObject({ code: "attempts_exhausted", lastFailure: "refused", refusal: "not_read_only", attempts: 2 });
    expect(calls).toEqual([]);
  });

  it("retries a database error with its code only: never the message or row values", async () => {
    let first = true;
    const { client, calls } = fakeGraph(() => {
      if (first) {
        first = false;
        throw Object.assign(new Error(`neo4j POST -> 400: {"message": "Unknown property near ${SECRET}"}`), { code: "Neo.ClientError.Statement.SyntaxError" });
      }
      return PEOPLE;
    });
    const model = scriptedModel({ turns: [
      { content: "MATCH (p:Person) RETURN p.nmae" }, { content: "MATCH (p:Person) RETURN p.name, p.email" }, { content: "Three." }
    ] });
    const result = await createGraphQuestionAnswerer({ client, model, schema: SCHEMA }).ask("Who?");
    expect(result.attempts).toBe(2);
    expect(calls).toHaveLength(2);
    const retry = promptOf(model.requests[1]);
    expect(retry).toContain("Neo.ClientError.Statement.SyntaxError");
    expect(retry).not.toContain(SECRET);
    expect(retry).not.toContain("Unknown property");
  });

  it("reports a database failure as a payload-free query_error", async () => {
    const { client } = fakeGraph(() => { throw new Error(`connection reset while reading ${SECRET}`); });
    const model = scriptedModel({ turns: [{ content: "MATCH (p:Person) RETURN p.email" }] });
    const error = await createGraphQuestionAnswerer({ client, model, schema: SCHEMA, maxAttempts: 1 }).ask("Emails?").catch((caught: unknown) => caught) as Error & Record<string, unknown>;
    expect(error).toBeInstanceOf(GraphQuestionError);
    expect(error).toMatchObject({ code: "query_error", errorCode: "database_error", attempts: 1 });
    expect(JSON.stringify({ message: error.message, ...error })).not.toContain(SECRET);
    expect(error.message).not.toContain("connection reset");
  });

  it("keeps at most maxRows rows and marks the result truncated", async () => {
    const { client, calls } = fakeGraph(() => PEOPLE);
    const model = scriptedModel({ turns: [{ content: "MATCH (p:Person) RETURN p.name, p.email" }] });
    const result = await createGraphQuestionAnswerer({ client, model, schema: SCHEMA, maxRows: 2, answer: false }).ask("Everyone?");
    expect(calls[0]?.statement.endsWith("\nLIMIT 3")).toBe(true);
    expect(result.rows).toEqual([["Ada", "ada@example.com"], ["Grace", SECRET]]);
    expect(result.truncated).toBe(true);
    expect(result).not.toHaveProperty("answer");
  });

  it("normalises rows from a client that answers objects (Kuzu-style) and values JSON cannot hold", async () => {
    const client = { run: async () => ({ rows: [{ name: "Ada", age: 36n, missing: undefined }] }) };
    const model = scriptedModel({ turns: [{ content: "MATCH (p:Person) RETURN p.name AS name, p.age AS age, p.x AS missing" }] });
    const result = await createGraphQuestionAnswerer({ client, model, schema: SCHEMA, answer: false }).ask("Ages?");
    expect(result.columns).toEqual(["name", "age", "missing"]);
    expect(result.rows).toEqual([["Ada", 36, null]]);
  });

  it("stops before the next call when the signal aborts, and rejects with aborted", async () => {
    const { client, calls } = fakeGraph(() => PEOPLE);
    const controller = new AbortController();
    const model = functionModel({ respond: () => { controller.abort(); return { content: "MATCH (p) RETURN p" }; } });
    await expect(createGraphQuestionAnswerer({ client, model, schema: SCHEMA }).ask("Who?", { signal: controller.signal }))
      .rejects.toMatchObject({ code: "aborted" });
    expect(calls).toEqual([]);
    const already = new AbortController();
    already.abort();
    const idle = scriptedModel({ turns: [{ content: "MATCH (p) RETURN p" }] });
    await expect(createGraphQuestionAnswerer({ client, model: idle, schema: SCHEMA }).ask("Who?", { signal: already.signal }))
      .rejects.toMatchObject({ code: "aborted", attempts: 0 });
    expect(idle.calls).toBe(0);
  });

  it("aborts a database call in flight", async () => {
    const controller = new AbortController();
    const client = { run: () => new Promise<never>(() => { controller.abort(); }) };
    const model = scriptedModel({ turns: [{ content: "MATCH (p) RETURN p" }] });
    await expect(createGraphQuestionAnswerer({ client, model, schema: SCHEMA }).ask("Who?", { signal: controller.signal }))
      .rejects.toMatchObject({ code: "aborted" });
  });

  it("tells the model the LIMIT cap in the prompt and in a limit_too_large retry", async () => {
    const { client } = fakeGraph(() => PEOPLE);
    const model = scriptedModel({ turns: [{ content: "MATCH (p:Person) RETURN p.name LIMIT 500" }, { content: "MATCH (p:Person) RETURN p.name LIMIT 20" }] });
    await createGraphQuestionAnswerer({ client, model, schema: SCHEMA, maxRows: 20, answer: false }).ask("Top 500?");
    expect(promptOf(model.requests[0])).toContain("LIMIT must be at most 20");
    expect(promptOf(model.requests[1])).toMatch(/limit_too_large[^\n]*at most 20/);
  });

  it("refuses an oversized model reply without scanning it", async () => {
    const { client, calls } = fakeGraph(() => PEOPLE);
    const model = scriptedModel({ turns: [{ content: "```cypher\n" + "\n".repeat(100_000) + "x" }] });
    const started = performance.now();
    await expect(createGraphQuestionAnswerer({ client, model, schema: SCHEMA, maxAttempts: 1 }).ask("Who?"))
      .rejects.toMatchObject({ code: "refused", refusal: "too_long" });
    expect(performance.now() - started).toBeLessThan(500);
    expect(calls).toEqual([]);
  });

  it("introspects a Neo4j-compatible schema with fixed read-only statements once, and requires a schema otherwise", async () => {
    const { client, calls } = fakeGraph((statement) => statement.includes("db.labels") ? { fields: ["label"], values: [["Person"], ["Company"]] }
      : statement.includes("db.relationshipTypes") ? { fields: ["relationshipType"], values: [["WORKS_AT"]] }
        : statement.includes("nodeTypeProperties") ? { fields: ["nodeLabels", "propertyName", "propertyTypes"], values: [[["Person"], "name", ["String"]]] }
          : statement.includes("relTypeProperties") ? { fields: ["relType", "propertyName", "propertyTypes"], values: [[":`WORKS_AT`", "since", ["Long"]]] }
            : { fields: ["n"], values: [[1]] }, true);
    const model = scriptedModel({ turns: [{ content: "RETURN 1 AS n" }, { content: "RETURN 1 AS n" }] });
    const qa = createGraphQuestionAnswerer({ client, model, answer: false });
    await qa.ask("One?");
    await qa.ask("Again?");
    const introspection = calls.filter((call) => /db\./.test(call.statement));
    expect(introspection.length).toBeGreaterThanOrEqual(2);
    expect(introspection.every((call) => call.read && /^CALL db\.(labels|relationshipTypes|schema\.(nodeTypeProperties|relTypeProperties))\(\)/.test(call.statement))).toBe(true);
    expect(calls.filter((call) => call.statement.includes("db.labels"))).toHaveLength(1);
    const prompt = promptOf(model.requests[0]);
    for (const text of ["Person", "Company", "WORKS_AT", "name"]) expect(prompt).toContain(text);
    expect(() => createGraphQuestionAnswerer({ client, model, dialect: "kuzu" })).toThrow(TypeError);
  });

  it("accepts a schema function, reads it once, and bounds its size", async () => {
    let reads = 0;
    const { client } = fakeGraph(() => PEOPLE);
    const model = scriptedModel({ turns: [{ content: "MATCH (p) RETURN p.name" }, { content: "MATCH (p) RETURN p.name" }] });
    const qa = createGraphQuestionAnswerer({ client, model, answer: false, dialect: "memgraph", schema: async () => { reads += 1; return SCHEMA; } });
    await qa.ask("A?");
    await qa.ask("B?");
    expect(reads).toBe(1);
    const huge = createGraphQuestionAnswerer({ client, model: scriptedModel({ turns: [{ content: "x" }] }), schema: "x".repeat(40_000) });
    await expect(huge.ask("A?")).rejects.toMatchObject({ code: "schema_too_large" });
  });

  it("validates its options and reads only own fields", () => {
    const { client } = fakeGraph(() => PEOPLE);
    const model = scriptedModel({ turns: [{ content: "RETURN 1" }] });
    expect(() => createGraphQuestionAnswerer({ client, model, schema: SCHEMA, maxRows: 0 })).toThrow(RangeError);
    expect(() => createGraphQuestionAnswerer({ client, model, schema: SCHEMA, maxAttempts: 6 })).toThrow(RangeError);
    expect(() => createGraphQuestionAnswerer({ client: {} as never, model, schema: SCHEMA })).toThrow(TypeError);
    const inherited = Object.create({ maxRows: 0 }) as Record<string, unknown>;
    Object.assign(inherited, { client, model, schema: SCHEMA });
    expect(() => createGraphQuestionAnswerer(inherited as never)).not.toThrow();
  });
});
