// Keyless test for cookbook 25. Run: node --test examples/cookbook/25-multi-tenant-memory/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { InMemoryMemoryStore, verifiablyDeleteMemory } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import {
  answerFromMemory,
  askHelpdesk,
  createModel,
  memoryContext,
  offboardTenant,
  QUESTION,
  seedHelpdesk,
  visibleTo,
  whyWithheld
} from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

async function seededStore() {
  const store = new InMemoryMemoryStore();
  const seeded = await seedHelpdesk(store);
  return { store, seeded };
}

test("each tenant's run is shown its own records and nothing of the other tenant's", async () => {
  const { store } = await seededStore();
  const model = createModel();
  const alice = await askHelpdesk({ store, model, question: QUESTION, userId: "alice", orgId: "acme", sessionId: "ticket-1" });
  const dan = await askHelpdesk({ store, model, question: QUESTION, userId: "dan", orgId: "globex", sessionId: "ticket-2" });

  assert.equal(model.calls, 2);
  const shownToAlice = memoryContext(model.requests[0]);
  const shownToDan = memoryContext(model.requests[1]);
  assert.ok(shownToAlice.includes("Acme refund policy") && shownToAlice.includes("Alice wants refund updates by email."));
  assert.ok(!shownToAlice.includes("Globex") && !shownToAlice.includes("Dan"));
  assert.ok(shownToDan.includes("Globex refund policy") && shownToDan.includes("Dan wants refund updates by phone."));
  assert.ok(!shownToDan.includes("Acme") && !shownToDan.includes("Alice"));

  assert.deepEqual(alice.memoriesRecalled.map((record) => [record.scope, record.orgId]).sort(), [["org", "acme"], ["user", "acme"]]);
  assert.deepEqual(dan.memoriesRecalled.map((record) => [record.scope, record.orgId]).sort(), [["org", "globex"], ["user", "globex"]]);

  assert.equal(alice.content, "Acme refund policy: full refunds within 30 days of purchase. Updates go out by email.");
  assert.equal(dan.content, "Globex refund policy: no cash refunds, store credit within 14 days. Updates go out by phone.");
});

test("a run with no tenant ids recalls no tenant records; global records reach everyone", async () => {
  const { store } = await seededStore();
  const refund = scriptedModel({ id: "scripted-anonymous", turns: [answerFromMemory] });
  const anonymous = await askHelpdesk({ store, model: refund, question: QUESTION, sessionId: "kiosk-1" });
  // Recall finds nothing, so the block holds only the runtime's zero-hit abstention line.
  assert.equal(
    memoryContext(refund.requests[0]),
    "Memory context:\nIf the question requires a remembered fact missing from the conversation, reply exactly: not in memory"
  );
  assert.equal(anonymous.content, "I can't find a refund policy for your account.");

  // An orgId without a userId unlocks the org's records but no user's records.
  const orgOnly = await askHelpdesk({
    store,
    model: scriptedModel({ id: "scripted-org-only", turns: [answerFromMemory] }),
    question: QUESTION,
    orgId: "acme",
    sessionId: "kiosk-2"
  });
  assert.deepEqual(orgOnly.memoriesRecalled.map((record) => record.scope), ["org"]);
  assert.equal(orgOnly.content, "Acme refund policy: full refunds within 30 days of purchase.");

  const hours = await askHelpdesk({
    store,
    model: scriptedModel({ id: "scripted-hours", turns: ["See the hours above."] }),
    question: "What are your support hours?",
    sessionId: "kiosk-3"
  });
  assert.deepEqual(hours.memoriesRecalled.map((record) => [record.scope, record.content]), [
    ["global", "Support hours are 09:00 to 17:00 UTC, Monday to Friday."]
  ]);
});

test("the store refuses a record that lacks the tenant id its scope requires", async () => {
  const store = new InMemoryMemoryStore();
  await assert.rejects(store.put({ scope: "org", content: "orphan policy", tags: [], importance: 0.5 }), /an org-scoped record must carry orgId/);
  await assert.rejects(store.put({ scope: "user", orgId: "acme", content: "orphan note", tags: [], importance: 0.5 }), /a user-scoped record must carry ownerId/);
  assert.deepEqual(await store.list(), []);
});

test("whyWithheld names the gate that hid a record", async () => {
  const { seeded } = await seededStore();
  assert.deepEqual(whyWithheld(seeded.globexPolicy, { ownerId: "alice", orgId: "acme" }), {
    admitted: false,
    gate: "tenant_identity",
    detail: 'fail-closed tenant gate: "org" scope requires a matching tenant id on the query'
  });
  assert.equal(whyWithheld(seeded.globexPolicy, {}).gate, "tenant_identity");
  assert.equal(whyWithheld(seeded.danNote, { ownerId: "alice", orgId: "globex" }).gate, "tenant_identity");
  assert.deepEqual(whyWithheld(seeded.globexPolicy, { orgId: "globex" }), { admitted: true });
  assert.deepEqual(whyWithheld(seeded.supportHours, {}), { admitted: true });
});

test("store.list() crosses tenants; visibleTo() is one identity's view, global records included", async () => {
  const { store } = await seededStore();
  assert.deepEqual((await store.list("org")).map((record) => record.orgId).sort(), ["acme", "globex"]);
  assert.deepEqual((await store.list("user")).map((record) => record.ownerId).sort(), ["alice", "dan"]);

  const globex = await visibleTo(store, { orgId: "globex" });
  assert.deepEqual(globex.map((record) => [record.scope, record.orgId ?? null]).sort(), [["global", null], ["org", "globex"]]);
  const dan = await visibleTo(store, { orgId: "globex", ownerId: "dan" });
  assert.deepEqual(dan.map((record) => record.scope).sort(), ["global", "org", "user"]);
});

test("offboarding erases everything Globex owns, with receipts, and nothing else", async () => {
  const { store } = await seededStore();
  const model = createModel();
  await askHelpdesk({ store, model, question: QUESTION, userId: "alice", orgId: "acme", sessionId: "ticket-1" });
  await askHelpdesk({ store, model, question: QUESTION, userId: "dan", orgId: "globex", sessionId: "ticket-2" });
  assert.equal((await store.list()).length, 7);

  const receipts = await offboardTenant(store, { orgId: "globex", userIds: ["dan"] });
  assert.deepEqual(receipts.map((receipt) => receipt.scope).sort(), ["org", "session", "user"]);
  for (const receipt of receipts) {
    assert.equal(receipt.found, true);
    assert.equal(receipt.deleted, true);
    assert.equal(receipt.verified, true);
    // An InMemoryMemoryStore has no data key, so the receipt keeps no digest of the erased content.
    assert.equal("contentSha256" in receipt, false);
    assert.ok(receipt.auditEntriesRedacted >= 1);
    assert.equal(receipt.auditContentResidual, false);
    assert.equal(receipt.reason, "offboarding globex");
  }

  const left = await store.list();
  assert.equal(left.length, 4);
  assert.ok(!left.some((record) => record.orgId === "globex" || record.ownerId === "dan"));
  assert.ok(left.some((record) => record.scope === "global"));
  // The operation log no longer holds Globex's text either.
  const operations = JSON.stringify(await store.listOperations());
  assert.ok(!operations.includes("store credit") && !operations.includes("by phone"));

  // Acme is untouched; Globex's next run finds nothing.
  const after = scriptedModel({ id: "scripted-after", turns: [answerFromMemory, answerFromMemory] });
  const alice = await askHelpdesk({ store, model: after, question: QUESTION, userId: "alice", orgId: "acme", sessionId: "ticket-3" });
  const dan = await askHelpdesk({ store, model: after, question: QUESTION, userId: "dan", orgId: "globex", sessionId: "ticket-4" });
  assert.equal(alice.content, "Acme refund policy: full refunds within 30 days of purchase. Updates go out by email.");
  assert.equal(dan.content, "I can't find a refund policy for your account.");
});

test("the session record the runtime wrote for dan carries his orgId, so an orgId offboarding removes it", async () => {
  const { store } = await seededStore();
  const dan = await askHelpdesk({
    store,
    model: scriptedModel({ id: "scripted-dan", turns: [answerFromMemory] }),
    question: QUESTION,
    userId: "dan",
    orgId: "globex",
    sessionId: "ticket-2"
  });
  // The automatic write stamps the run's orgId beside the session, owner and agent.
  const [written] = dan.memoriesWritten;
  assert.deepEqual([written.scope, written.ownerId, written.sessionId, written.orgId], ["session", "dan", "ticket-2", "globex"]);

  await offboardTenant(store, { orgId: "globex", userIds: [] });
  const left = await store.list();
  assert.ok(!left.some((record) => record.id === written.id), "an orgId-only offboarding removes the session record too");
});

test("verifiablyDeleteMemory on an id that is already gone: found is false, verified is still true", async () => {
  const { store, seeded } = await seededStore();
  await offboardTenant(store, { orgId: "globex", userIds: ["dan"] });
  const again = await verifiablyDeleteMemory(store, seeded.globexPolicy.id);
  assert.equal(again.found, false);
  assert.equal(again.deleted, false);
  assert.equal(again.verified, true);
});

test("node examples/cookbook/25-multi-tenant-memory/index.mjs prints both answers and the offboarding", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^alice@acme: Acme refund policy: full refunds within 30 days of purchase\. Updates go out by email\.$/m);
  assert.match(run.stdout, /^dan@globex: Globex refund policy: no cash refunds, store credit within 14 days\. Updates go out by phone\.$/m);
  assert.match(run.stdout, /^Globex's policy, for alice@acme: admitted=false gate=tenant_identity$/m);
  assert.match(run.stdout, /^store\.list\("org"\) returns orgs: acme, globex$/m);
  assert.match(run.stdout, /^visible to org globex: org, global$/m);
  assert.match(run.stdout, /^offboarded globex: 3 records \(org, session, user\), all verified: true$/m);
  assert.match(run.stdout, /^left in store: 4 records, globex or dan data left: false$/m);
});
