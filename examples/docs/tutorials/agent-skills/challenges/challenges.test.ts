// The solutions to the challenges of "Give an agent skills, and keep only the ones that help".
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withReplay } from "@future-agi/omega-core/testing";
import { readSkill } from "../01-read-the-skill.ts";
import { ANSWERS, INSTRUCTIONS, ORDERS_QUESTION, REVENUE_QUESTION, SQL, askOnce, baseline } from "../replies.ts";
import { createShop } from "../shop.ts";
import { main as repositorySkills, REPOSITORY_SKILLS } from "./01-repository-skills.ts";
import { FIXED_DRAFT, main as fixTheDraft } from "./02-fix-the-draft.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) => log.mock.calls.map((c) => String(c.arguments[0]));

test("challenge 1: every skills/*/SKILL.md the repository ships loads as a skill", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const pack = await repositorySkills();
  const folders = readdirSync(REPOSITORY_SKILLS, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  assert.ok(folders.length >= 8);
  assert.deepEqual(pack.skills.map((skill) => skill.manifest.name), folders.sort().map((name) => `local.${name}`));
  assert.equal(lines(log).length, folders.length);
  for (const line of lines(log)) assert.match(line, /^local\.omega-[a-z-]+ \(Apache-2\.0\): \d+ characters$/);
  for (const skill of pack.skills) assert.notEqual(skill.manifest.metadata?.instructionsTruncated, true, "no body is cut");
});

test("challenge 2: the fixed draft helps revenue, keeps the count, and is kept", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { skill } = await readSkill(FIXED_DRAFT);
  assert.equal(skill.version, "0.2.0");
  assert.match(readFileSync(new URL("./paid-orders-only/SKILL.md", import.meta.url), "utf8"), /^---\nname: paid-orders-only\n/);
  const fixed = `${INSTRUCTIONS}\n\n${skill.instructions}`;
  const exchanges = [
    ...baseline("fixed"),
    ...askOnce("fixed-with-1", REVENUE_QUESTION, SQL.revenuePaid, '"revenue":377', ANSWERS.revenue377, fixed),
    ...askOnce("fixed-with-2", ORDERS_QUESTION, SQL.ordersAll, '"orders":5', ANSWERS.orders5, fixed)
  ];
  const dir = mkdtempSync(join(tmpdir(), "agent-skills-challenge-"));
  try {
    const { result } = await withReplay({ exchanges }, () => fixTheDraft(undefined, createShop(join(dir, "shop.sqlite")), join(dir, "harness")));
    assert.equal(result.admitted, true);
    assert.equal(result.decision?.decision, "promote");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(lines(log), [
    "local.paid-orders-only: kept",
    "  march-revenue  without: fail  with: pass",
    "  march-orders   without: pass  with: pass"
  ]);
});
