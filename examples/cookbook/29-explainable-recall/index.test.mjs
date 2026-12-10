// Keyless test for cookbook 29. Run: node --test examples/cookbook/29-explainable-recall/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { InMemoryMemoryStore, MEMORY_EXPLAIN_ARITHMETIC_EPSILON, createExplainableMemoryStore, formatMemoryRecallExplanation } from "@omega/memory";
import { askOnCall, createIncidentMemory, createModel, explainRecall, fusedRanking, loadRecords, recallQueryFor } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const QUESTION = "Who should I page about etl-worker-3?";

async function explained({ store = createIncidentMemory() } = {}) {
  await loadRecords(store);
  const all = await store.list();
  const idOf = (prefix) => all.find((record) => record.content.startsWith(prefix)).id;
  const model = createModel();
  const result = await askOnCall(store, QUESTION, { model });
  const explanation = await explainRecall(store, result, QUESTION);
  return { store, model, result, explanation, idOf };
}

test("the explanation covers exactly the memories the agent was shown, in the same order", async () => {
  const { model, result, explanation, idOf } = await explained();

  assert.equal(model.calls, 1);
  assert.deepEqual(explanation.surfaced.map((row) => row.recordId), result.memoriesRecalled.map((record) => record.id));
  assert.deepEqual(explanation.surfaced.map((row) => row.recordId), [
    idOf("The Nightly ETL job failed"),
    idOf("Dana Reyes owns"),
    idOf("Dana Reyes prefers")
  ]);
  const shown = model.requests[0].messages[0].content;
  for (const row of explanation.surfaced) assert.ok(shown.includes(`[mem:${row.recordId}]`) && shown.includes(row.content));
  assert.doesNotMatch(shown, /PagerTree|Kubernetes|restart etl-worker-3/);
  assert.match(result.content, /^Page Dana Reyes, who owns the Nightly ETL job \[mem:[^\]]+\]\. Post updates in #data-oncall \[mem:[^\]]+\]\.$/);
});

test("every score is rebuilt term by term, and the terms add up to the score the ranker reported", async () => {
  const { explanation } = await explained();
  assert.equal(explanation.arithmeticReconciled, true);
  const [first, , third] = explanation.surfaced;

  assert.deepEqual(first.contributions.map(({ signal, raw, weight, points }) => [signal, raw, weight, points]), [
    ["keyword", 3, 2, 6],
    ["importance", 0.7, 1, 0.7],
    ["recency", 1, 1, 1],
    ["graph", 1, 4, 4],
    ["bm25", 1, 4, 4]
  ]);
  assert.equal(first.score, 15.7);
  assert.equal(first.accountedScore, 15.7);
  for (const row of explanation.surfaced) {
    const sum = row.contributions.reduce((total, term) => total + term.points, 0);
    assert.ok(Math.abs(sum - row.score) < 1e-5, `${row.content}: ${sum} vs ${row.score}`);
    assert.equal(row.arithmeticReconciled, true);
  }

  // The third memory shares no word with the question. Only the graph reached it: one hop, through Dana Reyes.
  assert.deepEqual(third.contributions.map((term) => term.signal), ["graph", "readmissionDecay"]);
  assert.deepEqual([third.association.hops, third.association.viaEntity, third.association.seedEntities], [1, "ent:proper:dana reyes", ["etl-worker-3"]]);
});

test("a BM25 term rebuilt from its rounded signal still reconciles", async () => {
  const { explanation } = await explained();
  const second = explanation.surfaced[1];
  const bm25 = second.contributions.find((term) => term.signal === "bm25");
  assert.equal(bm25.raw, 0.230696);
  assert.notEqual(second.unaccountedScore, 0);
  assert.ok(Math.abs(second.unaccountedScore) <= MEMORY_EXPLAIN_ARITHMETIC_EPSILON + 0.5e-6 * bm25.weight);
  assert.equal(second.arithmeticReconciled, true);
});

test("each surfaced memory says who wrote it, and the operation log names the actor", async () => {
  const { explanation } = await explained();
  for (const row of explanation.surfaced) {
    assert.deepEqual([row.provenance.source, row.provenance.writerAgentId, row.provenanceMissing], ["import", "runbook-importer", false]);
    assert.deepEqual(row.writeChain.map((entry) => [entry.kind, entry.actorUserId]), [["record.put", "sre-lead"]]);
  }
  assert.equal(explanation.unattributedCount, 0);

  // Without the stamping wrapper nothing attests the writer, and the explanation says so.
  const unstamped = await explained({ store: createExplainableMemoryStore(new InMemoryMemoryStore({ lexical: true, graph: true })) });
  assert.equal(unstamped.explanation.unattributedCount, 3);
  assert.equal(unstamped.explanation.surfaced.every((row) => row.provenanceMissing), true);
});

test("held-back memories are counted per gate over this tenant's records only; none carries content", async () => {
  const { explanation, idOf } = await explained();
  assert.deepEqual(explanation.withheldByGate, { expired: 1 });
  assert.deepEqual(explanation.withheld.map(({ recordId, gate }) => ({ recordId, gate })), [{ recordId: idOf("Until June"), gate: "expired" }]);
  assert.equal("content" in explanation.withheld[0], false);
  // The Globex note and Dana's private note are not even counted for this identity.
  assert.equal(explanation.withheldCrossTenantCount, undefined);
  assert.deepEqual([explanation.storeRecordCount, explanation.admittedCount], [5, 4]);

  const serialized = JSON.stringify(explanation);
  for (const secret of ["Kubernetes", "Sam Ortiz", "restart etl-worker-3", idOf("The Nightly ETL job at Globex"), idOf("My ETL on-call notes")]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
});

test("without the graph and BM25 legs the channel memory is never recalled, and the agent cannot answer", async () => {
  const { result, explanation } = await explained({ store: createIncidentMemory({ lexical: false, graph: false }) });
  assert.equal(explanation.surfaced.some((row) => row.content.includes("#data-oncall")), false);
  assert.deepEqual([...new Set(explanation.surfaced.flatMap((row) => row.contributions.map((term) => term.signal)))], ["keyword", "importance", "recency"]);
  assert.equal(result.content, "I don't know who is on call.");
});

test("with rank fusion on, each row is rebuilt from its fused legs and reconciles, matching the search diagnostics", async () => {
  const { store, result } = await explained();
  const query = recallQueryFor(result, QUESTION);

  const fusedExplanation = await store.explain({ ...query, retrieval: { rankFusion: "rrf" } });
  assert.equal(fusedExplanation.arithmeticReconciled, true);
  assert.equal(fusedExplanation.surfaced.every((row) => row.arithmeticReconciled === true), true);
  const [top, , channel] = fusedExplanation.surfaced;
  assert.ok(top.score < 1, "a fused rank score, not the added-up one");
  // One `fusion.<leg>` term per leg that returned the record, taken as published: weight 1, points = raw.
  assert.deepEqual(top.contributions.map((term) => term.signal).sort(), ["fusion.bm25", "fusion.graph", "fusion.lexical"]);
  assert.ok(top.contributions.every((term) => term.weight === 1 && term.points === term.raw));
  assert.deepEqual(channel.contributions.map((term) => term.signal), ["fusion.graph"]);
  for (const row of fusedExplanation.surfaced) {
    assert.ok(Math.abs(row.unaccountedScore) <= MEMORY_EXPLAIN_ARITHMETIC_EPSILON, `${row.content}: ${row.unaccountedScore}`);
  }

  // The same arithmetic, read straight off a diagnostic search: the explanation invents no term.
  const fused = await fusedRanking(store, query);
  assert.equal(fused[0].content, "The Nightly ETL job failed at 02:10 because the disk on etl-worker-3 was full.");
  assert.deepEqual(fused.map((row) => row.content), fusedExplanation.surfaced.map((row) => row.content));
  fused.forEach((row, index) => {
    assert.equal(row.fusion.method, "rrf");
    const sum = row.fusion.legs.reduce((total, leg) => total + leg.contribution, 0);
    assert.ok(Math.abs(sum - row.score) < 1e-6, `${sum} vs ${row.score}`);
    const terms = Object.fromEntries(fusedExplanation.surfaced[index].contributions.map((term) => [term.signal, term.points]));
    assert.deepEqual(terms, Object.fromEntries(row.fusion.legs.map((leg) => [`fusion.${leg.leg}`, leg.contribution])));
  });
  assert.deepEqual(fused[0].fusion.legs.map((leg) => leg.leg).sort(), ["bm25", "graph", "lexical"]);

  // Linear fusion reconciles the same way.
  const linear = await store.explain({ ...query, retrieval: { rankFusion: "linear" } });
  assert.equal(linear.arithmeticReconciled, true);
});

test("formatMemoryRecallExplanation renders the same explanation as a text block", async () => {
  const { explanation } = await explained();
  const text = formatMemoryRecallExplanation(explanation);
  assert.match(text, /^arithmeticReconciled=true unattributed=0$/m);
  assert.match(text, /^ {4}association: reached 1 hop\(s\) via "ent:proper:dana reyes" from seeds \[etl-worker-3\]$/m);
  assert.match(text, /^withheld: expired=1$/m);
});

test("node examples/cookbook/29-explainable-recall/index.mjs prints the answer and why each memory surfaced", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const script = fileURLToPath(new URL("./index.mjs", import.meta.url));
  const run = spawnSync(process.execPath, [script], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^answer: Page Dana Reyes, who owns the Nightly ETL job \[mem\]\. Post updates in #data-oncall \[mem\]\.$/m);
  assert.match(run.stdout, /^why these 3 memories \(arithmetic reconciled: true\):$/m);
  assert.match(run.stdout, /^ {4}keyword 3 x 2 \+ importance 0\.7 x 1 \+ recency 1 x 1 \+ graph 1 x 4 \+ bm25 1 x 4$/m);
  assert.match(run.stdout, /^ {4}reached 1 hop\(s\) via "ent:proper:dana reyes"$/m);
  assert.match(run.stdout, /^held back: expired=1; itemized expired; other tenants' records: not counted$/m);

  const full = spawnSync(process.execPath, [script, "--full"], { env, encoding: "utf8" });
  assert.equal(full.status, 0, full.stderr);
  assert.match(full.stdout, /^memory\.explain omega-memory-explain\/v1$/m);
  assert.match(full.stdout, /^ {4}chain: record\.put at \S+ by sre-lead$/m);
});
