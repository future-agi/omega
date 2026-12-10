import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { buildSpider2Tasks } from "./diverse-agentic-corpus.mjs";
import {
  SPIDER2_EXEC_MATCH_KIND,
  SPIDER2_FAMILY,
  defaultSpider2Python,
  defaultSpider2Root,
  evaluateSpider2Answer,
  extractSpider2Sql,
  isSpider2Task,
  spider2InstanceKind,
  spider2Paths,
  spider2TaskIsRunnable,
  SPIDER2_WORKSPACE_DATA_DIR,
  spider2TurnGuidance,
  spider2WorkspaceStagePlan,
  stageSpider2TaskData,
} from "./spider2-evaluator.mjs";

test("isSpider2Task + instance-kind classification", () => {
  assert.equal(isSpider2Task({ family: SPIDER2_FAMILY }), true);
  assert.equal(isSpider2Task({ family: "appworld" }), false);
  assert.equal(spider2InstanceKind("local004"), "local-sqlite");
  assert.equal(spider2InstanceKind("bq011"), "bigquery");
  assert.equal(spider2InstanceKind("ga007"), "bigquery");
  assert.equal(spider2InstanceKind("sf_bq033"), "snowflake");
});

test("extractSpider2Sql prefers a ```sql fence", () => {
  assert.equal(extractSpider2Sql("```sql\nSELECT 1\n```").sql, "SELECT 1");
  assert.equal(extractSpider2Sql("```\nSELECT 2\n```").sql, "SELECT 2");
  assert.equal(extractSpider2Sql("SELECT 3").sql, "SELECT 3");
});

test("non-spider2 tasks return undefined (chainable)", () => {
  assert.equal(evaluateSpider2Answer({ family: "gaia" }, "x"), undefined);
});

test("BigQuery/Snowflake instances fail closed with the credential requirement", () => {
  const bq = evaluateSpider2Answer(
    { id: "spider2-bq011", family: SPIDER2_FAMILY, oracle: { instanceId: "bq011", db: "ga4" } },
    "```sql\nSELECT 1\n```",
  );
  assert.equal(bq.kind, SPIDER2_EXEC_MATCH_KIND);
  assert.equal(bq.pass, false);
  assert.match(bq.error, /BigQuery|Snowflake|credentials/i);
});

test("missing oracle fails closed", () => {
  const r = evaluateSpider2Answer({ id: "spider2-x", family: SPIDER2_FAMILY }, "```sql\nSELECT 1\n```");
  assert.equal(r.pass, false);
  assert.match(r.error, /oracle\.instanceId/);
});

const localSmokeId = "local004";
const paths = spider2Paths(defaultSpider2Root());
const goldSqlPath = resolve(paths.goldSqlDir, `${localSmokeId}.sql`);
const smokeReady = existsSync(goldSqlPath) &&
  existsSync(paths.goldExecDir) &&
  existsSync(resolve(paths.localDbDir, "E_commerce.sqlite")) &&
  existsSync(defaultSpider2Python());

test("execution-match: gold SQL passes, wrong SQL fails, empty SQL fails", {
  skip: !smokeReady ? "spider2-lite checkout or cached evaluator venv not present" : false,
}, () => {
  const record = buildSpider2Tasks({}).find((t) => t.id === `spider2-${localSmokeId}`);
  assert.ok(record, "corpus should contain the local smoke record");
  assert.equal(record.classification.runnable, true);
  assert.equal(spider2TaskIsRunnable(record), true);

  const goldSql = "```sql\n" + readFileSync(goldSqlPath, "utf8") + "\n```";
  const good = evaluateSpider2Answer(record, goldSql);
  assert.equal(good.pass, true, `gold SQL should match: ${JSON.stringify(good.evidence)}`);
  assert.equal(good.evidence.executed, true);
  assert.equal(good.evidence.referenceValuesRedacted, true);

  const bad = evaluateSpider2Answer(record, "```sql\nSELECT 1 AS x\n```");
  assert.equal(bad.pass, false);

  const empty = evaluateSpider2Answer(record, "no sql here that is fenced");
  // whole-answer path executes "no sql here..." which errors → pass:false
  assert.equal(empty.pass, false);
});

function fakeSpider2Checkout(root, { db = "demo", documentName } = {}) {
  const localDbDir = join(root, "resource", "databases", "spider2-localdb");
  mkdirSync(localDbDir, { recursive: true });
  writeFileSync(join(localDbDir, `${db}.sqlite`), "sqlite-bytes");
  if (documentName !== undefined) {
    const documentsDir = join(root, "resource", "documents");
    mkdirSync(documentsDir, { recursive: true });
    writeFileSync(join(documentsDir, documentName), "domain knowledge\n");
  }
}

test("spider2 staging provisions the DB (and external-knowledge doc) read-only into the workspace", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-spider2-stage-"));
  try {
    const checkout = join(root, "checkout");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    fakeSpider2Checkout(checkout, { db: "demo", documentName: "ga4_dimensions.md" });
    const env = { TUI_SIM_SPIDER2_ROOT: checkout };
    const task = {
      id: "spider2-local001",
      family: SPIDER2_FAMILY,
      spider2: { instanceId: "local001", db: "demo", externalKnowledge: "ga4_dimensions.md" },
    };

    const staged = stageSpider2TaskData(task, workspace, env);
    assert.equal(staged.dbPath, `${SPIDER2_WORKSPACE_DATA_DIR}/demo.sqlite`);
    assert.equal(staged.externalKnowledgePath, `${SPIDER2_WORKSPACE_DATA_DIR}/ga4_dimensions.md`);
    const stagedDb = join(workspace, SPIDER2_WORKSPACE_DATA_DIR, "demo.sqlite");
    const stagedDoc = join(workspace, SPIDER2_WORKSPACE_DATA_DIR, "ga4_dimensions.md");
    assert.equal(existsSync(stagedDb), true);
    assert.equal(existsSync(stagedDoc), true);
    // Read-only into the sandbox workspace: no write bits remain.
    assert.equal(statSync(stagedDb).mode & 0o222, 0);
    assert.equal(statSync(stagedDoc).mode & 0o222, 0);

    // Non-spider2 tasks are a no-op; missing DB fails closed.
    assert.equal(stageSpider2TaskData({ family: "gaia" }, workspace, env), null);
    assert.throws(
      () => stageSpider2TaskData({ ...task, spider2: { ...task.spider2, db: "missing-db" } }, workspace, env),
      /local database is not present/,
    );
    assert.throws(
      () => stageSpider2TaskData({ ...task, spider2: { ...task.spider2, externalKnowledge: "absent.md" } }, workspace, env),
      /external knowledge document is not present/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("spider2 turn guidance states only the general data-location + validate contract", () => {
  const task = {
    id: "spider2-local999",
    family: SPIDER2_FAMILY,
    spider2: { instanceId: "local999", db: "E_commerce", externalKnowledge: "retention_rate.md" },
  };
  const guidance = spider2TurnGuidance(task);
  // The guidance and the staged files are derived from the same pure plan.
  const plan = spider2WorkspaceStagePlan(task);
  assert.equal(guidance.includes(plan.dbPath), true);
  assert.equal(guidance.includes(plan.externalKnowledgePath), true);
  assert.match(guidance, /Inspect its actual schema/);
  assert.match(guidance, /execute your candidate query against this database/i);
  // General contract only: never SQL text, gold values, or answers.
  assert.doesNotMatch(guidance, /SELECT |answer is|gold/i);

  // Without an external-knowledge doc the line is omitted entirely.
  const bare = spider2TurnGuidance({ id: "x", family: SPIDER2_FAMILY, spider2: { instanceId: "local1", db: "db1" } });
  assert.doesNotMatch(bare, /external knowledge/i);
  // Non-spider2: empty.
  assert.equal(spider2TurnGuidance({ family: "gaia" }), "");
});
