// Keyless test for cookbook 33. Run: node --test examples/cookbook/33-team-memory-with-review/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { buildMemoryContradictionQueue, resolveMemoryContradiction, writeInstitutionalMemory } from "@omega/memory";
import { tempDir } from "../_shared/fixtures.mjs";
import {
  LEAD,
  NEW_RULE,
  NODES,
  approve,
  createModel,
  openContradictions,
  openInstitution,
  openTeamMemory,
  resolveAsChanged,
  rulesAsOf,
  runApBot,
  seedEarlierRule,
  setUpTeam
} from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const OLD_RULE = "Vendor invoices above 10,000 USD need a second approver.";
const TEAM_NOTE = "Quarter close is on the 3rd business day.";
const AP_NOTE = "Invoice INV-204 for 62,000 USD from Northwind was paid with one approver.";
const AUDIT_NOTE = "Audit sample: 3 of 40 invoices over 50,000 USD had one approver.";
const texts = (view) => view.entries.map((entry) => entry.text);

async function setup() {
  const dir = tempDir("omega-cookbook-33-test-");
  const { service, eventLog } = openTeamMemory(dir);
  setUpTeam(service);
  const institution = openInstitution(dir);
  await seedEarlierRule(institution);
  institution.queue.propose({ content: NEW_RULE, proposedBy: { kind: "agent", id: "audit-bot" }, proposedScope: "org" });
  return { dir, service, eventLog, institution };
}

test("grants decide who reads and writes which node, and they survive a reopen", async () => {
  const { dir, service, eventLog } = await setup();

  // The service forces the node's scope and the principal as producer on every write.
  const apNote = eventLog.list().find((event) => event.content?.text === AP_NOTE);
  assert.equal(apNote.scope.id, NODES.apBot);
  assert.equal(apNote.scope.agentId, "ap-bot");
  assert.equal(apNote.producer.id, "ap-bot");

  // An agent reads the team node plus the descendants it holds read on: its own notes, not the audit bot's.
  assert.deepEqual(texts(service.read("ap-bot", { node: NODES.team })).sort(), [AP_NOTE, TEAM_NOTE].sort());
  assert.throws(() => service.read("ap-bot", { node: NODES.auditBot }), (error) => error.code === "MMS_ACCESS_DENIED");
  assert.throws(
    () => service.write({ id: "ap-bot", source: "tool" }, NODES.team, { kind: "lesson", content: { text: "x" } }),
    (error) => error.code === "MMS_ACCESS_DENIED" && /no write grant for ap-bot/.test(error.message)
  );
  // Only a super-admin changes grants.
  assert.throws(() => service.grant("ap-bot", NODES.team, "ap-bot", ["write"]), (error) => error.code === "MMS_NOT_ADMIN");

  // The lead's inherited grant reaches every agent node under the team.
  assert.deepEqual(texts(service.read(LEAD.id, { node: NODES.team })).sort(), [AP_NOTE, AUDIT_NOTE, TEAM_NOTE].sort());
  assert.equal(service.evaluateAccess(LEAD.id, NODES.auditBot, "read").grantedVia, NODES.team);

  // A new service over the same directory rebuilds the tree, the grants and the content.
  eventLog.close?.();
  const reopened = openTeamMemory(dir).service;
  assert.deepEqual(texts(reopened.read("ap-bot", { node: NODES.team })).sort(), [AP_NOTE, TEAM_NOTE].sort());
  assert.throws(() => reopened.read("ap-bot", { node: NODES.auditBot }), (error) => error.code === "MMS_ACCESS_DENIED");
  assert.equal(reopened.evaluateAccess("audit-bot", NODES.auditBot, "write").allowed, true);
});

test("the agent is shown only what it may read, and its proposal joins the audit bot's", async () => {
  const { service, institution } = await setup();
  const model = createModel();
  const run = await runApBot({ service, queue: institution.queue, model });

  assert.equal(model.calls, 2);
  const system = model.requests[0].messages.find((message) => message.role === "system").content;
  assert.match(system, /Quarter close is on the 3rd business day\./);
  assert.match(system, /INV-204 for 62,000 USD/);
  assert.doesNotMatch(system, /Audit sample/);

  const [proposal] = run.toolResults;
  assert.equal(proposal.ok, true);
  assert.deepEqual(proposal.content, { candidateId: "mpq_0002", status: "pending", occurrences: 2 });
  const candidate = institution.queue.get("mpq_0002");
  assert.equal(candidate.proposedBy.id, "audit-bot"); // the first proposer; the count carries the rest
  assert.equal(candidate.content, NEW_RULE);
});

test("only a person can approve, and only an approved rule reaches the institutional store", async () => {
  const { service, institution } = await setup();
  await runApBot({ service, queue: institution.queue });
  const { queue, knowledge } = institution;

  assert.throws(
    () => queue.decide({ candidateId: "mpq_0002", verdict: "approve", reviewer: { kind: "agent", id: "ap-bot" }, authenticatedCaller: { id: "ap-bot" } }),
    (error) => error.code === "memory_review_requires_human"
  );
  assert.equal(queue.get("mpq_0002").status, "pending");

  const record = await approve(institution, "mpq_0002");
  assert.equal(record.content, NEW_RULE);
  assert.equal(record.scope, "org");
  assert.equal(record.orgId, "acme");
  assert.equal(record.importance, 0.95);
  assert.ok(record.tags.includes("institutional"));
  assert.equal(record.metadata.institutional.approvedBy.id, LEAD.id);
  assert.equal(record.metadata.institutional.occurrences, 2);
  assert.equal(record.metadata.institutional.decisionReceiptId, "mpq_0002#1");

  // A decided candidate is not silently re-decided, and a rejected one never reaches the store.
  assert.throws(() => queue.decide({ candidateId: "mpq_0002", verdict: "reject", reviewer: LEAD, authenticatedCaller: { id: LEAD.id } }), (error) => error.code === "memory_promotion_invalid_state");
  const other = queue.propose({ content: "Pay every invoice on receipt.", proposedBy: { kind: "agent", id: "ap-bot" }, proposedScope: "org" });
  const rejected = queue.decide({ candidateId: other.id, verdict: "reject", reviewer: LEAD, authenticatedCaller: { id: LEAD.id } });
  await assert.rejects(writeInstitutionalMemory(knowledge, rejected, { tenancy: { orgId: "acme" } }), (error) => error.code === "memory_promotion_invalid_state");

  // An org-scoped rule with no org id is refused rather than stored where no query can reach it.
  const unscoped = queue.propose({ content: "Refunds need a ticket number.", proposedBy: { kind: "agent", id: "ap-bot" }, proposedScope: "org" });
  const ok = queue.decide({ candidateId: unscoped.id, verdict: "approve", reviewer: LEAD, authenticatedCaller: { id: LEAD.id } });
  await assert.rejects(writeInstitutionalMemory(knowledge, ok), (error) => error.code === "memory_promotion_tenant_missing");

  // Every decision is on one hash chain: Lee's approval, Dana's approval, the rejection, the second approval.
  assert.deepEqual(queue.verify(), { ok: true, checked: 4 });
  const hits = await knowledge.search({ text: "vendor invoices second approver", scopes: ["org"], orgId: "acme" });
  assert.deepEqual(hits.map((hit) => hit.record.content).sort(), [NEW_RULE, OLD_RULE].sort());
});

test("a contradiction is briefed for a person, and the resolution dates the change", async () => {
  const { service, institution } = await setup();
  await runApBot({ service, queue: institution.queue });
  const { knowledge } = institution;
  await approve(institution, "mpq_0002");

  const [brief, ...rest] = await openContradictions(knowledge);
  assert.deepEqual(rest, []);
  assert.equal(brief.older.content, OLD_RULE);
  assert.equal(brief.newer.content, NEW_RULE);
  assert.deepEqual([brief.onlyInOlder, brief.onlyInNewer], [["10"], ["50"]]);
  assert.equal(brief.machineCanDecide, false);

  assert.throws(
    () => resolveMemoryContradiction({ brief, reviewer: { kind: "agent", id: "ap-bot" }, resolution: "newer_supersedes_older", authenticatedCaller: { id: "ap-bot" } }),
    (error) => error.code === "memory_review_requires_human"
  );

  const result = await resolveAsChanged(knowledge, brief, "2026-07-01T00:00:00.000Z");
  assert.equal(result.receipt.decidedBy.id, LEAD.id);
  const [link] = await knowledge.listLinks();
  assert.equal(link.kind, "updates");
  assert.equal(link.metadata.briefId, brief.id);
  assert.equal(link.metadata.validFrom, "2026-07-01T00:00:00.000Z");

  assert.deepEqual(await rulesAsOf(knowledge, "2026-06-15T00:00:00.000Z"), [OLD_RULE]);
  assert.deepEqual(await rulesAsOf(knowledge, "2026-07-15T00:00:00.000Z"), [NEW_RULE]);
  // Both rules stay stored, and plain recall does not read the resolution: it still returns both.
  assert.equal((await knowledge.list("org")).length, 2);
  assert.equal((await knowledge.search({ text: "vendor invoices second approver", scopes: ["org"], orgId: "acme" })).length, 2);

  // Current behaviour: the raw queue re-reports a resolved pair (it only skips metadata.supersededBy,
  // which a resolution does not set). openContradictions filters on the resolution links instead.
  assert.equal(buildMemoryContradictionQueue(await knowledge.list("org")).length, 1);
  assert.deepEqual(await openContradictions(knowledge), []);
});

test("node examples/cookbook/33-team-memory-with-review/index.mjs prints the review trail", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^ap-bot reads the audit bot's notes\? false \(no read grant for ap-bot\)$/m);
  assert.match(run.stdout, /^proposal mpq_0002: pending, proposed 2x$/m);
  assert.match(run.stdout, /^agent approval refused: memory_review_requires_human$/m);
  assert.match(run.stdout, /^approved by dana@acme \(receipt mpq_0002#1\): Vendor invoices above 50,000 USD need a second approver\.$/m);
  assert.match(run.stdout, /machineCanDecide: false/);
  assert.match(run.stdout, /^open contradictions after the resolution: 0$/m);
  assert.match(run.stdout, /^rules now: \[ 'Vendor invoices above 50,000 USD need a second approver\.' \]$/m);
  assert.match(run.stdout, /^review chain: \{"ok":true,"checked":2\}$/m);
});
