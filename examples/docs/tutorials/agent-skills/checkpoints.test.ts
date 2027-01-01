// "Give an agent skills, and keep only the ones that help": one test per step. Each checks the step's
// Checkpoint lines and the effect the step adds, on what the model was shown as well as on what the
// run did: the skill text in the system prompt, the admission verdicts, the gates, the tool lease.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { createProviderFromModel, readCapabilityPackFromDirectory, runAgent, SkillRegistry, type RunOutput } from "@future-agi/omega-core";
import type { SkillAdmissionResult } from "@future-agi/omega-sdk";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@future-agi/omega-core/testing";
import { readSkill, SALES_ANALYTICS, SKILLS_DIR } from "./01-read-the-skill.ts";
import { analyst, runSql } from "./02-give-it-to-an-agent.ts";
import { HELD_OUT, main as step3, reachedFigure } from "./03-keep-what-helps.ts";
import { install, openGates, readPinned, review } from "./04-install-behind-gates.ts";
import { installSkill, main as step5, packageSkill } from "./05-sign-for-your-team.ts";
import { DEMO_KEY, main as checkpoint, modelView, STEPS } from "./checkpoint.ts";
import { providerFromCommandLine } from "./model.ts";
import { BODIES, INSTRUCTIONS, REVENUE_QUESTION, SQL, STEP2, STEP3, STEP5, askOnce, system } from "./replies.ts";
import { createShop, readRows } from "./shop.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) => log.mock.calls.map((c) => String(c.arguments[0]));

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-skills-test-"));
  dirs.push(dir);
  return dir;
};

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

test("checkpoint 1: the SKILL.md front matter becomes the skill's name, version and metadata", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await checkpoint("1");
  assert.deepEqual(lines(log), [
    "name: local.sales-analytics",
    "version: 1.0.0",
    "description: Business rules for questions about the shop's orders, sales and revenue.",
    'metadata.triggers: ["revenue","sales","orders"]',
    'metadata.allowedTools: ["run_sql"]',
    'instructions: 421 characters, from "# Sales analytics"',
    "review: risk low; tool mapping run_sql -> external.run-sql"
  ]);
  assert.equal(requests.length, 0, "reading a skill calls no model");
  // The page shows these files; they are the ones the steps read.
  const file = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  assert.match(file("./skills/sales-analytics/SKILL.md"), /^---\nname: sales-analytics\n/);
  assert.match(file("./skills/sql-style/SKILL.md"), /^---\nname: sql-style\n/);
  assert.match(file("./skills/paid-orders-only/SKILL.md"), /^---\nname: paid-orders-only\n/);
  const { skill } = await readSkill(SALES_ANALYTICS);
  assert.equal(skill.instructions?.includes("allowed-tools"), false, "the front matter is not part of the body");
});

test("checkpoint 2: the named skill's body follows the agent's instructions in the system prompt", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("2");
  assert.deepEqual(lines(log), [
    "  SELECT SUM(total_cents) / 100.0 AS revenue FROM orders",
    "  WHERE status = 'paid' AND placed_on LIKE '2026-03%'",
    '  -> {"rows":[{"revenue":377}]}',
    "answer: Revenue in March 2026 was $377.00, from three paid orders."
  ]);
  assert.equal(requests.length, STEP2.length);
  assert.equal(requests[0]!.view.system, `${INSTRUCTIONS}\n\n${BODIES["sales-analytics"]}`);
  assert.equal(requests[0]!.view.system.includes("allowed-tools"), false, "the front matter is not sent");
  assert.deepEqual(requests[0]!.view.tools, ["run_sql"], "the skill offers no tools of its own");
  assert.match(requests[1]!.view.toolResults[0]!.output, /"revenue":377/, "the model read the query's real rows");
  assert.equal(reachedFigure(result as RunOutput, 377), true);
});

test("the model view: the system prompt holds the skill's body, and the one tool is run_sql", async () => {
  assert.equal(await modelView("2"), `system: ${system("sales-analytics").trimEnd()}\ntools: run_sql`);
  await assert.rejects(modelView("1"), /Step 1 calls no model/);
});

test("step 2: named skills select bodies, [] selects none, and an omitted key selects all", async () => {
  const db = createShop(join(tempDir(), "shop.sqlite"));
  const { skills: all } = await readCapabilityPackFromDirectory({ root: SKILLS_DIR });
  const registry = () => all.reduce((skills, skill) => skills.register(skill.manifest), new SkillRegistry());
  const provider = () => createProviderFromModel(MODELS.openai);
  // Naming one skill: the replay checks the exact system prompt, so another skill's text fails it.
  await withReplay({ exchanges: askOnce("n1", REVENUE_QUESTION, SQL.revenuePaid, '"revenue":377', "377.", system("sales-analytics")) }, () =>
    runAgent(analyst(MODELS.openai, ["local.sales-analytics"], [runSql(db)]), REVENUE_QUESTION, { providers: [provider()], skills: registry() })
  );
  const { requests } = await withReplay({ exchanges: [replyExchange(MODELS.openai, { id: "n2", text: "377." })] }, () =>
    runAgent(analyst(MODELS.openai, [], [runSql(db)]), REVENUE_QUESTION, { providers: [provider()], skills: registry() })
  );
  for (const body of Object.values(BODIES)) assert.ok(!requests[0]!.view.system.includes(body), "[] sends no skills");
  const { skills: _selected, ...withoutSkills } = analyst(MODELS.openai, [], [runSql(db)]).spec;
  const omitted = await withReplay({ exchanges: [replyExchange(MODELS.openai, { id: "n3", text: "377." })] }, () =>
    runAgent(withoutSkills, REVENUE_QUESTION, {
      providers: [provider()], skills: registry(), tools: [runSql(db)]
    })
  );
  for (const body of Object.values(BODIES)) assert.ok(omitted.requests[0]!.view.system.includes(body), "omitting skills sends them all");
});

test("checkpoint 3: only the skill that helps and breaks nothing is kept", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("3");
  assert.deepEqual(lines(log), [
    "local.paid-orders-only: refused",
    "  march-revenue  without: fail  with: pass",
    "  march-orders   without: pass  with: fail",
    "local.sales-analytics: kept",
    "  march-revenue  without: fail  with: pass",
    "  march-orders   without: pass  with: pass",
    "local.sql-style: refused",
    "  march-revenue  without: fail  with: fail",
    "  march-orders   without: pass  with: pass"
  ]);
  const { kept, admissions } = result as { kept: { name: string }[]; admissions: SkillAdmissionResult[] };
  assert.deepEqual(kept.map((skill) => skill.name), ["local.sales-analytics"]);
  assert.deepEqual(admissions.map((admission) => admission.decision?.decision), ["reject", "promote", "reject"]);
  for (const admission of admissions) assert.equal(admission.decision?.subject.processRef?.agentId, "analytics-team");
  const delta = (admission: SkillAdmissionResult) =>
    admission.decision?.groundTruthReceipts[0]?.checks.find((check) => check.id === "empowerment-delta")?.summary;
  assert.match(String(delta(admissions[0]!)), /^regression: .*\[march-orders\]/, "paid-orders-only broke the count");
  assert.match(String(delta(admissions[2]!)), /^no capability gain/, "sql-style changed no answer");
  // Every candidate ran both questions without the skill, then with it: 4 runs of 2 requests each.
  assert.equal(requests.length, STEP3.length);
  assert.equal(requests.length, 24);
  const candidates = ["paid-orders-only", "sales-analytics", "sql-style"];
  for (const [index, name] of candidates.entries()) {
    const first = requests.slice(index * 8, index * 8 + 8).filter((_, n) => n % 2 === 0);
    assert.deepEqual(first.map((request) => request.view.system), [system(), system(), system(name), system(name)]);
  }
});

test("step 3: when the vendor refuses the calls, the measurement says so instead of passing for one", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  t.after(() => { process.exitCode = 0; });
  // A key with no credit: every call is refused, as OpenRouter's 402 did in a live run.
  const refused = { id: MODELS.openai, supports: ["text"] as const, generate: async () => {
    throw new Error("Model provider openai:gpt-6-luna failed: 402 This request requires more credits");
  } };
  const { kept, failed } = await step3(refused, createShop(join(tempDir(), "shop.sqlite")), join(tempDir(), "harness"));
  assert.deepEqual(kept, [], "nothing is kept on runs that never reached the model");
  assert.equal(failed.length, 12, "3 skills x 2 questions, without and with");
  assert.equal(lines(log).at(-1), `12 of 12 runs failed, so these verdicts measure the failures, not the skills: ${failed[0]}`);
  assert.match(failed[0]!, /402 This request requires more credits/);
  assert.equal(process.exitCode, 1, "the command exits with 1");
});

test("step 3: the answer key comes from the database, and a probe reads the last query that worked", () => {
  const db = createShop(join(tempDir(), "shop.sqlite"));
  const [revenue, orders] = HELD_OUT.map(({ answerKey }) => Object.values(readRows(db, answerKey)[0]!)[0]);
  assert.deepEqual([revenue, orders], [377, 5]);
  assert.deepEqual(readRows(db, SQL.revenueAll), [{ revenue: 638 }], "without the rule, refunds count as revenue");
  const reached = (results: { ok: boolean; content: unknown }[], want: number) =>
    reachedFigure({ toolResults: results.map((r) => ({ name: "run_sql", ...r })) } as unknown as RunOutput, want);
  const rows = (n: Record<string, number>) => ({ ok: true, content: { rows: [n] } });
  assert.equal(reached([rows({ n: 5 }), rows({ id: 1001 })], 5), true, "a trailing SELECT * does not hide the answer");
  assert.equal(reached([rows({ cents: 37700 })], 377), true, "cents match dollars");
  assert.equal(reached([rows({ revenue: 638 })], 377), false);
  assert.equal(reached([{ ok: false, content: null }], 377), false);
  assert.equal(reached([{ ok: true, content: { rows: [] } }], 377), false);
});

test("checkpoint 4: the plan is blocked until every gate has evidence, and an edit after review blocks it again", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("4");
  assert.deepEqual(lines(log), [
    "no evidence: blocked, gates open:",
    "  provenance_verified_or_trusted_local",
    "  permission_diff_reviewed",
    "  memory_seed_diff_reviewed",
    "  doctor_passed",
    "  eval_passed",
    "  rollback_ref_recorded",
    "reviewed: 1 skill, tool mapping run_sql -> external.run-sql",
    "with evidence: ready, installed local.sales-analytics",
    "after an edit to SKILL.md: blocked, gates open: provenance_verified_or_trusted_local"
  ]);
  assert.equal(requests.length, 0);
  const { reviewed, plan } = result as { reviewed: { fingerprint: string }; plan: { rollbackRef?: string } };
  assert.match(reviewed.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(plan.rollbackRef, "skills@git:3e1d7b0");
  // A skill that step 3 refused does not install, whatever else passed.
  const pack = await readPinned(SALES_ANALYTICS);
  assert.equal(pack.version, "git:4f2a9c1");
  const refused = await install(SALES_ANALYTICS, review(pack), false);
  assert.deepEqual(openGates(refused.plan), ["eval_passed"]);
  assert.equal("skills" in refused, false);
});

test("checkpoint 5: only the tools the skill allows run, and an edited file is refused", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await checkpoint("5");
  assert.deepEqual(lines(log), [
    "mark_refunded refused: default-deny: 'mark_refunded' is not trusted and no allow lease granted it",
    "run_sql ran",
    "answer: I may not change orders, so 1002 is still paid. March 2026 revenue was $377.00.",
    "after an edit to the file: local.sales-analytics not installed: skill artifact signature verification failed (untrusted key or tampered content)"
  ]);
  assert.equal(requests.length, STEP5.length);
  assert.deepEqual(requests[0]!.view.tools, ["run_sql", "mark_refunded"], "the model is offered both tools");
  assert.equal(requests[0]!.view.system, system("sales-analytics"), "the signed skill's body reaches the model");
});

test("step 5: mark_refunded never runs, the file holds the skill and its lease, other keys are refused", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = tempDir();
  const db = createShop(join(dir, "shop.sqlite"));
  const file = join(dir, "sales-analytics.skill.json");
  await withReplay({ exchanges: STEP5 }, () => step5(undefined, DEMO_KEY, db, file));
  const connection = new DatabaseSync(db, { readOnly: true });
  try {
    assert.equal(connection.prepare("SELECT status FROM orders WHERE id = 1002").get()?.status, "paid");
  } finally {
    connection.close();
  }
  const onDisk = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(onDisk.protocol, "omega-skill-artifact/v0");
  assert.deepEqual(onDisk.permissions, { allowedTools: ["run_sql"] });
  assert.equal(onDisk.provenance.keyFingerprint, "analytics-2026");
  assert.equal(onDisk.skill.name, "local.sales-analytics");
  await assert.rejects(installSkill(file, "another-key"), /signature verification failed/);
  const { skill } = await readSkill(SALES_ANALYTICS);
  await assert.rejects(packageSkill(skill, join(dir, "empty.json"), ""), /a non-empty key is required/);
});

test("model.ts: a vendor:model argument, else OMEGA_LIVE_MODEL or OMEGA_LIVE_VERTEX, picks the provider; a missing key or key file is named", () => {
  const keys = { OPENAI_API_KEY: "sk-test", ANTHROPIC_API_KEY: "sk-test" };
  assert.equal(providerFromCommandLine(["node", "step.ts"], keys).id, MODELS.openai);
  assert.equal(providerFromCommandLine(["node", "step.ts", MODELS.anthropic], keys).id, MODELS.anthropic);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], {}), /needs OPENAI_API_KEY\. Set it, or pass another vendor:model id/);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], { OMEGA_LIVE_VERTEX: "1" }), /OMEGA_LIVE_VERTEX=1 needs OMEGA_VERTEX_CREDS .* Set it, or pass another vendor:model id/);
  // OMEGA_LIVE_MODEL names the model when the command line does not; an argument wins over it and over OMEGA_LIVE_VERTEX.
  assert.equal(providerFromCommandLine(["node", "step.ts"], { ...keys, OMEGA_LIVE_MODEL: MODELS.anthropic }).id, MODELS.anthropic);
  assert.equal(providerFromCommandLine(["node", "step.ts", MODELS.anthropic], { ...keys, OMEGA_LIVE_VERTEX: "1" }).id, MODELS.anthropic);
  assert.deepEqual(Object.keys(STEPS), ["1", "2", "3", "4", "5"]);
});
