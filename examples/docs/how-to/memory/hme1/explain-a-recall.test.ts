// The how-to's outcome: the signals on a result, an explanation whose terms add up to each score and
// that names the gate behind every withheld record, and, for an agent run, an explanation of exactly
// the records the runtime put in front of the model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { assembleContextPack, runAgent, type AgentSpec } from "@omega/core";
import { explainMemoryRecall, type MemoryPolicy, type MemoryQuery } from "@omega/memory";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { agentRecallQuery, main, oncallMemory, QUERY } from "./explain-a-recall.ts";

test("the page's output: signals, the rebuilt scores and the withheld gates", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "top: Dana Reyes owns the Nightly ETL job and is on call this week.",
    "  reason: Matched 7 keyword tokens with importance and recency weighting.",
    '  signals: {"mode":"keyword","matchedTokens":["is","on","call","the","nightli","etl","job"],' +
      '"keywordOverlap":7,"importance":0.6,"recency":1}',
    "#1 15.60 = keyword 7 x 2 + importance 0.6 x 1 + recency 1 x 1",
    "#2 9.70 = keyword 4 x 2 + importance 0.7 x 1 + recency 1 x 1",
    'reconciled: true, withheld: {"expired":1}, other tenants: not counted'
  ]);
});

test("without includeDiagnostics a keyword result carries no signals", async () => {
  const store = await oncallMemory();
  const [plain] = await store.search(QUERY);
  assert.equal(plain?.signals, undefined);
});

test("the expired note is itemized; the other tenant's note is not even counted", async (t) => {
  t.mock.method(console, "log", () => {});
  const { explanation, report } = await main();
  assert.equal(explanation.admittedCount, 3, "the lunch note was admitted and ranked out by limit 2");
  assert.deepEqual(explanation.withheld.map((item) => item.gate), ["expired"]);
  assert.equal(JSON.stringify(explanation).includes("Sam Ortiz"), false);
  const lines = report.split("\n");
  assert.equal(lines[0], "memory.explain omega-memory-explain/v1");
  assert.equal(lines[2], "store=4 admitted=3 surfaced=2");
  assert.equal(lines.at(-1), "withheld: expired=1");
});

// A store without the optional selector capability sees the ranking query itself, without
// a run-bound model selector. Capture it before comparing; matching result ids alone can hide drift.
async function assertRankingQueryParity(policy: MemoryPolicy, question = QUERY.text) {
  const store = await oncallMemory();
  const searched: MemoryQuery[] = [];
  const memory = {
    put: store.put.bind(store), list: store.list.bind(store), delete: store.delete.bind(store),
    search(query: MemoryQuery) { searched.push(query); return store.search(query); }
  };
  const run = { orgId: "acme", sessionId: "incident-7" };
  const { result } = await withReplay(
    { exchanges: [replyExchange(MODELS.openai, { text: "Page Dana Reyes." })] },
    () => runAgent({ name: "On-call desk", instructions: "Answer from memory.", model: MODELS.openai, memory: policy },
      question, { memory, run })
  );
  assert.deepEqual(searched, [agentRecallQuery(question, policy, { ...run, agentId: result.agentId })]);
}

test("agentRecallQuery matches the runtime ranking query when retrieval and topK are omitted", async () => {
  const base: MemoryPolicy = { enabled: true, scopes: ["org"] };
  // Even a non-enumerable empty policy opts out. An exact plan takes precedence over a policy mode.
  await assertRankingQueryParity(Object.defineProperty({ ...base }, "retrieval", { value: {} }));
  await assertRankingQueryParity({ ...base, retrieval: { mode: "hybrid" } }, '"Nightly ETL"');
  await assertRankingQueryParity(base);
});

test("agentRecallQuery keeps the runtime default for a retrieval object holding only assembly options", async () => {
  const base: MemoryPolicy = { enabled: true, scopes: ["org"] };
  for (const retrieval of [{ budgetFirstRecall: true }, { strictAnswerSupport: true }, { answerFromRecalledEvidence: true },
    { budgetFirstRecall: true, answerFromRecalledEvidence: false, strictAnswerSupport: true }]) {
    await assertRankingQueryParity({ ...base, retrieval });
  }
  // With a ranking key beside it, the object is an explicit policy again.
  await assertRankingQueryParity({ ...base, retrieval: { mode: "keyword", answerFromRecalledEvidence: false } });
});

// Direct assembly (the `omega context` commands' path) also takes a maxEntries option. Without topK it
// sets the search limit ahead of the retrieval-dependent default, so the explanation must use it too.
async function assertAssemblyQueryParity(policy: MemoryPolicy, maxEntries: number) {
  const store = await oncallMemory();
  const searched: MemoryQuery[] = [];
  const memory = {
    put: store.put.bind(store), list: store.list.bind(store), delete: store.delete.bind(store),
    search(query: MemoryQuery) { searched.push(query); return store.search(query); }
  };
  const agent: AgentSpec = { id: "on-call-desk", name: "On-call desk", instructions: "Answer from memory.",
    model: MODELS.openai, memory: policy };
  const run = { orgId: "acme", sessionId: "incident-7" };
  await assembleContextPack({ memory, agent, input: { input: QUERY.text, ...run }, options: { maxEntries },
    context: { runId: "explain", traceId: "explain", agent, ...run } });
  const query = agentRecallQuery(QUERY.text, policy, { ...run, agentId: agent.id }, { maxEntries });
  assert.equal(query.limit, maxEntries);
  assert.deepEqual(searched, [query]);
}

test("agentRecallQuery uses maxEntries without topK when retrieval is omitted", async () => {
  await assertAssemblyQueryParity({ enabled: true, scopes: ["org"] }, 3);
});

test("agentRecallQuery uses maxEntries without topK when retrieval is {}", async () => {
  await assertAssemblyQueryParity({ enabled: true, scopes: ["org"], retrieval: {} }, 3);
});

test("agentRecallQuery keeps topK ahead of maxEntries", async () => {
  const policy: MemoryPolicy = { enabled: true, scopes: ["org"], topK: 2 };
  const query = agentRecallQuery(QUERY.text, policy, { agentId: "a", sessionId: "s" }, { maxEntries: 3 });
  assert.equal(query.limit, 2);
});

test("agentRecallQuery ignores a retrieval getter just as runtime recall does", async () => {
  const policy: MemoryPolicy = { enabled: true, scopes: ["org"], get retrieval(): never {
    throw new Error("retrieval getter must not run");
  } };
  await assertRankingQueryParity(policy);
});

test("agentRecallQuery explains exactly what an agent run recalled", async () => {
  const store = await oncallMemory();
  const policy: MemoryPolicy = { enabled: true, scopes: ["org"], topK: 2 };
  const question = "Who is on call for the Nightly ETL job?";
  // More notes match than topK: 2 keeps, so the agent's recall first asks the model which to keep. The
  // reply names the two that recall ranked highest, in order, and the answer call comes second.
  const select = replyExchange(MODELS.openai, { id: "select", text: "[m1]\n[m2]" }, {
    userIncludes: ["Choose the 2 memories most useful for answering the question."]
  });
  const { result, requests } = await withReplay(
    { exchanges: [select, replyExchange(MODELS.openai, { text: "Page Dana Reyes." })] },
    () => runAgent(
      { name: "On-call desk", instructions: "Answer from memory.", model: "openai:gpt-4o-mini", memory: policy },
      question,
      { memory: store, run: { orgId: "acme", sessionId: "incident-7" } }
    )
  );
  const recalled = (result.memoriesRecalled ?? []).map((record) => record.id);
  assert.equal(recalled.length, 2);
  assert.equal(requests.length, 2);
  assert.match(requests[1]!.view.system, /Dana Reyes owns the Nightly ETL job/);

  const query = agentRecallQuery(question, policy, {
    agentId: result.agentId, sessionId: result.sessionId, orgId: "acme"
  });
  const explanation = await explainMemoryRecall(store, query);
  assert.deepEqual(explanation.surfaced.map((row) => row.recordId), recalled);
  assert.equal(explanation.arithmeticReconciled, true);
});
