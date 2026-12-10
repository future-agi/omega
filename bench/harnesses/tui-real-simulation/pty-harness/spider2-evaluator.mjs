// Spider 2.0 (spider2-lite) text-to-SQL execution-match grader. The agent
// produces a SQL query; grading executes it against the task database and
// compares the result table to the gold execution result with the official
// deterministic comparator (per-gold-column presence match, 1e-2 numeric
// tolerance, optional order-insensitivity, NaN->0 normalization) — no LLM judge.
//
// Feasibility split (classified honestly by the corpus builder):
//   - local###  -> local SQLite database shipped in the checkout: RUNNABLE here.
//   - bq*/ga*   -> Google BigQuery: needs cloud credentials + billing => not runnable.
//   - sf_*      -> Snowflake: needs cloud credentials => not runnable.
//
// The comparison + sqlite-execution logic is a verbatim port of the official
// evaluation_suite/evaluate.py (compare_pandas_table / compare_multi_pandas_table
// / get_sqlite_result / resolve_gold_paths), pinned by sha256 in the source lock,
// executed inside a cached Python venv (pandas). We deliberately do NOT import
// evaluate.py directly: its module top-level opens a logfile and imports
// google.cloud.bigquery, neither of which belongs in a local sqlite grade.
//
// One concern: SQL execution-match scoring for the "spider2" family. Corpus
// building lives in diverse-agentic-corpus.mjs; wiring is documented in
// INTEGRATION-diverse-agentic.md.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { TUI_SIM_REPOSITORY_ROOT } from "./runtime-paths.mjs";

export const SPIDER2_FAMILY = "spider2";
export const SPIDER2_EXEC_MATCH_KIND = "spider2-lite-execution-match/v1";
export const SPIDER2_ROOT_ENV = "TUI_SIM_SPIDER2_ROOT";
export const SPIDER2_PYTHON_ENV = "TUI_SIM_SPIDER2_PYTHON";

export const SPIDER2_SOURCE = Object.freeze({
  repository: "https://github.com/xlang-ai/Spider2.git",
  suite: "spider2-lite",
  comparator: "official evaluation_suite/evaluate.py compare_pandas_table + compare_multi_pandas_table",
  grading: "execution-match against gold result set (1e-2 numeric tolerance, optional ignore_order)",
});

function cleanText(value) {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : undefined;
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function defaultCacheRoot(env) {
  return resolve(cleanText(env.TUI_SIM_CORPUS_CACHE) ?? resolve(homedir(), ".cache", "omega", "tui-real-simulation"));
}

/** Repo checkout root for spider2-lite (sibling of the tau2-bench checkout). */
export function defaultSpider2Root(env = process.env) {
  return cleanText(env[SPIDER2_ROOT_ENV])
    ?? resolve(TUI_SIM_REPOSITORY_ROOT, "research", "repos", "spider2", "spider2-lite");
}

export function defaultSpider2Python(env = process.env) {
  return cleanText(env[SPIDER2_PYTHON_ENV])
    ?? resolve(defaultCacheRoot(env), "spider2", "venv", "bin", "python");
}

export function isSpider2Task(task) {
  return String(task?.family ?? "") === SPIDER2_FAMILY && task !== null && typeof task === "object";
}

/**
 * Classify a spider2-lite instance id by its backing database engine. The
 * official suite keys execution on this prefix.
 */
export function spider2InstanceKind(instanceId) {
  const id = String(instanceId ?? "");
  if (/^local/u.test(id)) return "local-sqlite";
  if (/^(?:bq|ga)/u.test(id)) return "bigquery";
  if (/^sf/u.test(id)) return "snowflake";
  return "unknown";
}

export function spider2Paths(root = defaultSpider2Root()) {
  const base = resolve(root);
  return {
    root: base,
    localDbDir: resolve(base, "resource", "databases", "spider2-localdb"),
    goldExecDir: resolve(base, "evaluation_suite", "gold", "exec_result"),
    goldSqlDir: resolve(base, "evaluation_suite", "gold", "sql"),
  };
}

/**
 * Runnable only for local-sqlite instances whose database file + gold results +
 * the pandas venv are all present locally. bq/sf instances need cloud creds and
 * are excluded from graded selection.
 */
export function spider2TaskIsRunnable(task, env = process.env) {
  if (!isSpider2Task(task)) return true;
  if (task?.classification?.runnable === false) return false;
  const instanceId = cleanText(task?.oracle?.instanceId ?? task?.spider2?.instanceId);
  const db = cleanText(task?.oracle?.db ?? task?.spider2?.db);
  if (instanceId === undefined || db === undefined) return false;
  if (spider2InstanceKind(instanceId) !== "local-sqlite") return false;
  const paths = spider2Paths(defaultSpider2Root(env));
  return existsSync(defaultSpider2Python(env))
    && existsSync(resolve(paths.localDbDir, `${db}.sqlite`))
    && existsSync(paths.goldExecDir);
}

/** Workspace-relative directory the harness stages spider2 task data into. */
export const SPIDER2_WORKSPACE_DATA_DIR = "spider2-data";

/**
 * Pure plan of what stageSpider2TaskData will place in the workspace (used for
 * prompt guidance so the injected line and the staged files can never drift).
 * Returns undefined for non-spider2 tasks or records missing db metadata.
 */
export function spider2WorkspaceStagePlan(task) {
  if (!isSpider2Task(task)) return undefined;
  const db = cleanText(task?.oracle?.db ?? task?.spider2?.db);
  if (db === undefined) return undefined;
  const externalKnowledge = cleanText(task?.spider2?.externalKnowledge);
  return {
    db,
    dbPath: `${SPIDER2_WORKSPACE_DATA_DIR}/${db}.sqlite`,
    ...(externalKnowledge !== undefined
      ? { externalKnowledgePath: `${SPIDER2_WORKSPACE_DATA_DIR}/${externalKnowledge}` }
      : {}),
  };
}

/**
 * Provision a spider2 local-sqlite task's database (and its external-knowledge
 * document when the record names one — model-visible context per the official
 * spider-agent contract, not a gold answer) read-only into the sandbox
 * workspace. Fails closed when a required source file is missing so the task
 * is recorded as setup_failed instead of running blind.
 */
export function stageSpider2TaskData(task, workspace, env = process.env) {
  const plan = spider2WorkspaceStagePlan(task);
  if (plan === undefined) {
    if (!isSpider2Task(task)) return null;
    throw new Error("spider2 task record is missing its database metadata (spider2.db)");
  }
  const paths = spider2Paths(defaultSpider2Root(env));
  const sourceDb = resolve(paths.localDbDir, `${plan.db}.sqlite`);
  if (!existsSync(sourceDb)) {
    throw new Error(`spider2 local database is not present in the checkout: ${plan.db}.sqlite`);
  }
  const stageDir = resolve(workspace, SPIDER2_WORKSPACE_DATA_DIR);
  mkdirSync(stageDir, { recursive: true });
  const destinationDb = resolve(stageDir, `${plan.db}.sqlite`);
  cpSync(sourceDb, destinationDb);
  chmodSync(destinationDb, 0o444);
  if (plan.externalKnowledgePath !== undefined) {
    const documentName = plan.externalKnowledgePath.slice(SPIDER2_WORKSPACE_DATA_DIR.length + 1);
    const sourceDocument = resolve(paths.root, "resource", "documents", documentName);
    if (!existsSync(sourceDocument)) {
      throw new Error(`spider2 external knowledge document is not present in the checkout: ${documentName}`);
    }
    const destinationDocument = resolve(stageDir, documentName);
    cpSync(sourceDocument, destinationDocument);
    chmodSync(destinationDocument, 0o444);
  }
  return plan;
}

/**
 * General environment-fact guidance injected into the first turn (mirrors how
 * SWE-bench turns carry prepared-environment facts). States only the general
 * contract — where the provisioned data lives and that the query must be
 * validated against the real schema — never any task-specific answer content.
 */
export function spider2TurnGuidance(task) {
  const plan = spider2WorkspaceStagePlan(task);
  if (plan === undefined) return "";
  return [
    `The harness provisioned this task's SQLite database read-only in your workspace at ${plan.dbPath}.`,
    "Inspect its actual schema (tables, columns, types) before writing SQL, and execute your candidate query against this database to validate it before giving your final answer.",
    ...(plan.externalKnowledgePath !== undefined
      ? [`The task's external knowledge document is provisioned at ${plan.externalKnowledgePath}; read it first — it defines domain-specific terms, formulas, or filters required for a correct query.`]
      : []),
  ].join(" ");
}

// Mirrors evaluate.py extract_sql_query: prefer a ```sql fenced block, else the
// raw text.
export function extractSpider2Sql(text) {
  const value = String(text ?? "");
  const match = value.match(/```sql\s*\n(.*?)\n```/isu);
  if (match !== null) return { sql: match[1].trim(), extractedVia: "sql-fence" };
  const generic = value.match(/```\s*\n(.*?)\n```/isu);
  if (generic !== null) return { sql: generic[1].trim(), extractedVia: "code-fence" };
  return { sql: value.trim(), extractedVia: "whole-answer" };
}

// Verbatim port of evaluate.py's deterministic sqlite execution + comparator.
const EXEC_MATCH_DRIVER = [
  "import sys, os, json, re, math, sqlite3",
  "from pathlib import Path",
  "import pandas as pd",
  "def get_sqlite_result(db_path, query):",
  "    conn = sqlite3.connect(db_path); mem = sqlite3.connect(':memory:')",
  "    conn.backup(mem)",
  "    try:",
  "        return True, pd.read_sql_query(query, mem)",
  "    except Exception as e:",
  "        return False, str(e)",
  "    finally:",
  "        mem.close(); conn.close()",
  "def compare_pandas_table(pred, gold, condition_cols=None, ignore_order=False):",
  "    tol = 1e-2",
  "    def normalize(v):",
  "        return 0 if pd.isna(v) else v",
  "    def vectors_match(v1, v2, ignore_order_=False):",
  "        v1 = [normalize(x) for x in v1]; v2 = [normalize(x) for x in v2]",
  "        if ignore_order_:",
  "            v1 = sorted(v1, key=lambda x: (x is None, str(x), isinstance(x, (int, float))))",
  "            v2 = sorted(v2, key=lambda x: (x is None, str(x), isinstance(x, (int, float))))",
  "        if len(v1) != len(v2):",
  "            return False",
  "        for a, b in zip(v1, v2):",
  "            if pd.isna(a) and pd.isna(b):",
  "                continue",
  "            if isinstance(a, (int, float)) and isinstance(b, (int, float)):",
  "                if not math.isclose(float(a), float(b), abs_tol=tol):",
  "                    return False",
  "            elif a != b:",
  "                return False",
  "        return True",
  "    if condition_cols:",
  "        if not isinstance(condition_cols, (list, tuple)):",
  "            condition_cols = [condition_cols]",
  "        gold_cols = gold.iloc[:, condition_cols]",
  "    else:",
  "        gold_cols = gold",
  "    t_gold = gold_cols.transpose().values.tolist(); t_pred = pred.transpose().values.tolist()",
  "    for gv in t_gold:",
  "        if not any(vectors_match(gv, pv, ignore_order) for pv in t_pred):",
  "            return 0",
  "    return 1",
  "def compare_multi(pred, multi_gold, condition_cols=None, ignore_order=False):",
  "    if not multi_gold:",
  "        return 0",
  "    if condition_cols in (None, [], [[]], [None]):",
  "        mcc = [[] for _ in multi_gold]",
  "    elif len(multi_gold) > 1 and not all(isinstance(s, list) for s in condition_cols):",
  "        mcc = [condition_cols for _ in multi_gold]",
  "    else:",
  "        mcc = condition_cols",
  "    for i, g in enumerate(multi_gold):",
  "        if compare_pandas_table(pred, g, mcc[i], ignore_order):",
  "            return 1",
  "    return 0",
  "def resolve_gold(instance_id, gold_dir):",
  "    base = Path(gold_dir) / (instance_id + '.csv')",
  "    if base.exists():",
  "        return [base], True",
  "    pat = re.compile('^' + re.escape(instance_id) + '(_[a-z])?\\\\.csv$')",
  "    files = sorted(f for f in os.listdir(gold_dir) if pat.match(f))",
  "    return [Path(gold_dir) / f for f in files], False",
  "p = json.load(sys.stdin)",
  "ok, res = get_sqlite_result(p['db_path'], p['sql'])",
  "if not ok:",
  "    print(json.dumps({'executed': False, 'score': 0, 'error': res})); sys.exit(0)",
  "paths, single = resolve_gold(p['instance_id'], p['gold_dir'])",
  "if not paths:",
  "    print(json.dumps({'executed': True, 'score': 0, 'error': 'no gold result found'})); sys.exit(0)",
  "cc = p.get('condition_cols'); io = p.get('ignore_order', False)",
  "try:",
  "    if single:",
  "        score = compare_pandas_table(res, pd.read_csv(str(paths[0])), cc, io)",
  "    else:",
  "        score = compare_multi(res, [pd.read_csv(str(x)) for x in paths], cc, io)",
  "except Exception as e:",
  "    print(json.dumps({'executed': True, 'score': 0, 'error': 'compare error: ' + str(e)})); sys.exit(0)",
  "print(json.dumps({'executed': True, 'score': int(score), 'goldVariants': len(paths)}))",
].join("\n");

function runExecMatch(payload, options = {}) {
  const env = options.env ?? process.env;
  const python = options.python ?? defaultSpider2Python(env);
  const spawn = options.spawn ?? spawnSync;
  const run = spawn(python, ["-c", EXEC_MATCH_DRIVER], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: options.timeout ?? 120_000,
    maxBuffer: 32 * 1024 * 1024,
    env,
  });
  if (run.error !== undefined) return { ok: false, error: run.error.message };
  if (run.status !== 0) {
    return { ok: false, error: `spider2 comparator exited ${run.status}: ${String(run.stderr ?? "").trim().slice(-500)}` };
  }
  const line = String(run.stdout ?? "").trim().split("\n").filter(Boolean).at(-1);
  try {
    return { ok: true, result: JSON.parse(line) };
  } catch (error) {
    return { ok: false, error: `could not parse comparator output: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function failClosed(reason, extra = {}) {
  return {
    kind: SPIDER2_EXEC_MATCH_KIND,
    required: true,
    pass: false,
    error: reason,
    evidence: { evaluated: false, failClosed: true, referenceValuesRedacted: true, ...extra },
  };
}

/**
 * Deterministic execution-match oracle for one spider2-lite record. Gold
 * comparison config (condition_cols/ignore_order) and gold result tables are
 * operator-side; evidence carries only the instance id, execution status, and
 * the 0/1 score — never the gold rows.
 *
 * Returns undefined for non-spider2 tasks so it can sit in the batch-drive
 * oracle chain.
 */
export function evaluateSpider2Answer(task, rawAnswer, options = {}) {
  if (!isSpider2Task(task)) return undefined;
  const env = options.env ?? process.env;
  const instanceId = cleanText(task?.oracle?.instanceId ?? task?.spider2?.instanceId);
  const db = cleanText(task?.oracle?.db ?? task?.spider2?.db);
  if (instanceId === undefined || db === undefined) {
    return failClosed("spider2 task record is missing operator-side oracle.instanceId / oracle.db");
  }
  const kind = spider2InstanceKind(instanceId);
  if (kind !== "local-sqlite") {
    return failClosed(
      `spider2 instance ${instanceId} targets ${kind}; deterministic local grading requires cloud credentials (BigQuery/Snowflake) that are not provisioned`,
      { instanceId, engine: kind },
    );
  }
  const paths = spider2Paths(defaultSpider2Root(env));
  const dbPath = resolve(paths.localDbDir, `${db}.sqlite`);
  if (!existsSync(dbPath)) {
    return failClosed(`spider2 local database is not present: ${db}.sqlite`, { instanceId, db });
  }
  const extraction = extractSpider2Sql(rawAnswer);
  if (extraction.sql.length === 0) {
    return {
      kind: SPIDER2_EXEC_MATCH_KIND,
      required: true,
      pass: false,
      evidence: { evaluated: true, executed: false, referenceValuesRedacted: true, instanceId, reason: "empty SQL prediction" },
      source: `spider2-lite execution-match for ${String(task?.id ?? instanceId)}`,
    };
  }
  const ran = runExecMatch({
    db_path: dbPath,
    sql: extraction.sql,
    instance_id: instanceId,
    gold_dir: paths.goldExecDir,
    condition_cols: task?.oracle?.conditionCols ?? null,
    ignore_order: task?.oracle?.ignoreOrder === true,
  }, options);
  if (!ran.ok) return failClosed(ran.error, { instanceId });
  const outcome = ran.result;
  return {
    kind: SPIDER2_EXEC_MATCH_KIND,
    required: true,
    pass: outcome.score === 1,
    evidence: {
      evaluated: true,
      executed: outcome.executed === true,
      instanceId,
      db,
      goldVariants: outcome.goldVariants ?? null,
      extractedVia: extraction.extractedVia,
      referenceValuesRedacted: true,
      ...(outcome.error !== undefined ? { executionError: String(outcome.error).slice(0, 400) } : {}),
      source: SPIDER2_SOURCE,
    },
    source: `spider2-lite official execution-match comparator for ${String(task?.id ?? instanceId)}`,
  };
}

// Manual smoke: node spider2-evaluator.mjs <instanceId> <db> <sqlFile> [--ignore-order] [--cc 0,1]
const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === resolve(new URL(import.meta.url).pathname)) {
  const args = process.argv.slice(2);
  const positional = args.filter((a) => !a.startsWith("--"));
  const [instanceId, db, sqlFile] = positional;
  if (instanceId === undefined || db === undefined || sqlFile === undefined) {
    console.error("usage: node spider2-evaluator.mjs <instanceId> <db> <sqlFile> [--ignore-order] [--cc 0,1]");
    process.exit(2);
  }
  const ccIndex = args.indexOf("--cc");
  const conditionCols = ccIndex >= 0 && args[ccIndex + 1] !== undefined
    ? args[ccIndex + 1].split(",").map((n) => Number(n.trim()))
    : null;
  const { readFileSync } = await import("node:fs");
  const task = {
    id: `spider2-${instanceId}`,
    family: SPIDER2_FAMILY,
    oracle: { instanceId, db, conditionCols, ignoreOrder: args.includes("--ignore-order") },
  };
  const answer = "```sql\n" + readFileSync(resolve(sqlFile), "utf8") + "\n```";
  const result = evaluateSpider2Answer(task, answer);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result?.pass === true ? 0 : 1;
}
