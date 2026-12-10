import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  orderNotePromptGuidance,
  periodScopedEvidenceGuidance,
  productStockPromptGuidance,
  storefrontFixtureGuidance,
  storefrontPromptGuidance,
  webArenaVerifiedResponseGuidance,
} from "./webarena-model-guidance.mjs";

const ORACLE_ONLY_VALUES = [
  "B01CTR3DLE",
  "B07BVL3P1V",
  "1108",
  "1861",
  "299",
  "302",
  "the order is ready to be shipped soon!",
  "sorry we are out of stock, please reorder",
];

test("model-visible WebArena guidance contains environment help but no oracle targets", () => {
  const guidance = [
    storefrontPromptGuidance("http://localhost:7780/"),
    storefrontFixtureGuidance("http://localhost:7780/"),
    orderNotePromptGuidance(),
    productStockPromptGuidance(),
  ].join("\n");

  assert.match(guidance, /http:\/\/localhost:7780\//u);
  assert.match(guidance, /original user request/iu);
  assert.doesNotMatch(guidance, /official oracle|expected sku|entity_id|order_id/iu);
  assert.doesNotMatch(guidance, /history\[comment\]|submit.comment|is_in_stock|out of stock|comments history/iu);
  for (const value of ORACLE_ONLY_VALUES) assert.equal(guidance.includes(value), false, value);
});

test("WebArena-Verified response guidance exposes only the public schema contract", () => {
  const task = {
    eval: [{
      evaluator: "AgentResponseEvaluator",
      results_schema: { type: "array", items: { type: "string" } },
      expected: {
        task_type: "retrieve",
        status: "SUCCESS",
        retrieved_data: ["private-reference@example.test"],
      },
    }],
  };
  const guidance = webArenaVerifiedResponseGuidance(task);
  assert.match(guidance, /FINAL response must be only one valid JSON object/u);
  assert.match(guidance, /"task_type":"RETRIEVE"/u);
  assert.match(guidance, /"retrieved_data":\["result"\]/u);
  assert.doesNotMatch(guidance, /private-reference/u);

  const formatted = structuredClone(task);
  formatted.eval[0].results_schema.items.format = "url";
  assert.equal(webArenaVerifiedResponseGuidance(formatted), "");
});

test("batch planning appends the Verified JSON contract without publishing evaluator values", () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-webarena-verified-contract-"));
  try {
    const specPath = resolve(root, "input.json");
    const runDir = resolve(root, "run");
    writeFileSync(specPath, JSON.stringify([{
      id: "webarena-verified-42-r2",
      family: "webarena",
      category: "browser",
      sites: ["shopping_admin"],
      turns: ["Return the requested customer emails."],
      eval: [{
        evaluator: "AgentResponseEvaluator",
        results_schema: { type: "array", items: { type: "string" } },
        expected: {
          task_type: "retrieve",
          status: "SUCCESS",
          retrieved_data: ["private-reference@example.test"],
        },
      }],
      source: { dataset: "ServiceNow/webarena-verified", revision: "fixture", sourceTaskId: 42 },
    }]));

    const run = spawnSync(process.execPath, [
      fileURLToPath(new URL("./batch-drive.mjs", import.meta.url)),
      specPath,
      "verified-contract-plan",
    ], {
      encoding: "utf8",
      env: {
        ...process.env,
        TUI_SIM_FIXTURE_PLAN_ONLY: "1",
        TUI_SIM_RUN_DIR: runDir,
        TUI_SIM_WORKSPACE_DIR: resolve(root, "workspaces"),
      },
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const privateOutput = JSON.parse(readFileSync(resolve(runDir, ".private", "result.json"), "utf8"));
    const visibleTurn = privateOutput.results[0].turns[0];
    assert.match(visibleTurn, /WebArena-Verified response contract/u);
    assert.match(visibleTurn, /"task_type":"RETRIEVE"/u);
    assert.doesNotMatch(visibleTurn, /private-reference/u);

    const publicOutput = JSON.parse(run.stdout);
    assert.equal(publicOutput.results[0].turns, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("batch prompt and fixture builders do not interpolate oracle-only fields", () => {
  const source = readFileSync(new URL("./batch-drive.mjs", import.meta.url), "utf8");
  const promptBuilder = /function augmentWebArenaTurn[\s\S]*?\n\}\n\nfunction rawPromptTurns/u.exec(source)?.[0] ?? "";
  const fixtureBuilder = /function materializeWebArenaShoppingFixture[\s\S]*?\n\}\n\nfunction materializeWebArenaFixture/u.exec(source)?.[0] ?? "";

  assert.notEqual(promptBuilder, "");
  assert.notEqual(fixtureBuilder, "");
  assert.doesNotMatch(promptBuilder, /expectedSku|expectedComment|\.orderId|\.productId/iu);
  assert.doesNotMatch(fixtureBuilder, /expectedSku|expectedComment|\.orderId|\.productId/iu);
  assert.doesNotMatch(promptBuilder, /history\[comment\]|submit.comment|is_in_stock|out of stock/iu);
});

test("fixture planning keeps the real task id external to an anonymous model workspace", () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-webarena-no-leak-"));
  try {
    const specPath = resolve(root, "input.json");
    const runDir = resolve(root, "run");
    const workspaceDir = resolve(root, "workspaces");
    writeFileSync(specPath, JSON.stringify([{
      id: "webarena-504",
      family: "webarena",
      category: "browser",
      turns: ["On shopping_admin, set the Selene Yoga Hoodie to out of stock."],
    }]));

    const run = spawnSync(process.execPath, [
      fileURLToPath(new URL("./batch-drive.mjs", import.meta.url)),
      specPath,
      "label-containing-webarena-504",
    ], {
      encoding: "utf8",
      env: {
        ...process.env,
        TUI_SIM_FIXTURE_PLAN_ONLY: "1",
        TUI_SIM_RUN_DIR: runDir,
        TUI_SIM_WORKSPACE_DIR: workspaceDir,
      },
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const publicOutput = JSON.parse(run.stdout);
    assert.equal(publicOutput.results[0].extraArgs, undefined);
    assert.equal(publicOutput.results[0].fixture, undefined);
    assert.equal(publicOutput.results[0].turns, undefined);

    const output = JSON.parse(readFileSync(resolve(runDir, ".private", "result.json"), "utf8"));
    const result = output.results[0];
    const fixtureFlag = result.extraArgs.indexOf("--tui-sim-tool-fixture");
    assert.ok(fixtureFlag >= 0);
    const fixturePath = result.extraArgs[fixtureFlag + 1];
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));

    const workspaceName = basename(result.workspace);
    assert.match(workspaceName, /^task-1-[a-f0-9]{12}$/u);
    assert.doesNotMatch(workspaceName, /webarena|504|label-containing/iu);
    assert.equal(Object.hasOwn(result.fixture, "sourceTaskId"), true);
    assert.equal(result.fixture.sourceTaskId, "webarena-504");
    assert.equal(result.fixture.path, undefined);
    assert.equal(fixturePath.startsWith(`${result.workspace}/`), false);
    assert.equal(Object.hasOwn(fixture, "sourceTaskId"), false);
    assert.doesNotMatch(JSON.stringify(fixture), /webarena-504|\b1108\b|\bWH05\b/u);
    assert.doesNotMatch(result.turns.join("\n"), /\b1108\b|\bWH05\b/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("GitLab fixture planning exposes only the target and login while host scoring stays private", () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-webarena-gitlab-no-leak-"));
  try {
    const specPath = resolve(root, "input.json");
    const runDir = resolve(root, "run");
    const workspaceDir = resolve(root, "workspaces");
    writeFileSync(specPath, JSON.stringify([{
      id: "webarena-751",
      family: "webarena",
      category: "browser",
      sites: ["gitlab"],
      turns: ["Create the requested private project and members."],
      webarena: {
        sourceTask: {
          task_id: 751,
          sites: ["gitlab"],
          start_url: "__GITLAB__",
          storage_state: "./.auth/gitlab_state.json",
        },
      },
    }]));

    const run = spawnSync(process.execPath, [
      fileURLToPath(new URL("./batch-drive.mjs", import.meta.url)),
      specPath,
      "gitlab-plan",
    ], {
      encoding: "utf8",
      env: {
        ...process.env,
        TUI_SIM_FIXTURE_PLAN_ONLY: "1",
        TUI_SIM_RUN_DIR: runDir,
        TUI_SIM_WORKSPACE_DIR: workspaceDir,
      },
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const publicOutput = JSON.parse(run.stdout);
    assert.equal(publicOutput.results[0].extraArgs, undefined);
    assert.equal(publicOutput.results[0].fixture, undefined);
    assert.equal(publicOutput.results[0].turns, undefined);

    const output = JSON.parse(readFileSync(resolve(runDir, ".private", "result.json"), "utf8"));
    const result = output.results[0];
    const fixtureFlag = result.extraArgs.indexOf("--tui-sim-tool-fixture");
    const fixture = JSON.parse(readFileSync(result.extraArgs[fixtureFlag + 1], "utf8"));
    const visible = JSON.stringify(fixture);

    assert.equal(result.fixture.sourceTaskId, "webarena-751");
    assert.equal(fixture.site, "gitlab");
    assert.equal(Object.hasOwn(fixture, "sourceTaskId"), false);
    assert.match(visible, /http:\/\/localhost:8023\//u);
    assert.match(visible, /byteblaze/u);
    assert.match(visible, /hello1234/u);
    assert.doesNotMatch(visible, /AGISite|Seirdy|vinta|visibility_level|postgresql|official evaluator/iu);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("batch evaluates official WebArena evidence before destroying the lease", () => {
  const source = readFileSync(new URL("./batch-drive.mjs", import.meta.url), "utf8");
  assert.match(source, /probeWebArenaOfficialEvaluator\(task, webArenaLease\)/u);
  // The graded answer stays bound to the rendered final assistant output: the
  // call site resolves through resolveGradedFinalAnswer(timeline), which binds
  // the rendered answer to finalAssistantOutput(timeline) and only substitutes
  // the exact transcript text when it whitespace-aligns with what rendered.
  assert.match(
    source,
    /resolveGradedFinalAnswer\(\{\s*workspace:\s*runtimeState\.root,\s*sessionId: `\$\{stem\}-session`,\s*timeline,\s*\}\)/u,
  );
  assert.match(
    source,
    /resolveGradedFinalAnswer\([\s\S]*?renderedAnswer = finalAssistantOutput\(timeline\)[\s\S]*?resolveExactFinalAnswer\(\{ workspace, sessionId, renderedAnswer \}\)/u,
  );
  assert.match(source, /evaluateWebArenaOfficialTask\([\s\S]*?answer: finalAnswer\.answer/u);
  assert.match(
    source,
    /const cleanupWebArena = createOneShotCleanup\(\(\) => stopWebArenaTaskLease\(webArenaLease\)\)/u,
  );
  const scoring = source.lastIndexOf("evaluateWebArenaOfficialTask({");
  const cleanup = source.lastIndexOf("webArenaCleanup = cleanupWebArena()");
  assert.ok(scoring >= 0 && cleanup > scoring, "official state must be scored while the private lease is alive");
});

test("time-window rule is bidirectional and general: summary widgets never ground period-scoped answers", () => {
  const guidance = periodScopedEvidenceGuidance();
  // Both directions of the window mismatch are covered.
  assert.match(guidance, /never valid evidence for a question scoped to a period/iu);
  assert.match(guidance, /neither a specific period nor the entire history/iu);
  assert.match(guidance, /entire-history questions/iu);
  assert.match(guidance, /explicit from\/to date range matching exactly the asked period/iu);
  // Disagreement tiebreak: the explicitly period-filtered view wins.
  assert.match(guidance, /trust the explicitly period-filtered view/iu);
  // General contract only: no product, answer, or task identifiers.
  assert.doesNotMatch(guidance, /sku|B0\d|order_id|entity_id|bestsell|quantity|20\d\d|january|february|march|april|may|june|july|august|september|october|november|december/iu);
  for (const value of ORACLE_ONLY_VALUES) assert.equal(guidance.includes(value), false, value);
});
