// Keyless test for cookbook 34. Run: node --test examples/cookbook/34-portable-memory-and-byo-backend/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  InMemoryMemoryStore,
  exportPortableMemoryBundle,
  importPortableMemoryBundle,
  parsePortableMemoryBundle,
  serializePortableMemoryBundle,
  verifyPortableMemoryBundle,
  verifyPortableMemoryRecall
} from "@omega/memory";
import { tempDir } from "../_shared/fixtures.mjs";
import {
  JsonlMemoryStore,
  PROBE_QUERIES,
  TopThreeStore,
  createModel,
  exportBundle,
  measureRecall,
  moveInto,
  proveBackend,
  runPolicyDesk,
  seedSource
} from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const POLICY = "Invoices above 50000 USD need two approvers.";

async function exported() {
  const source = new InMemoryMemoryStore();
  await seedSource(source);
  return { source, ...(await exportBundle(source)) };
}

test("the export is a sealed bundle that verifies offline and carries recall probes", async () => {
  const { source, text, pinnedHash, bundle } = await exported();
  assert.equal(bundle.manifest.recordCount, 3);
  assert.deepEqual(bundle.manifest.scopes, ["org", "workspace"]);
  assert.equal(bundle.operations.length, 3); // the source's put operations travel too
  assert.equal(pinnedHash, bundle.seal.bundleHash);
  assert.deepEqual(verifyPortableMemoryBundle(bundle), { ok: true, checkedEntries: 3, violations: [] });

  // Each probe is the ordered ids the source returned for a query.
  const expected = (await source.search(PROBE_QUERIES[0])).map((hit) => hit.record.id);
  assert.deepEqual(bundle.manifest.recallProbes[0].expectedRecordIds, expected);
  // Serialization is stable: the same bundle gives the same bytes.
  assert.equal(serializePortableMemoryBundle(bundle), text);
});

test("a one-character edit, a dropped record or a re-sealed forgery does not get in", async () => {
  const { text, pinnedHash, bundle } = await exported();
  const dir = tempDir("omega-cookbook-34-test-");

  // Edit one record: verification names the record and the kind of damage, and nothing is imported.
  const edited = text.replace("50000 USD", "500000 USD");
  const parsed = parsePortableMemoryBundle(edited);
  assert.equal(parsed.bundle, undefined);
  const edit = parsed.verification.violations.find((violation) => violation.code === "content_hash_mismatch");
  assert.equal(edit.recordId, bundle.entries.find((entry) => entry.record.content === POLICY).recordId);
  const destination = await JsonlMemoryStore.open(join(dir, "refused.jsonl"));
  const refused = await importPortableMemoryBundle(JSON.parse(edited), destination);
  assert.deepEqual([refused.imported, refused.refused], [0, true]);
  assert.deepEqual(await destination.list(), []);

  // Drop a record: the chain breaks.
  const dropped = JSON.parse(text);
  dropped.entries.splice(1, 1);
  const codes = verifyPortableMemoryBundle(dropped).violations.map((violation) => violation.code);
  assert.ok(codes.includes("manifest_count_mismatch") && codes.includes("prev_hash_mismatch"), codes.join(","));

  // Re-seal edited records: the forgery verifies (the seal has no key), but its hash is not the pinned one.
  const forged = exportPortableMemoryBundle(
    bundle.entries.map((entry) => (entry.record.content === POLICY ? { ...entry.record, content: "Invoices above 500000 USD need two approvers." } : entry.record)),
    { exporterId: "ops@acme", recallProbes: bundle.manifest.recallProbes }
  );
  assert.equal(verifyPortableMemoryBundle(forged).ok, true);
  const moved = await moveInto(serializePortableMemoryBundle(forged), destination, pinnedHash);
  assert.equal(moved.refused, true);
  assert.equal(moved.reason, "bundle hash does not match the pinned hash");
  assert.deepEqual(await destination.list(), []);
});

test("the JSONL backend keeps ids, timestamps and deletes across a reopen", async () => {
  const file = join(tempDir("omega-cookbook-34-test-"), "store.jsonl");
  const store = await JsonlMemoryStore.open(file);
  const kept = await store.put({ scope: "org", orgId: "acme", content: "Keep me.", tags: [], importance: 0.5 });
  const gone = await store.put({ scope: "org", orgId: "acme", content: "Delete me.", tags: [], importance: 0.5 });
  assert.equal(await store.delete(gone.id), true);

  const reopened = await JsonlMemoryStore.open(file, {}, "acme");
  assert.deepEqual(await reopened.list(), [kept]);
  const hits = await reopened.search({ text: "keep", scopes: ["org"], orgId: "acme" });
  assert.deepEqual(hits.map((hit) => hit.record.id), [kept.id]);
});

test("reopening organization records without naming the organization is still refused", async () => {
  const file = join(tempDir("omega-cookbook-34-test-"), "store.jsonl");
  const store = await JsonlMemoryStore.open(file);
  await store.put({ scope: "org", orgId: "acme", content: "Keep me.", tags: [], importance: 0.5 });
  await assert.rejects(JsonlMemoryStore.open(file), { name: "MemorySnapshotOrgRehomeError" });
});

test("the conformance kit passes the JSONL backend and fails one that caps results at three", async () => {
  const dir = tempDir("omega-cookbook-34-test-");
  const pass = await proveBackend(dir, JsonlMemoryStore);
  assert.equal(pass.verdict, "PASS");
  assert.equal(pass.legsMode, "full");
  assert.equal(pass.canaryFired, true); // the leak detector was shown to fire on a planted leak
  assert.equal(pass.worlds.find((world) => world.world === "REAL").leaks, 0);
  assert.deepEqual(pass.arms.find((arm) => arm.arm === "base"), { arm: "base", expected: "identical", identical: true, scoresIdentical: true, ok: true, deltaQueries: 0 });
  // list and delete called for one tenant answer as the reference does: the store forwards { identity } to its index.
  assert.deepEqual(pass.arms.filter((arm) => arm.arm === "identity-list" || arm.arm === "identity-delete").map((arm) => arm.ok), [true, true]);

  const fail = await proveBackend(dir, TopThreeStore);
  assert.equal(fail.verdict, "FAIL");
  assert.deepEqual(fail.reasons, ["arm base expected identical and observed different", "arm gist expected identical and observed different"]);
  assert.ok(fail.arms.find((arm) => arm.arm === "base").deltaQueries > 0);
});

test("the move imports every record, replays the probes, and survives a reopen", async () => {
  const { source, text, pinnedHash, bundle } = await exported();
  const file = join(tempDir("omega-cookbook-34-test-"), "acme.jsonl");
  const moved = await moveInto(text, await JsonlMemoryStore.open(file), pinnedHash);

  assert.deepEqual([moved.imported, moved.refused], [3, false]);
  assert.equal(moved.recall.ok, true);
  assert.deepEqual(moved.recall.probes.map((probe) => probe.actualContents), [[POLICY], ["Northwind invoices arrive on the 1st of each month."]]);

  // Import mints new ids; what must survive is the content and its rank order.
  const destination = await JsonlMemoryStore.open(file, {}, "acme");
  const sourceIds = new Set((await source.list()).map((record) => record.id));
  const moved3 = await destination.list();
  assert.equal(moved3.length, 3);
  assert.ok(moved3.every((record) => !sourceIds.has(record.id)));
  assert.deepEqual(moved3.map((record) => record.content).sort(), (await source.list()).map((record) => record.content).sort());
  assert.equal((await verifyPortableMemoryRecall(bundle, destination)).ok, true);
});

test("the held-out eval shows which legs the backend needs", async () => {
  const dir = tempDir("omega-cookbook-34-test-");
  const keyword = await measureRecall(dir, {});
  const graphKeyword = await measureRecall(dir, { graph: true });
  const graphHybrid = await measureRecall(dir, { graph: true }, { mode: "hybrid" });

  // 7 scored questions (the two isolation questions are negative and skipped by recall scoring).
  assert.deepEqual(keyword.skipped, ["iso-1", "iso-2"]);
  assert.ok(Math.abs(keyword.recallAt5 - 5 / 7) < 1e-9, String(keyword.recallAt5));
  assert.equal(keyword.byType["graph-join"], 0);
  assert.ok(Math.abs(graphKeyword.recallAt5 - 5 / 7) < 1e-9, String(graphKeyword.recallAt5));
  assert.equal(graphHybrid.recallAt5, 1);
  assert.equal(graphHybrid.byType["graph-join"], 1);
});

test("the agent answers from the new backend exactly what the old store held", async () => {
  const { source, text, pinnedHash } = await exported();
  const file = join(tempDir("omega-cookbook-34-test-"), "acme.jsonl");
  await moveInto(text, await JsonlMemoryStore.open(file), pinnedHash);

  const model = createModel();
  const run = await runPolicyDesk({ store: await JsonlMemoryStore.open(file, {}, "acme"), model });
  assert.equal(model.calls, 2);
  assert.equal(model.requests[1].toolChoice, "none");
  const fromSource = (await source.search({ text: "invoice approvers", scopes: ["org"], orgId: "acme", limit: 3 })).map((hit) => hit.record.content);
  assert.deepEqual(run.toolResults[0].content.policies, fromSource);
  assert.equal(run.content, `Policy: ${POLICY}`);
});

test("node examples/cookbook/34-portable-memory-and-byo-backend/index.mjs prints every proof", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^exported 3 records, 2 recall probes; pinned hash [0-9a-f]{12}…$/m);
  assert.match(run.stdout, /^tampered copy: refused=true, imported 0: content_hash_mismatch, entry_hash_mismatch, bundle_hash_mismatch$/m);
  assert.match(run.stdout, /^conformance JsonlMemoryStore: PASS, canary fired: true$/m);
  assert.match(run.stdout, /^conformance TopThreeStore: FAIL, canary fired: true \(arm base expected identical and observed different; arm gist expected identical and observed different\)$/m);
  assert.match(run.stdout, /^moved: imported 3; recall probes matched 2\/2; after reopen ok=true$/m);
  assert.match(run.stdout, /^held-out recall@5: default 0\.714, graph 0\.714, graph \+ hybrid 1\.000$/m);
  assert.match(run.stdout, /^agent: Policy: Invoices above 50000 USD need two approvers\.$/m);
});
