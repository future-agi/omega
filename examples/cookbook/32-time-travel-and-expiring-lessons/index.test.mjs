// Keyless test for cookbook 32. Run: node --test examples/cookbook/32-time-travel-and-expiring-lessons/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { FileMemoryStore, memoryRecordTtlExpired, planExpiredPurge, purgeExpired, recordOperationalLesson } from "@omega/memory";
import { tempDir } from "../_shared/fixtures.mjs";
import { scriptedModel } from "@omega/core/testing";
import { AGENT_ID, createModel, learnFromRun, lessonsFor, runAuditor, seedPolicyHistory } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const OLD_RULE = "Expenses up to 5,000 USD need one approver; above that, two.";
const NEW_RULE = "Expenses up to 12,000 USD need one approver; above that, two.";
const LESSON = 'AVOID: command `policy_as_of` FAILED with error `date must be YYYY-MM-DD, got "1 Feb 2026"` — try an alternative.';
const DAY_MS = 24 * 60 * 60 * 1000;

async function freshStore() {
  const file = join(tempDir("omega-cookbook-32-test-"), "memory.json");
  const store = new FileMemoryStore(file);
  await seedPolicyHistory(store);
  return { file, store };
}

const rules = async (store, asOf) =>
  (await store.search({ text: "expense approval policy approver", scopes: ["workspace"], workspaceId: "acme", ...(asOf ? { asOf } : {}) })).map((hit) => hit.record.content);

test("memory answers on both time axes, and the envelopes survive a reload", async () => {
  const { file, store } = await freshStore();
  const today = new Date().toISOString();

  assert.deepEqual(await rules(store), [NEW_RULE]); // no asOf: true now, as known now
  assert.deepEqual(await rules(store, { validTime: "2025-06-01T12:00:00.000Z" }), [OLD_RULE]);
  assert.deepEqual(await rules(store, { validTime: "2026-02-01T12:00:00.000Z" }), [OLD_RULE]); // what memory said that day
  assert.deepEqual(await rules(store, { validTime: "2026-02-01T12:00:00.000Z", transactionTime: today }), [NEW_RULE]); // in force that day, as known today
  assert.deepEqual(await rules(store, { validTime: "2024-06-01T12:00:00.000Z" }), []); // before either rule
  await assert.rejects(rules(store, { validTime: "not a date" }), /asOf\.validTime must be a parseable ISO-8601 timestamp/);

  // Both records are still stored; nothing was overwritten.
  assert.equal((await store.list("workspace")).length, 2);

  // A new store over the same file gives the same answers.
  const reloaded = new FileMemoryStore(file);
  assert.deepEqual(await rules(reloaded, { validTime: "2026-02-01T12:00:00.000Z" }), [OLD_RULE]);
  assert.deepEqual(await rules(reloaded), [NEW_RULE]);
});

test("the auditor's bad date fails, the retry answers from both axes", async () => {
  const { store } = await freshStore();
  const model = createModel();
  const run = await runAuditor({ store, model });

  assert.equal(model.calls, 3);
  assert.deepEqual(run.toolResults.map((result) => [result.name, result.ok]), [["policy_as_of", false], ["policy_as_of", true]]);
  assert.equal(run.toolResults[0].error, 'date must be YYYY-MM-DD, got "1 Feb 2026"');
  assert.deepEqual(run.toolResults[1].content, {
    date: "2026-02-01",
    onRecordThen: { rule: OLD_RULE, recordedAt: "2025-01-01T00:00:00.000Z" },
    inForceThen: { rule: NEW_RULE, recordedAt: "2026-03-05T00:00:00.000Z" }
  });

  // The model was shown the failure before it retried.
  const shown = model.requests[1].messages.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
  assert.deepEqual(shown, [{ ok: false, error: 'date must be YYYY-MM-DD, got "1 Feb 2026"' }]);
  assert.match(run.content, /^On 2026-02-01 memory said: "Expenses up to 5,000 USD/);
  assert.match(run.content, /only recorded on 2026-03-05\.$/);
});

test("maxTurns: 1 (the live setting) gives one tool turn and one answer turn", async () => {
  const { store } = await freshStore();
  const model = scriptedModel({
    id: "scripted-one-turn",
    turns: [{ content: "", toolCalls: [{ id: "c", name: "policy_as_of", arguments: { date: "2026-02-01" } }] }, "The refusal followed the policy on record."]
  });
  const run = await runAuditor({ store, model, maxTurns: 1 });
  assert.equal(model.calls, 2);
  assert.equal(model.requests[1].toolChoice, "none");
  assert.equal(run.toolResults[0].content.onRecordThen.rule, OLD_RULE);
});

test("a failed call becomes one deduplicated, demoted, expiring lesson that the next session is told", async () => {
  const { store } = await freshStore();
  const run = await runAuditor({ store });
  const before = Date.now();

  const [first] = await learnFromRun(store, run);
  assert.equal(first.outcome, "stored");
  assert.equal(first.record.content, LESSON);
  assert.equal(first.record.scope, "agent");
  assert.equal(first.record.agentId, AGENT_ID);
  assert.equal(first.record.importance, 0.45); // the distiller's 0.9, halved below taught policy
  assert.deepEqual(first.record.tags, ["operational-lesson", "failure", "cmd:policy_as_of"]);
  const ttl = Date.parse(first.expiresAt) - before;
  assert.ok(ttl > 14 * DAY_MS - 60_000 && ttl <= 14 * DAY_MS + 60_000, `expected a 14-day TTL, got ${ttl} ms`);

  // The same failure again refreshes the one record instead of adding a copy.
  const [second] = await learnFromRun(store, run);
  assert.equal(second.outcome, "refreshed");
  assert.equal(second.occurrences, 2);
  assert.equal((await store.list("agent")).length, 1);

  // The next session's instructions carry the lesson; a session with no lessons gets no block.
  const lessons = await lessonsFor(store);
  assert.deepEqual(lessons, [LESSON]);
  const next = scriptedModel({
    id: "scripted-next-session",
    turns: [{ content: "", toolCalls: [{ id: "c", name: "policy_as_of", arguments: { date: "2026-02-01" } }] }, "Consistent with the policy on record."]
  });
  const nextRun = await runAuditor({ store, lessons, model: next, maxTurns: 1 });
  const system = next.requests[0].messages.find((message) => message.role === "system").content;
  assert.match(system, /Lessons from earlier runs:\n- AVOID: command `policy_as_of` FAILED/);
  assert.deepEqual(nextRun.toolResults.map((result) => result.ok), [true]);

  const bare = scriptedModel({ id: "scripted-bare", turns: ["No lessons here."] });
  await runAuditor({ store, lessons: [], model: bare });
  assert.doesNotMatch(bare.requests[0].messages.find((message) => message.role === "system").content, /Lessons from earlier runs/);
});

test("an expired lesson is hidden from recall but stays on disk until a purge applies", async () => {
  const { file, store } = await freshStore();
  const expired = await recordOperationalLesson(store, {
    content: "AVOID: command `export_report` FAILED with error `503 Service Unavailable` — try an alternative.",
    tags: ["failure"], importance: 0.9, agentId: AGENT_ID, now: () => Date.now() - 20 * DAY_MS
  });
  const live = await recordOperationalLesson(store, { content: LESSON, tags: ["failure"], importance: 0.9, agentId: AGENT_ID });
  // A plain record with an elapsed expiresAt is hidden too, but it is not an operational lesson.
  await store.put({ scope: "workspace", workspaceId: "acme", content: "Expense report exports pause during the migration.", tags: [], importance: 0.5, metadata: { expiresAt: "2020-01-01T00:00:00.000Z" } });

  assert.equal(memoryRecordTtlExpired(expired.record.metadata, Date.now()), true);
  assert.deepEqual(await lessonsFor(store), [LESSON]); // the 503 lesson also says AVOID, and is not shown
  assert.equal((await store.list("agent")).length, 2); // invisible, not deleted
  assert.deepEqual(await rules(store), [NEW_RULE]);

  const plan = await planExpiredPurge(store);
  assert.deepEqual(plan.candidates.map((candidate) => candidate.id), [expired.record.id]); // lessons only, by default
  assert.equal(plan.liveInScope, 1);

  const dryRun = await purgeExpired(store);
  assert.equal(dryRun.applied, false);
  assert.equal(dryRun.deleted, 0);
  // The file is sealed at rest: it is an envelope, and the lesson is still there when read through the store.
  assert.ok(readFileSync(file, "utf8").startsWith('{"omegaMemoryEncrypted":1'));
  assert.ok((await new FileMemoryStore(file).list("agent")).some((record) => /503 Service Unavailable/.test(record.content)));

  const applied = await purgeExpired(store, { apply: true });
  assert.equal(applied.deleted, 1);
  assert.deepEqual((await store.list("agent")).map((record) => record.id), [live.record.id]);
  assert.equal((await store.list("workspace")).length, 3); // the plain expired record was not purged
});

test("node examples/cookbook/32-time-travel-and-expiring-lessons/index.mjs prints the audit, the lesson and the purge", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^answer: On 2026-02-01 memory said: "Expenses up to 5,000 USD/m);
  assert.match(run.stdout, /^tool policy_as_of ok=false -> date must be YYYY-MM-DD, got "1 Feb 2026"$/m);
  assert.match(run.stdout, /^learned \(stored, seen 1x, importance 0\.45, scope agent\): AVOID: command `policy_as_of`/m);
  assert.match(run.stdout, /next session is told:\n {2}- AVOID: command `policy_as_of`/);
  assert.match(run.stdout, /^expired lessons: 1 of 2; dry run deleted 0; apply deleted 1$/m);
  assert.match(run.stdout, /^agent-scope records left: 1$/m);
});
