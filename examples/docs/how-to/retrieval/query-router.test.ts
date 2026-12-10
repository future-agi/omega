// Query routing with no key and no network: a deterministic topic embedder stands in for a real
// embedding model, and a scripted provider stands in for the routing model.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { QueryRouterError } from "@omega/core";
import { createRoutes, main, routeByMeaning, routeWithModel, type RouterEmbedder } from "./query-router.js";

/** Words the stand-in embedder understands, each on one of three topic axes: docs, tickets, billing. */
const TOPICS: Record<string, number> = {
  install: 0, configure: 0, setup: 0, guides: 0, documentation: 0, key: 0, keys: 0, rotate: 0, rotation: 0, settings: 0,
  crash: 1, crashed: 1, error: 1, errors: 1, bug: 1, timeout: 1, timeouts: 1, upload: 1, export: 1, tickets: 1,
  invoice: 2, invoices: 2, refund: 2, refunds: 2, charge: 2, charges: 2, charged: 2, plan: 2, price: 2, prices: 2, billing: 2,
};

/** A deterministic embedder: one count per topic axis. Words it does not know add nothing. */
function topicEmbedder(): RouterEmbedder & { calls: string[][] } {
  const calls: string[][] = [];
  const embed = (text: string) => {
    const vector = [0, 0, 0];
    for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
      const axis = TOPICS[word];
      if (axis !== undefined) vector[axis]! += 1;
    }
    return vector;
  };
  return {
    calls,
    dimensions: 3,
    async embedBatch(texts) {
      calls.push([...texts]);
      return texts.map(embed);
    },
  };
}

/** A provider that answers each routing request with the next scripted reply. */
function scriptedProvider(...replies: string[]): ModelProvider & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    id: "scripted-router",
    supports: ["text"],
    requests,
    async generate(request): Promise<ModelResponse> {
      requests.push(request);
      return { content: replies.shift() ?? "" };
    },
  };
}

const ids = (docs: { id?: string }[]) => docs.map((doc) => doc.id);

if (process.argv.includes("--example")) {
  await main(topicEmbedder());
} else {
const { test } = await import("node:test");

const output = [
  "How do I rotate my API key? -> docs: rotate-key",
  "The upload fails with a timeout error -> tickets: T-981",
  "Why was I charged twice on my invoice? -> billing: refunds",
  "What's the weather like? -> docs (fallback): install",
];

test("each question goes to the source whose description is closest", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main(topicEmbedder());
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
});

test("the documented test-side command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/query-router.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});

test("documents carry the route that returned them", async () => {
  const embedder = topicEmbedder();
  const router = routeByMeaning(await createRoutes(embedder), embedder);
  const [doc] = await router.invoke("Why was I charged twice on my invoice?");
  assert.equal(doc!.metadata.route, "billing");
});

test("route descriptions are embedded once, then one embedding per question", async () => {
  const embedder = topicEmbedder();
  const routes = await createRoutes(embedder);
  const before = embedder.calls.length; // the two vector stores embed their documents
  const router = routeByMeaning(routes, embedder);
  await router.route("refund");
  await router.route("crash");
  const routing = embedder.calls.slice(before);
  assert.equal(routing.length, 3);
  assert.deepEqual(routing[0], routes.map((route) => route.description));
  assert.deepEqual(routing.slice(1), [["refund"], ["crash"]]);
});

test("a model can choose two sources; their results are fused and deduplicated", async () => {
  const provider = scriptedProvider(JSON.stringify({ routes: [
    { name: "tickets", reason: "the export crashed" },
    { name: "billing", reason: "they were charged" },
  ] }));
  const router = routeWithModel(await createRoutes(topicEmbedder()), provider);
  const docs = await router.invoke("I was charged again after the export crashed");
  assert.deepEqual(ids(docs), ["T-981", "refunds"]);
  assert.deepEqual(docs.map((doc) => doc.metadata.route), ["tickets", "billing"]);
  // One model call; the route names and descriptions are in the system message, the question is the user message.
  assert.equal(provider.requests.length, 1);
  const [system, user] = provider.requests[0]!.messages;
  assert.match(String(system!.content), /- tickets: Support tickets/);
  assert.equal(user!.content, "I was charged again after the export crashed");
});

test("a route name the model invents goes to the fallback", async () => {
  const router = routeWithModel(await createRoutes(topicEmbedder()), scriptedProvider('{"routes":["weather"]}'));
  assert.deepEqual(await router.route("Will it rain?"), { routes: [{ name: "docs" }], fallback: true });
});

test("without a fallback, an unroutable question rejects with a typed error that hides the question", async () => {
  const { createRouterRetriever, embeddingSelector } = await import("@omega/core");
  const embedder = topicEmbedder();
  const router = createRouterRetriever({ routes: await createRoutes(embedder), selector: embeddingSelector({ embedder, minScore: 0.3 }) });
  await assert.rejects(router.invoke("What's the weather like?"), (error: unknown) =>
    error instanceof QueryRouterError && error.code === "no_route" && !error.message.includes("weather"));
});
}
