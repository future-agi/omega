#!/usr/bin/env node
// post-oracle-repair-plan - convert execution-oracle failures into same-task repair contracts.
//
// The oracle is truth; this component does not solve a benchmark or weaken a
// gate. It extracts a compact failure contract that the next task cell can use
// to repair the exact failed public artifact/test path instead of restarting
// cold or waiting for a human to summarize logs.

import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

export const POST_ORACLE_REPAIR_PLAN_PROTOCOL = "omega-post-oracle-repair-plan/v0";

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function cleanId(value, fallback = "") {
  return cleanText(value || fallback, 180)
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, "-")
    .replace(/^-+|-+$/g, "") || fallback;
}

function unique(items) {
  const out = [];
  for (const item of items) if (item && !out.includes(item)) out.push(item);
  return out;
}

function shortHash(value) {
  return createHash("sha256").update(String(value || "")).digest("hex").slice(0, 16);
}

export function extractPublicFailureSignals(reason = "") {
  const text = String(reason == null ? "" : reason).replace(/\r\n/g, "\n");
  const out = [];
  for (const raw of text.split("\n")) {
    const line = cleanText(raw, 260);
    if (!line) continue;
    if (/(FAILED|ERROR|AssertionError|exit code|not PASSED|test_[A-Za-z0-9_]+|fail_to_pass|pass_to_pass)/i.test(line)) out.push(line);
  }
  if (!out.length) {
    const compact = cleanText(text, 320);
    if (compact) out.push(compact);
  }
  return unique(out).slice(0, 8);
}

export function classifyOracleFailureReason(reason = "") {
  const text = cleanText(reason, 2400).toLowerCase();
  const classes = [];
  const add = (id) => { if (!classes.includes(id)) classes.push(id); };
  if (/compile|compiler|syntaxerror|syntax error|gcc|clang|tsc|javac|go test|cargo|build failed|exit code/.test(text)) add("compile-or-build-failure");
  if (/missing|does not exist|no such file|not found|artifact|expected file|_exists/.test(text)) add("missing-or-wrong-artifact");
  if (/similarity|image|pixel|output|diff|mismatch|expected|assertion|fail_to_pass|pass_to_pass|test_/.test(text)) add("behavior-mismatch");
  if (/timeout|timed out|wall|stale|hung|killed|oom|out of memory/.test(text)) add("runtime-or-budget-failure");
  if (/docker|container|verifier|chrome|selenium|qemu|ssh|dependency|package|permission denied/.test(text)) add("environment-or-harness-failure");
  if (/reward=0|not resolved|oracle|executed-reality fail|pass@1 fail/.test(text)) add("oracle-rejected-candidate");
  if (!classes.length) add("unknown-oracle-failure");
  return classes;
}

export function latestOracleFailureRow({ rows = [], benchmark = "", taskId = "" } = {}) {
  const bench = cleanId(benchmark);
  const task = String(taskId || "");
  const list = Array.isArray(rows) ? rows : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const row = list[i];
    if (!row || String(row.oracle || "").toLowerCase() !== "fail") continue;
    if (bench && cleanId(row.benchmark) !== bench) continue;
    if (task && String(row.task || row.taskId || "") !== task) continue;
    return row;
  }
  return null;
}

function roleDirective(roleId, failureClasses, benchmark) {
  const role = cleanId(roleId || "member");
  const cls = new Set(failureClasses);
  if (/framer|analyst|lead/.test(role)) {
    return "Restate the oracle failure as falsifiable repair clauses; do not propose a fresh unrelated approach.";
  }
  if (/environment|operator|dependency|harness/.test(role)) {
    return cls.has("environment-or-harness-failure") || cls.has("runtime-or-budget-failure")
      ? "Reproduce the public failure in the same task environment/container and separate harness failure from candidate failure."
      : "Verify the work container/repo is healthy, then hand exact reproduction commands to the patch role.";
  }
  if (/localizer|code|repo/.test(role)) {
    return "Localize the smallest source/artifact region responsible for the failed public test or build error.";
  }
  if (/tool/.test(role)) {
    return "Search/use/forge only reusable helpers that shorten reproduction, diffing, parsing, or validation for this failure class.";
  }
  if (/patch|surgeon|implement|fix/.test(role)) {
    return "Modify only the artifact/source needed to flip the observed failure; preserve unrelated behavior.";
  }
  if (/test|verify|runner/.test(role)) {
    return "Run the public smoke/reproduction command before submission and report exact pass/fail evidence.";
  }
  if (/review|red|refut/.test(role)) {
    return "Compare the revised artifact against the oracle failure contract and reject any candidate without public execution proof.";
  }
  return benchmark === "swe"
    ? "Contribute to repo localization, patch, or visible-test proof for the failed instance."
    : "Contribute to same-task reproduction, artifact repair, or visible verifier proof for the failed instance.";
}

export function buildPostOracleRepairPlan(input = {}, opts = {}) {
  const oracleRow = input.oracleRow || latestOracleFailureRow({
    rows: input.ledgerRows,
    benchmark: input.benchmark,
    taskId: input.taskId || input.task,
  });
  const reason = cleanText(input.reason || (oracleRow && oracleRow.reason), opts.reasonChars || 1400);
  const benchmark = cleanId(input.benchmark || (oracleRow && oracleRow.benchmark), "unknown");
  const taskId = cleanText(input.taskId || input.task || (oracleRow && (oracleRow.task || oracleRow.taskId)), 240);
  if (!reason || !taskId || !benchmark) {
    return {
      protocol: POST_ORACLE_REPAIR_PLAN_PROTOCOL,
      hasPlan: false,
      reason: "missing benchmark/task/reason for post-oracle repair plan",
    };
  }

  const failureClasses = classifyOracleFailureReason(reason);
  const roles = unique((Array.isArray(input.roles) ? input.roles : []).map((r) =>
    typeof r === "string" ? r : (r && (r.roleId || r.id || r.name))
  ).map((r) => cleanId(r)).filter(Boolean));
  const requiredLoop = [
    "reproduce the visible/public failure from the oracle reason",
    "localize the minimal artifact/source cause",
    "repair the candidate without changing the oracle or hidden tests",
    "run a public smoke/verifier command and keep the evidence",
    "submit exactly one pass@1 candidate with producer-side proof",
  ];
  const publicFailureSignals = extractPublicFailureSignals(reason);
  const failureSignature = cleanId(benchmark + ":" + taskId).slice(0, 80) + ":" + shortHash(reason);
  const deltaContract = {
    failureSignature,
    publicFailureSignals,
    requiredDelta: [
      "name the exact previous failure signature being repaired",
      "state the hypothesis for why the previous artifact failed",
      "list changed artifact/source paths or explain why no edit was possible",
      "run a public command that targets at least one public failure signal",
      "record whether the next oracle failure changed, stayed identical, or passed",
    ],
  };
  const mustNot = [
    "do not restart from scratch without explaining why the prior artifact cannot be repaired",
    "do not weaken or replace acceptance/oracle checks",
    "do not claim solved without a real command/test/verifier result",
    "do not hand-code a benchmark answer into Omega source",
  ];
  const roleDirectives = roles.map((roleId) => ({
    roleId,
    directive: roleDirective(roleId, failureClasses, benchmark),
  }));
  const planId = "porp-" + cleanId(benchmark + "-" + taskId).slice(0, 90) + "-" + cleanId(failureClasses.join("-")).slice(0, 50);

  return {
    protocol: POST_ORACLE_REPAIR_PLAN_PROTOCOL,
    hasPlan: true,
    planId,
    benchmark,
    taskId,
    oracle: "fail",
    reason,
    failureClasses,
    requiredLoop,
    deltaContract,
    mustNot,
    roles,
    roleDirectives,
    evidence: {
      membersWorked: Number(input.membersWorked || (oracleRow && oracleRow.membersWorked) || 0),
      meshDelivered: Number(input.meshDelivered || (oracleRow && oracleRow.meshDelivered) || 0),
      candidateCount: Number(input.candidateCount || (oracleRow && oracleRow.candidates) || 0),
      verifierImmediate: !!(input.verifierImmediate || (oracleRow && oracleRow.verifierImmediate)),
      ts: cleanText((oracleRow && oracleRow.ts) || input.ts || "", 80),
    },
  };
}

export function renderPostOracleRepairPrompt(plan = {}, opts = {}) {
  if (!plan || !plan.hasPlan) return "";
  const maxChars = Math.max(600, Number(opts.maxChars || 3000));
  const roleLines = Array.isArray(plan.roleDirectives)
    ? plan.roleDirectives.slice(0, 12).map((r) => "  - " + r.roleId + ": " + r.directive)
    : [];
  const text = [
    "POST-ORACLE REPAIR CONTRACT (" + POST_ORACLE_REPAIR_PLAN_PROTOCOL + ")",
    "The previous execution oracle FAILED this same task. Treat that failure as the repair target, not as generic memory.",
    "Task: " + String(plan.benchmark || "") + ":" + String(plan.taskId || ""),
    "Failure classes: " + (plan.failureClasses || []).join(", "),
    "Oracle reason: " + cleanText(plan.reason, 900),
    plan.deltaContract
      ? "Failure signature: " + String(plan.deltaContract.failureSignature || "") + "\nPublic failure signals:\n" + (plan.deltaContract.publicFailureSignals || []).map((x) => "  - " + x).join("\n")
      : "",
    "Required repair loop:",
    ...(plan.requiredLoop || []).map((x, i) => "  " + (i + 1) + ". " + x),
    plan.deltaContract
      ? "Delta evidence required:\n" + (plan.deltaContract.requiredDelta || []).map((x, i) => "  " + (i + 1) + ". " + x).join("\n")
      : "",
    "Do-not-repeat rules:",
    ...(plan.mustNot || []).map((x) => "  - " + x),
    roleLines.length ? "Role focus:\n" + roleLines.join("\n") : "",
  ].filter(Boolean).join("\n");
  return text.slice(0, maxChars);
}

export function postOracleRepairAuditRow(plan = {}, meta = {}) {
  return {
    ts: meta.ts || new Date().toISOString(),
    kind: "post-oracle-repair-plan",
    protocol: POST_ORACLE_REPAIR_PLAN_PROTOCOL,
    benchmark: plan.benchmark || meta.benchmark || "",
    task: plan.taskId || meta.task || "",
    team: meta.team || "",
    planId: plan.planId || "",
    failureClasses: Array.isArray(plan.failureClasses) ? plan.failureClasses.slice(0, 12) : [],
    roles: Array.isArray(plan.roles) ? plan.roles.slice(0, 16) : [],
    requiredLoop: Array.isArray(plan.requiredLoop) ? plan.requiredLoop.slice(0, 8) : [],
    deltaContract: plan.deltaContract || null,
    evidence: plan.evidence || {},
    promptChars: renderPostOracleRepairPrompt(plan).length,
  };
}

export function runPostOracleRepairPlanSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[post-oracle-repair-plan] FAIL " + name); } };
  const tb2 = buildPostOracleRepairPlan({
    benchmark: "tb2",
    taskId: "path-tracing-reverse",
    reason: "pass@1 FAIL: executed-reality FAIL (reward=0, work-container); FAILED test_image_compiles - gcc exit code 1; FAILED test_image_similarity",
    roles: ["problem_framer", "environment_operator", "patch_surgeon", "test_runner", "reviewer"],
    membersWorked: 9,
    meshDelivered: 271,
    candidateCount: 9,
    verifierImmediate: true,
  });
  ok("tb2 failure creates plan", tb2.hasPlan && tb2.benchmark === "tb2" && tb2.taskId === "path-tracing-reverse");
  ok("classifies compile and behavior mismatch", tb2.failureClasses.includes("compile-or-build-failure") && tb2.failureClasses.includes("behavior-mismatch"));
  ok("role directives preserve committee roles", tb2.roleDirectives.length === 5 && tb2.roleDirectives.some((r) => r.roleId === "patch_surgeon"));
  const prompt = renderPostOracleRepairPrompt(tb2);
  ok("prompt requires repair loop and forbids oracle weakening", /Required repair loop/.test(prompt) && /do not weaken/i.test(prompt));
  ok("prompt carries failure signature and public signal", /Failure signature:/.test(prompt) && /test_image_similarity/.test(prompt));
  ok("delta contract requires next oracle comparison", tb2.deltaContract && /next oracle failure/.test(tb2.deltaContract.requiredDelta.join(" ")));
  ok("audit row carries prompt chars", postOracleRepairAuditRow(tb2, { team: "0" }).promptChars > 100);
  const latest = latestOracleFailureRow({
    benchmark: "swe",
    taskId: "i1",
    rows: [
      { benchmark: "swe", task: "i1", oracle: "pass", reason: "ok" },
      { benchmark: "swe", task: "i1", oracle: "fail", reason: "SWE-bench Pro oracle: not resolved - 1 fail_to_pass test not PASSED" },
    ],
  });
  const swe = buildPostOracleRepairPlan({ benchmark: "swe", taskId: "i1", oracleRow: latest });
  ok("latest fail row can seed plan", swe.hasPlan && swe.failureClasses.includes("behavior-mismatch"));
  ok("missing fields fail closed", buildPostOracleRepairPlan({}).hasPlan === false);
  console.log("[post-oracle-repair-plan-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runPostOracleRepairPlanSelftest() ? 0 : 1;
}
