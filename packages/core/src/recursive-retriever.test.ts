import { describe, expect, it as vitestIt } from "vitest";
import type * as Module from "./recursive-retriever.js";
import type { RecursiveQueryEngine } from "./recursive-retriever.js";
import { createRouterRetriever } from "./query-router.js";
import { createSubQuestionEngine } from "./sub-question-engine.js";
import { functionModel } from "./testing/scripted-model.js";
import type { Doc } from "./vector-store.js";

// Loaded inside each test rather than imported statically, so a missing module fails each test by name.
let mod: typeof Module;
const it = (name: string, test: () => Promise<void>) => vitestIt(name, async () => {
  mod = await import("./recursive-retriever.js");
  await test();
});

type Call = { id: string; query: string; signal: AbortSignal | undefined };

/** A retriever stand-in that records its calls and returns copies of `docs`. */
function retrieverOf(id: string, docs: unknown, calls: Call[]) {
  return {
    invoke: async (query: string, options?: { signal?: AbortSignal }) => {
      calls.push({ id, query, signal: options?.signal });
      return structuredClone(docs) as Doc[];
    }
  };
}

const plain = (id: string, text = `text of ${id}`): Doc => ({ id, pageContent: text, metadata: {} });
const link = (id: string, targetId: string, key = "indexId"): Doc => ({ id, pageContent: `summary ${id}`, metadata: { [key]: targetId } });
const ids = (docs: readonly Doc[]) => docs.map((doc) => doc.id);

async function rejection(promise: Promise<unknown>): Promise<Module.RecursiveRetrieverError> {
  try {
    await promise;
  } catch (error) {
    return error as Module.RecursiveRetrieverError;
  }
  throw new Error("expected a rejection");
}

describe("createRecursiveRetriever", () => {
  it("a linked index node is replaced by the results of its sub-retriever", async () => {
    const calls: Call[] = [];
    const retriever = mod.createRecursiveRetriever({
      root: "root",
      targets: {
        root: { retriever: retrieverOf("root", [link("s1", "chunks"), plain("p1")], calls) },
        chunks: { retriever: retrieverOf("chunks", [plain("c1"), plain("c2")], calls) }
      }
    });
    const result = await retriever.retrieve("what is x");
    expect(ids(result.documents)).toEqual(["c1", "c2", "p1"]);
    expect(result.visits).toBe(2);
    expect(result.dropped).toEqual({ cycles: 0, depthLimit: 0, duplicates: 0, overLimit: 0 });
    expect(ids(await retriever.invoke("what is x"))).toEqual(["c1", "c2", "p1"]);
    const node = mod.createIndexNode({ id: "i", text: "summary", targetId: "chunks", metadata: { year: 2025 } });
    expect(node).toEqual({ id: "i", pageContent: "summary", metadata: { year: 2025, indexId: "chunks" } });
    expect(mod.createIndexNode({ text: "t", targetId: "x" }, { linkKey: "target" }).metadata).toEqual({ target: "x" });
  });

  it("a linked query engine is asked the same query and its answer becomes one document with source ids", async () => {
    const asked: { question: string; signal: AbortSignal | undefined }[] = [];
    const queryEngine: RecursiveQueryEngine = {
      ask: async (question, options) => {
        asked.push({ question, signal: options?.signal });
        return { answer: "42 rows", sourceIds: ["t1", "t2"] };
      }
    };
    const calls: Call[] = [];
    const retriever = mod.createRecursiveRetriever({
      root: "root",
      targets: { root: { retriever: retrieverOf("root", [link("tbl", "sql")], calls) }, sql: { queryEngine } }
    });
    const result = await retriever.retrieve("how many rows");
    expect(asked.map((entry) => entry.question)).toEqual(["how many rows"]);
    expect(result.documents).toEqual([{
      id: "query-engine:sql",
      pageContent: "42 rows",
      metadata: { queryEngine: "sql", sourceIds: ["t1", "t2"], recursiveTrail: ["root", "sql"] }
    }]);
  });

  it("a node target replaces the index node with a copy of the stored node", async () => {
    const stored: Doc = { id: "n1", pageContent: "stored node", metadata: { deep: { a: 1 } } };
    const retriever = mod.createRecursiveRetriever({
      root: "root",
      targets: { root: { retriever: retrieverOf("root", [link("s", "node")], []) }, node: { node: stored } }
    });
    const first = (await retriever.invoke("q"))[0]!;
    expect(first).toMatchObject({ id: "n1", pageContent: "stored node", metadata: { deep: { a: 1 } } });
    (first.metadata.deep as { a: number }).a = 2;
    first.pageContent = "changed";
    expect(stored).toEqual({ id: "n1", pageContent: "stored node", metadata: { deep: { a: 1 } } });
    const second = (await retriever.invoke("q"))[0]!;
    expect(second.pageContent).toBe("stored node");
    expect((second.metadata.deep as { a: number }).a).toBe(1);
  });

  it("follows links through nested retrievers depth-first in rank order", async () => {
    const calls: Call[] = [];
    const retriever = mod.createRecursiveRetriever({
      root: "root",
      targets: {
        root: { retriever: retrieverOf("root", [plain("r1"), link("l1", "a"), link("l2", "b"), plain("r2")], calls) },
        a: { retriever: retrieverOf("a", [plain("a1"), link("al", "c"), plain("a2")], calls) },
        b: { retriever: retrieverOf("b", [plain("b1")], calls) },
        c: { retriever: retrieverOf("c", [plain("c1")], calls) }
      }
    });
    const result = await retriever.retrieve("q");
    expect(ids(result.documents)).toEqual(["r1", "a1", "c1", "a2", "b1", "r2"]);
    expect(calls.map((call) => call.id)).toEqual(["root", "a", "c", "b"]);
    expect(calls.every((call) => call.query === "q")).toBe(true);
    expect(result.documents.map((doc) => doc.metadata.recursiveTrail)).toEqual([
      ["root"], ["root", "a"], ["root", "a", "c"], ["root", "a"], ["root", "b"], ["root"]
    ]);
  });

  it("plain documents from the root pass through with their trail", async () => {
    const root: Doc[] = [{ id: "p", pageContent: "plain", metadata: { source: "kb" } }];
    const retriever = mod.createRecursiveRetriever({ root: "root", targets: { root: { retriever: retrieverOf("root", root, []) } } });
    const out = await retriever.invoke("q");
    expect(out).toEqual([{ id: "p", pageContent: "plain", metadata: { source: "kb", recursiveTrail: ["root"] } }]);
    const noTrail = mod.createRecursiveRetriever({
      root: "root", includeTrail: false, targets: { root: { retriever: retrieverOf("root", root, []) } }
    });
    expect(await noTrail.invoke("q")).toEqual([{ id: "p", pageContent: "plain", metadata: { source: "kb" } }]);
  });

  it("a link to an unknown target fails with unknown_target and no payload", async () => {
    const retriever = mod.createRecursiveRetriever({
      root: "root", targets: { root: { retriever: retrieverOf("root", [link("s", "secret-target-id")], []) } }
    });
    const error = await rejection(retriever.invoke("secret query text"));
    expect(error).toBeInstanceOf(mod.RecursiveRetrieverError);
    expect(error.code).toBe("unknown_target");
    expect(error.depth).toBe(1);
    expect(error.message).not.toContain("secret");
  });

  it("a second link to an already used target is dropped and counted", async () => {
    const calls: Call[] = [];
    const retriever = mod.createRecursiveRetriever({
      root: "root",
      targets: {
        root: { retriever: retrieverOf("root", [link("l1", "a"), link("l2", "a"), link("l3", "root")], calls) },
        a: { retriever: retrieverOf("a", [plain("a1"), link("back", "root")], calls) }
      }
    });
    const result = await retriever.retrieve("q");
    expect(ids(result.documents)).toEqual(["a1"]);
    expect(result.dropped.cycles).toBe(3);
    expect(calls.map((call) => call.id)).toEqual(["root", "a"]);
  });

  it("a link past maxDepth is dropped and counted", async () => {
    const calls: Call[] = [];
    const targets = {
      root: { retriever: retrieverOf("root", [link("l", "a"), plain("r")], calls) },
      a: { retriever: retrieverOf("a", [link("l", "b"), plain("a1")], calls) },
      b: { retriever: retrieverOf("b", [plain("b1")], calls) }
    };
    const shallow = await mod.createRecursiveRetriever({ root: "root", maxDepth: 2, targets }).retrieve("q");
    expect(ids(shallow.documents)).toEqual(["a1", "r"]);
    expect(shallow.dropped.depthLimit).toBe(1);
    expect(calls.map((call) => call.id)).toEqual(["root", "a"]);
    const deep = await mod.createRecursiveRetriever({ root: "root", maxDepth: 3, targets }).retrieve("q");
    expect(ids(deep.documents)).toEqual(["b1", "a1", "r"]);
    expect(deep.dropped.depthLimit).toBe(0);
  });

  it("a non-string or over-long link value fails with invalid_result", async () => {
    for (const value of [7, null, "", "x".repeat(129), { id: "a" }]) {
      const doc: Doc = { id: "s", pageContent: "s", metadata: { indexId: value } };
      const retriever = mod.createRecursiveRetriever({
        root: "root", targets: { root: { retriever: retrieverOf("root", [doc], []) }, a: { node: plain("a") } }
      });
      const error = await rejection(retriever.invoke("q"));
      expect(error.code).toBe("invalid_result");
    }
    const malformed = mod.createRecursiveRetriever({
      root: "root", targets: { root: { retriever: retrieverOf("root", [{ pageContent: 3, metadata: {} }], []) } }
    });
    expect((await rejection(malformed.invoke("q"))).code).toBe("invalid_result");
    const notArray = mod.createRecursiveRetriever({
      root: "root", targets: { root: { retriever: retrieverOf("root", "nope", []) } }
    });
    expect((await rejection(notArray.invoke("q"))).code).toBe("invalid_result");
    const engine = mod.createRecursiveRetriever({
      root: "root",
      targets: { root: { retriever: retrieverOf("root", [link("s", "e")], []) }, e: { queryEngine: { ask: async () => ({}) } } }
    });
    expect((await rejection(engine.invoke("q"))).code).toBe("invalid_result");
  });

  it("duplicate ids keep the first and results stop at maxResults", async () => {
    const calls: Call[] = [];
    const targets = {
      root: { retriever: retrieverOf("root", [plain("x", "first"), plain("x", "second"), plain("y"), link("l", "a"), plain("z")], calls) },
      a: { retriever: retrieverOf("a", [plain("a1")], calls) }
    };
    const all = await mod.createRecursiveRetriever({ root: "root", targets }).retrieve("q");
    expect(all.documents.map((doc) => doc.pageContent)).toEqual(["first", "text of y", "text of a1", "text of z"]);
    expect(all.dropped.duplicates).toBe(1);
    calls.length = 0;
    const capped = await mod.createRecursiveRetriever({ root: "root", maxResults: 2, targets }).retrieve("q");
    expect(ids(capped.documents)).toEqual(["x", "y"]);
    expect(capped.dropped.overLimit).toBe(2);
    expect(calls.map((call) => call.id)).toEqual(["root"]);
  });

  it("stops with max_visits_exceeded before the call past maxVisits", async () => {
    const calls: Call[] = [];
    const retriever = mod.createRecursiveRetriever({
      root: "root",
      maxVisits: 2,
      targets: {
        root: { retriever: retrieverOf("root", [link("l1", "a"), link("l2", "b")], calls) },
        a: { retriever: retrieverOf("a", [plain("a1")], calls) },
        b: { retriever: retrieverOf("b", [plain("b1")], calls) }
      }
    });
    const error = await rejection(retriever.invoke("q"));
    expect(error.code).toBe("max_visits_exceeded");
    expect(calls.map((call) => call.id)).toEqual(["root", "a"]);
  });

  it("an aborted signal stops before the next target call", async () => {
    const calls: Call[] = [];
    const controller = new AbortController();
    const root = {
      invoke: async (query: string, options?: { signal?: AbortSignal }) => {
        calls.push({ id: "root", query, signal: options?.signal });
        controller.abort(new Error("stop now"));
        return [link("l", "a")];
      }
    };
    const retriever = mod.createRecursiveRetriever({
      root: "root", targets: { root: { retriever: root }, a: { retriever: retrieverOf("a", [plain("a1")], calls) } }
    });
    await expect(retriever.invoke("q", { signal: controller.signal })).rejects.toThrow("stop now");
    expect(calls.map((call) => call.id)).toEqual(["root"]);
    const already = new AbortController();
    already.abort(new Error("early"));
    await expect(retriever.invoke("q", { signal: already.signal })).rejects.toThrow("early");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  it("an empty or over-long query fails with invalid_query", async () => {
    const retriever = mod.createRecursiveRetriever({ root: "root", targets: { root: { retriever: retrieverOf("root", [], []) } } });
    for (const query of ["", "   ", "q".repeat(mod.RECURSIVE_RETRIEVER_LIMITS.query + 1), 5 as unknown as string]) {
      const error = await rejection(retriever.invoke(query));
      expect(error.code).toBe("invalid_query");
      expect(error.message).not.toContain("qqqq");
    }
    expect(await retriever.invoke("q".repeat(mod.RECURSIVE_RETRIEVER_LIMITS.query))).toEqual([]);
  });

  it("a non-boolean includeTrail throws a TypeError with a fixed message", async () => {
    const targets = { root: { retriever: retrieverOf("root", [], []) } };
    for (const includeTrail of ["yes", 1, null, "secret-flag"]) {
      expect(() => mod.createRecursiveRetriever({ root: "root", targets, includeTrail } as never))
        .toThrowError(new TypeError("createRecursiveRetriever: includeTrail must be true or false."));
    }
    expect(() => mod.createRecursiveRetriever({ root: "root", targets, includeTrail: false })).not.toThrow();
    expect(() => mod.createRecursiveRetriever({ root: "root", targets, includeTrail: true })).not.toThrow();
  });

  it("invalid root, targets, limits and link keys throw invalid_options", async () => {
    const targets = { root: { retriever: retrieverOf("root", [], []) } };
    for (const bad of [{ root: "missing", targets }, { root: "root", targets: {} }, { root: "root", targets, maxDepth: 9 },
      { root: "root", targets, maxVisits: 0 }, { root: "root", targets, maxResults: 201 }, { root: "root", targets, linkKey: "bad key" },
      { root: "root", targets: { "bad id": targets.root } }, { root: "root", targets: { root: { node: plain("n") } } },
      { root: "root", targets: { root: { retriever: targets.root.retriever, node: plain("n") } } }]) {
      expect(() => mod.createRecursiveRetriever(bad as never)).toThrowError(mod.RecursiveRetrieverError);
    }
  });

  it("ignores options inherited from an Object.create base", async () => {
    const targets = { root: { retriever: retrieverOf("root", [plain("p"), plain("q")], []) } };
    const inherited = Object.create({ root: "root", targets, includeTrail: false, maxResults: 1 }) as Module.RecursiveRetrieverOptions;
    expect(() => mod.createRecursiveRetriever(inherited)).toThrowError(mod.RecursiveRetrieverError);
    const partial = Object.create({ includeTrail: false, maxResults: 1 }) as object;
    Object.assign(partial, { root: "root", targets });
    const retriever = mod.createRecursiveRetriever(partial as Module.RecursiveRetrieverOptions);
    const out = await retriever.invoke("q");
    expect(ids(out)).toEqual(["p", "q"]);
    expect(out[0]!.metadata.recursiveTrail).toEqual(["root"]);
    const inheritedLink = mod.createRecursiveRetriever({
      root: "root", targets: { root: { retriever: retrieverOf("root", [{ id: "s", pageContent: "s", metadata: Object.create({ indexId: "a" }) }], []) } }
    });
    expect(ids(await inheritedLink.invoke("q"))).toEqual(["s"]);
  });

  it("createIndexNode with a null or primitive input or options throws invalid_options", async () => {
    for (const [input, options] of [[null, undefined], [7, undefined], [{ text: "t", targetId: "x" }, null], [{ text: "t", targetId: "x" }, "k"]]) {
      let caught: unknown;
      try {
        mod.createIndexNode(input as never, options as never);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(mod.RecursiveRetrieverError);
      expect((caught as Module.RecursiveRetrieverError).code).toBe("invalid_options");
    }
  });

  it("a query engine answer with more than docsPerCall sourceIds fails with invalid_result", async () => {
    const limit = mod.RECURSIVE_RETRIEVER_LIMITS.docsPerCall;
    const build = (count: number) => mod.createRecursiveRetriever({
      root: "root",
      targets: {
        root: { retriever: retrieverOf("root", [link("s", "e")], []) },
        e: { queryEngine: { ask: async () => ({ answer: "a", sourceIds: Array.from({ length: count }, (_, index) => `s${index}`) }) } }
      }
    });
    const error = await rejection(build(limit + 1).invoke("q"));
    expect(error).toBeInstanceOf(mod.RecursiveRetrieverError);
    expect(error.code).toBe("invalid_result");
    const ok = await build(limit).invoke("q");
    expect((ok[0]!.metadata.sourceIds as string[]).length).toBe(limit);
  });

  it("the retriever works as a query router route and a sub-question source", async () => {
    const calls: Call[] = [];
    const retriever = mod.createRecursiveRetriever({
      root: "root",
      targets: {
        root: { retriever: retrieverOf("root", [link("l", "chunks")], calls) },
        chunks: { retriever: retrieverOf("chunks", [plain("c1", "Revenue was 12 million.")], calls) }
      }
    });
    const router = createRouterRetriever({
      routes: [{ name: "nested", description: "nested documents", retriever }],
      selector: { select: async () => [{ name: "nested" }] }
    });
    const routed = await router.invoke("revenue");
    expect(ids(routed)).toEqual(["c1"]);
    expect(routed[0]!.metadata.route).toBe("nested");

    const provider = functionModel({
      respond: (request) => {
        const prompt = String(request.messages[0]?.content);
        if (prompt.startsWith("Split the question")) return { content: JSON.stringify([{ source: "nested", question: "What was revenue?" }]) };
        if (prompt.startsWith("Context information")) return { content: "It was 12 million [1]." };
        return { content: "Revenue was 12 million [1]." };
      }
    });
    const engine = createSubQuestionEngine({ sources: [{ name: "nested", description: "nested documents", retriever }], model: provider });
    const answer = await engine.ask("What was revenue?");
    expect(answer.answer).toContain("12 million");
    expect(answer.sourceIds).toContain("c1");
  });

  vitestIt("the recursive retriever is exported from the package root", async () => {
    const core = await import("./index.js");
    const local = await import("./recursive-retriever.js");
    expect(core.createRecursiveRetriever).toBe(local.createRecursiveRetriever);
    expect(core.createIndexNode).toBe(local.createIndexNode);
    expect(core.RecursiveRetrieverError).toBe(local.RecursiveRetrieverError);
    expect(core.RECURSIVE_RETRIEVER_LIMITS).toBe(local.RECURSIVE_RETRIEVER_LIMITS);
  }, 60_000);
});
