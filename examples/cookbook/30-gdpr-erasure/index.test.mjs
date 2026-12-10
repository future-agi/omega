// Keyless test for cookbook 30. Run: node --test examples/cookbook/30-gdpr-erasure/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { FileMemoryStore, InMemoryMemoryStore, createMemoryRecord, summarizeMemoryDeletionReceipt, verifiablyDeleteMemory } from "@omega/memory";
import { readJsonLines, tempDir } from "../_shared/fixtures.mjs";
import { PHONE, REQUEST, chat, createModel, eraseSubject, eraseWithCli, openStore, seedStore, storeText, writeBackup } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;
// Each store keeps its data key in the keyfile beside it (`<file>.key`), which keyedDigest reads.
delete process.env.OMEGA_MEMORY_FILE_KEY;

const TELL = `My phone number is ${PHONE}. Text me when order 5521 ships.`;
const ASK = "What phone number do you have for me?";
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
// The receipt's digest is the HMAC-SHA256 of the plain SHA-256 hex, under a subkey of the store's data key
// (packages/memory/src/stores/memory-audit-digests.ts, memoryErasedDigester). The keyfile holds the key as one base64 line.
function keyedDigest(dir, text) {
  const key = Buffer.from(readFileSync(join(dir, ".omega", "memory.json.key"), "utf8").trim(), "base64");
  const subkey = createHmac("sha256", key).update("omega.memory.erased-digest.v1/contentSha256").digest();
  return createHmac("sha256", subkey).update(sha256(text)).digest("hex");
}

async function populated() {
  const dir = tempDir("omega-gdpr-test-");
  const store = openStore(dir);
  const model = createModel();
  const first = await chat(store, model, TELL);
  await seedStore(store);
  await writeBackup(store, join(dir, "backup.json"));
  const file = (name) => (name === ".omega/memory.json" ? storeText(dir) : readFileSync(join(dir, name), "utf8"));
  return { dir, store, model, first, file };
}

test("control: without erasure, the same session recalls the phone number", async () => {
  const { store, model, first } = await populated();
  assert.deepEqual(first.memoriesWritten.map((record) => [record.scope, record.ownerId, record.sessionId, record.content]), [["session", "alice", "chat-1", TELL]]);
  const again = await chat(store, model, ASK);
  assert.ok(model.requests[1].messages[0].content.includes(PHONE));
  assert.equal(again.content, `I have ${PHONE} on file for you.`);
});

test("every record she owns is erased with a receipt; the link between two of them goes too", async () => {
  const { dir, store } = await populated();
  const ownedBefore = (await store.list()).filter((record) => record.ownerId === "alice");
  assert.equal(ownedBefore.length, 3);

  const { receipts } = await eraseSubject(store, REQUEST, { logFile: join(dir, "erasure-log.jsonl") });
  assert.equal(receipts.length, 3);
  for (const receipt of receipts) {
    const original = ownedBefore.find((record) => record.id === receipt.recordId);
    assert.deepEqual([receipt.found, receipt.deleted, receipt.verified, receipt.auditContentResidual], [true, true, true, false]);
    assert.equal(receipt.contentSha256, keyedDigest(dir, original.content));
    assert.notEqual(receipt.contentSha256, sha256(original.content), "a plain hash would let anyone confirm a guess");
    // The record's put and its copy in the backup's snapshot.create entry, plus both entries of each cascaded link.
    assert.equal(receipt.auditEntriesRedacted, 2 + 2 * receipt.cascadedLinkIds.length);
    assert.deepEqual([receipt.reason, receipt.requestedBy], [REQUEST.reason, REQUEST.requestedBy]);
  }
  assert.equal(receipts.reduce((total, receipt) => total + receipt.cascadedLinkIds.length, 0), 1);
  assert.deepEqual(await store.listLinks(), []);
});

test("afterwards the file on disk holds none of her data, and nobody else's data was touched", async () => {
  const { dir, store, file } = await populated();
  await eraseSubject(store, REQUEST, { logFile: join(dir, "erasure-log.jsonl") });

  // The store file is sealed at rest, so it is read through the store (records, operation log, links).
  const raw = await file(".omega/memory.json");
  for (const secret of [PHONE, "alice.martins@example.com", "prefers phone calls"]) assert.equal(raw.includes(secret), false, secret);
  assert.equal(raw.includes("Bob prefers SMS."), true);

  const reopened = await new FileMemoryStore(join(dir, ".omega", "memory.json")).list();
  assert.deepEqual(reopened.map((record) => record.content).sort(), ["Alice Martins reported the invoice bug on 12 September.", "Bob prefers SMS."]);
  // The operation log keeps each erased record's entries, redacted to a short fingerprint.
  const ops = await store.listOperations();
  const redacted = ops.filter((op) => op.metadata?.redacted === true);
  assert.equal(redacted.length, 8);
  assert.ok(redacted.every((op) => !("after" in op) && !("before" in op)));
});

test("the erasure log proves what was removed without holding it", async () => {
  const { dir, store } = await populated();
  const logFile = join(dir, "erasure-log.jsonl");
  await eraseSubject(store, REQUEST, { logFile });
  const lines = readJsonLines(logFile);
  assert.equal(lines.length, 3);
  assert.ok(lines.every((line) => line.protocol === "omega-memory-deletion/v0" && /^[0-9a-f]{64}$/.test(line.contentSha256)));
  assert.equal(readFileSync(logFile, "utf8").includes(PHONE), false);
  assert.ok(lines.some((line) => line.contentSha256 === keyedDigest(dir, TELL)));
  assert.ok(lines.every((line) => line.contentSha256 !== sha256(TELL)));
});

test("a record that only names her is returned for review, not erased, and the CLI erases it after review", async () => {
  const { dir, store, file } = await populated();
  const { review } = await eraseSubject(store, REQUEST, { logFile: join(dir, "erasure-log.jsonl") });
  assert.deepEqual(review.map((record) => [record.scope, record.workspaceId, record.content]), [["workspace", "support", "Alice Martins reported the invoice bug on 12 September."]]);
  assert.equal((await file(".omega/memory.json")).includes("Alice Martins reported"), true);

  const receipt = eraseWithCli(dir, review[0].id, { reason: "reviewed", requestedBy: "dpo@shop.test" });
  assert.deepEqual(
    [receipt.recordId, receipt.scope, receipt.found, receipt.deleted, receipt.verified, receipt.auditEntriesRedacted],
    [review[0].id, "workspace", true, true, true, 2]
  );
  assert.equal(receipt.contentSha256, keyedDigest(dir, review[0].content));
  assert.equal((await file(".omega/memory.json")).includes("Alice Martins"), false);
});

test("after the erasure the assistant is shown nothing about her phone number, in the same session", async () => {
  const { dir, store, model } = await populated();
  await eraseSubject(store, REQUEST, { logFile: join(dir, "erasure-log.jsonl") });
  const after = await chat(openStore(dir), model, ASK);
  assert.equal(model.calls, 2);
  assert.equal(model.requests[1].messages[0].content.includes(PHONE), false);
  assert.equal(after.memoriesRecalled, undefined);
  assert.equal(after.content, "I don't have a phone number on file for you.");
});

test("a backup exported before the erasure still holds her data", async () => {
  const { dir, store, file } = await populated();
  await eraseSubject(store, REQUEST, { logFile: join(dir, "erasure-log.jsonl") });
  assert.equal(file("backup.json").includes(PHONE), true);
  assert.equal(file("backup.json").includes("alice.martins@example.com"), true);
});

test("trap: a wrong id returns found:false with verified:true, from the SDK and from the CLI", async () => {
  const { dir, store } = await populated();
  const miss = await verifiablyDeleteMemory(store, "mem_does_not_exist");
  assert.deepEqual([miss.found, miss.deleted, miss.verified], [false, false, true]);
  assert.equal((await store.list()).length, 5);

  const cliMiss = eraseWithCli(dir, "mem_does_not_exist", { reason: "typo", requestedBy: "dpo@shop.test" });
  assert.deepEqual([cliMiss.found, cliMiss.verified], [false, true]);
  // eraseSubject checks `found`, not only `verified`: a record that is gone by the time it is erased
  // (here: listed once, then absent) yields found:false, verified:true, and is refused, not logged.
  // The store scrubs its log (nothing to scrub here), as the file store does: a store that cannot scrub
  // its log never verifies (packages/memory/src/memory-deletion.ts:166-194), so found would not be tested.
  let listed = 0;
  const vanishing = { list: async () => (listed++ === 0 ? [{ id: "ghost", ownerId: "alice", content: "x", tags: [] }] : []), delete: async () => false, redactMemoryOperations: async () => 0 };
  await assert.rejects(eraseSubject(vanishing, REQUEST, { logFile: join(dir, "ghost.jsonl") }), /Erasure of ghost is incomplete: .*"found":false.*"verified":true/);
  assert.deepEqual(readJsonLines(join(dir, "ghost.jsonl")), []);
});

test("trap: delete(id), even with redactContent, leaves the content in the file's operation log", async () => {
  for (const options of [undefined, { redactContent: true }]) {
    const dir = tempDir("omega-gdpr-plain-");
    const store = openStore(dir);
    const record = await store.put(createMemoryRecord({ scope: "user", ownerId: "alice", content: `Phone ${PHONE}`, tags: [], importance: 0.5 }));
    assert.equal(await store.delete(record.id, options), true);
    assert.deepEqual(await store.list(), []);
    assert.equal((await storeText(dir)).includes(PHONE), true);
    // The delete entry's `beforeSha256` is a plain SHA-256 of the logged record, not the receipt's keyed digest; do not compare them.
    if (options) assert.match((await store.listOperations({ memoryId: record.id })).at(-1).metadata.beforeSha256, /^[0-9a-f]{64}$/);
  }
});

test("trap: with redactAuditContent:false the receipt is not verified and flags the content left in the log on disk", async () => {
  const dir = tempDir("omega-gdpr-optout-");
  const store = openStore(dir);
  const record = await store.put(createMemoryRecord({ scope: "user", ownerId: "alice", content: `Phone ${PHONE}`, tags: [], importance: 0.5 }));
  const receipt = await verifiablyDeleteMemory(store, record.id, { redactAuditContent: false });
  // Retained audit content prevents verification even though the record is gone.
  assert.deepEqual([receipt.found, receipt.verified, receipt.auditEntriesRedacted, receipt.auditContentResidual], [true, false, 0, true]);
  assert.match(summarizeMemoryDeletionReceipt(receipt), /AUDIT RESIDUAL ⚠ · VERIFY FAILED ✗$/);
  assert.equal((await storeText(dir)).includes(PHONE), true);
});

test("trap: cascadeLinks:false leaves a dangling link and verified:false; a store that cannot redact its log says so", async () => {
  const store = new InMemoryMemoryStore();
  const a = await store.put(createMemoryRecord({ scope: "user", ownerId: "alice", content: "A", tags: [], importance: 0.5 }));
  const b = await store.put(createMemoryRecord({ scope: "user", ownerId: "alice", content: "B", tags: [], importance: 0.5 }));
  await store.createLink({ sourceId: a.id, targetId: b.id, kind: "contradicts" });
  const dangling = await verifiablyDeleteMemory(store, a.id, { cascadeLinks: false });
  assert.deepEqual([dangling.deleted, dangling.danglingLinkIds.length, dangling.verified], [true, 1, false]);
  assert.match(summarizeMemoryDeletionReceipt(dangling), /DANGLING=1 · audit redacted=2 · VERIFY FAILED ✗$/);

  const records = new Map();
  const bare = {
    put: async (record) => (records.set("r1", { ...record, id: "r1" }), records.get("r1")),
    search: async () => [],
    list: async () => [...records.values()],
    delete: async (id) => records.delete(id)
  };
  await bare.put({ scope: "user", ownerId: "alice", content: "C", tags: [], importance: 0.5 });
  const residual = await verifiablyDeleteMemory(bare, "r1");
  assert.deepEqual([residual.verified, residual.auditContentResidual, residual.auditEntriesRedacted], [false, true, 0]);
  assert.match(summarizeMemoryDeletionReceipt(residual), /AUDIT RESIDUAL ⚠ · VERIFY FAILED ✗$/);
});

test("node examples/cookbook/30-gdpr-erasure/index.mjs erases, reviews, and shows what is left", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^before: the assistant stored 1 message from alice$/m);
  assert.equal(run.stdout.match(/^erased (session|user) record: keyed digest 64 hex, links cascaded [01], audit entries redacted [24], verified true$/gm)?.length, 3);
  // The linked profile note: its put, its snapshot copy and both entries of the cascaded link are scrubbed (README step 4).
  assert.match(run.stdout, /^erased user record: keyed digest 64 hex, links cascaded 1, audit entries redacted 4, verified true$/m);
  assert.match(run.stdout, /^erased session record: keyed digest 64 hex, links cascaded 0, audit entries redacted 2, verified true$/m);
  assert.match(run.stdout, /^for review \(workspace record, not hers\): Alice Martins reported the invoice bug on 12 September\.$/m);
  assert.match(run.stdout, /^cli: erased workspace record, found true, verified true$/m);
  assert.match(run.stdout, /^after: I don't have a phone number on file for you\.$/m);
  assert.match(run.stdout, /^phone number in \.omega\/memory\.json: false; in backup\.json: true$/m);
});
