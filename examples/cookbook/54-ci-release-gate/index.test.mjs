// Keyless test for cookbook 54. Run: node --test examples/cookbook/54-ci-release-gate/index.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import * as releaseGate from "./index.mjs";
import "./ci-recipe.test.mjs"; // the GitHub Actions job in eval-gate.yml, run by the cookbook runner with this file

const { copyAgent, evalDetail, omega, rollback, runReleaseGate, startHealthServer } = releaseGate;

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const INDEX = fileURLToPath(new URL("./index.mjs", import.meta.url));
const readJson = (dir, file) => JSON.parse(readFileSync(join(dir, file), "utf8"));
const REQUIRED_GATES = ["contract", "contract_policy", "prompt_version", "framework_check", "deployment", "eval"];

let health;
let dir;
let gate;
before(async () => {
  health = await startHealthServer();
  dir = copyAgent();
  gate = await runReleaseGate({ dir, healthUrl: health.url });
});
after(() => health.close());

test("the gate runs all seven steps, records a ready release under the release policy and promotes it", () => {
  assert.deepEqual(gate.results.map((result) => [result.step, result.ok]), [
    ["contract", true], ["eval", true], ["bundle", true], ["bundle-check", true], ["deployment", true], ["release", true], ["promote", true]
  ]);
  assert.equal(gate.ok, true);

  // The evidence files the release record cites are what each step wrote.
  const evalResult = readJson(dir, ".omega/gate/eval.json");
  assert.deepEqual([evalResult.passed, evalResult.passedCases, evalResult.failedCases], [true, 2, 0]);
  assert.deepEqual(evalResult.cases.map((item) => item.output), [
    "Echo: Ticket 4411: CSV export in Reports fails with error 500 since this morning.",
    "Echo: Ticket 4412: the Billing page shows an empty invoice list."
  ]);
  const deployment = readJson(dir, ".omega/gate/deployment.json");
  assert.deepEqual([deployment.target.status, deployment.health.statusCode, deployment.target.endpoint], ["ready", 200, health.url]);

  // The record: release policy, every required gate passed, the release contract policy evaluated.
  const release = gate.runs.release.json.release;
  assert.equal(release.status, "ready");
  assert.equal(release.policy.id, "release");
  const required = release.gates.filter((item) => item.required);
  assert.deepEqual(required.map((item) => item.id).sort(), [...REQUIRED_GATES].sort());
  assert.ok(required.every((item) => item.status === "passed"), JSON.stringify(required));
  assert.equal(release.gates.find((item) => item.id === "contract_policy").summary, "Contract policy release passed.");
  assert.equal(release.promptVersions.length, 1);

  // Promotion appends a new record that points back at the ready one.
  const promoted = gate.runs.promote.json.release;
  assert.notEqual(promoted.id, release.id);
  assert.deepEqual([promoted.status, promoted.environment], ["promoted", "production"]);
  assert.equal(promoted.metadata.promotedFromReleaseId, release.id);
  assert.equal(promoted.metadata.promotedBy, "ci");
});

test("rollback appends a rolled_back record; a rolled-back record cannot be promoted, the earlier ready one can", async () => {
  const release = gate.runs.release.json.release;
  const promoted = gate.runs.promote.json.release;
  const rolledBack = await rollback(dir, promoted.id);
  assert.equal(rolledBack.exit, 0);
  assert.deepEqual([rolledBack.json.release.status, rolledBack.json.release.environment], ["rolled_back", "production"]);
  assert.equal(rolledBack.json.release.metadata.rolledBackFromReleaseId, promoted.id);
  assert.equal(rolledBack.json.release.metadata.reason, "error rate above the SLO");

  // The store is append-only: the promoted record keeps its status.
  const list = (await omega(["release", "list", "--json"], { cwd: dir })).json;
  assert.deepEqual(list.releases.map((item) => [item.id, item.status]), [
    [release.id, "ready"], [promoted.id, "promoted"], [rolledBack.json.release.id, "rolled_back"]
  ]);

  const again = await omega(["release", "promote", rolledBack.json.release.id, "--environment", "production"], { cwd: dir });
  assert.equal(again.exit, 1);
  assert.match(again.stdout, /^Promotion refused: .* -> production$/m);
  assert.match(again.stdout, /^Release status: rolled_back$/m);
  // The reason names the record's own status (W-038), not the recomputed gate status.
  assert.match(`${again.stdout}${again.stderr}`, /Agent release 'rel_[0-9a-f]+' is rolled_back and cannot be promoted\./);
  assert.doesNotMatch(`${again.stdout}${again.stderr}`, /not ready \(ready\)/);

  const back = await omega(["release", "promote", release.id, "--environment", "production", "--json"], { cwd: dir });
  assert.equal(back.exit, 0);
  assert.equal(back.json.release.status, "promoted");
});

test("a failing eval stops the gate; release create with failing evidence records a blocked release and exits 1, and promote refuses", async () => {
  const stricter = await runReleaseGate({ dir: copyAgent(), healthUrl: health.url, suite: "stricter.eval.json" });
  assert.deepEqual(stricter.results.map((result) => [result.step, result.ok, result.exit]), [["contract", true, 0], ["eval", false, 1]]);
  const failed = stricter.runs.eval.json.cases.filter((item) => !item.passed);
  assert.deepEqual(failed.map((item) => item.id), ["drops-the-ticket-number"]);

  // create records the blocked release and exits 1 (it exits 0 only for a record that is not blocked).
  const evalRun = await omega(["eval", "--spec", "omega.agent.json", "--suite", "stricter.eval.json", "--json"], { cwd: dir });
  writeFileSync(join(dir, ".omega/gate/eval-stricter.json"), evalRun.stdout);
  const blocked = await omega([
    "release", "create", "--spec", "omega.agent.json", "--policy", "release", "--contract-policy", "release", "--capture-prompt",
    "--eval-result", ".omega/gate/eval-stricter.json",
    "--framework-check-result", ".omega/gate/framework-check.json",
    "--deployment-target", ".omega/gate/deployment.json", "--json"
  ], { cwd: dir });
  assert.equal(blocked.exit, 1);
  assert.equal(blocked.json.release.status, "blocked");
  assert.deepEqual(
    blocked.json.release.gates.filter((item) => item.required && item.status !== "passed").map((item) => [item.id, item.status]),
    [["eval", "failed"]]
  );
  const refused = await omega(["release", "promote", blocked.json.release.id, "--environment", "production"], { cwd: dir });
  assert.equal(refused.exit, 1);
  assert.match(refused.stdout, /^Release status: blocked$/m);
});

test("without --contract-policy release, a spec that fails the release contract policy is released and promoted", async () => {
  const spec = readJson(dir, "omega.agent.json");
  writeFileSync(join(dir, "handoff.agent.json"), JSON.stringify({ ...spec, handoffs: ["human-reviewer"] }, null, 2));
  const contract = await omega(["contract", "--spec", "handoff.agent.json", "--policy", "release"], { cwd: dir });
  assert.equal(contract.exit, 1);
  assert.match(contract.stdout, /ERROR policy\.handoff_unresolved \$\.handoffs\[0\]/);

  const evidence = ["--eval-result", ".omega/gate/eval.json", "--framework-check-result", ".omega/gate/framework-check.json", "--deployment-target", ".omega/gate/deployment.json"];
  const byDefault = await omega(["release", "create", "--spec", "handoff.agent.json", "--policy", "release", "--capture-prompt", ...evidence, "--json"], { cwd: dir });
  assert.equal(byDefault.json.release.status, "ready");
  assert.equal(byDefault.json.release.gates.find((item) => item.id === "contract_policy").summary, "Contract policy development passed.");
  const promoted = await omega(["release", "promote", byDefault.json.release.id, "--environment", "production", "--json"], { cwd: dir });
  assert.deepEqual([promoted.exit, promoted.json.release.status], [0, "promoted"]);

  const strict = await omega(["release", "create", "--spec", "handoff.agent.json", "--policy", "release", "--contract-policy", "release", "--capture-prompt", ...evidence, "--json"], { cwd: dir });
  assert.equal(strict.json.release.status, "blocked");
  assert.equal(strict.json.release.gates.find((item) => item.id === "contract_policy").status, "failed");
});

test("--deployment-endpoint alone records a planned target, not a ready one; deployment check probes and fails", async () => {
  const dead = "http://127.0.0.1:1/health";
  const check = await omega(["deployment", "check", "--endpoint", dead], { cwd: dir });
  assert.equal(check.exit, 1);
  assert.match(check.stdout, /^Deployment not ready: .* health check failed\.$/m);

  const release = await omega([
    "release", "create", "--spec", "omega.agent.json", "--policy", "release", "--contract-policy", "release", "--capture-prompt",
    "--eval-result", ".omega/gate/eval.json", "--framework-check-result", ".omega/gate/framework-check.json",
    "--deployment-endpoint", dead, "--json"
  ], { cwd: dir });
  // Nothing probes the URL, so the target is only planned and the required deployment gate does not pass.
  assert.equal(release.json.release.evidence.find((item) => item.kind === "deployment_target").status, "planned");
  assert.notEqual(release.json.release.status, "ready");
  assert.notEqual(release.json.release.gates.find((item) => item.id === "deployment").status, "passed");
});

test("the gate stops at release create when the record is review_required, although create exits 0", async () => {
  // No tools: the contract is only degraded (WARNING tools.empty). `contract --policy release` allows
  // warnings, so every step before release passes; the release policy does not, so the record is
  // review_required. The gate reads that from the JSON and never reaches promote.
  const project = copyAgent();
  const { tools, ...spec } = readJson(project, "omega.agent.json");
  assert.deepEqual(tools, ["remember"]);
  writeFileSync(join(project, "omega.agent.json"), JSON.stringify(spec, null, 2));
  const result = await runReleaseGate({ dir: project, healthUrl: health.url });
  assert.deepEqual(result.results.map((item) => [item.step, item.ok, item.exit]), [
    ["contract", true, 0], ["eval", true, 0], ["bundle", true, 0], ["bundle-check", true, 0], ["deployment", true, 0], ["release", false, 0]
  ]);
  const release = result.runs.release.json.release;
  assert.equal(release.status, "review_required");
  assert.equal(release.gates.find((item) => item.id === "contract").status, "warning");
  assert.equal(result.runs.promote, undefined);
});

test("--environment production without --policy uses the development policy: only the contract is required", async () => {
  const project = copyAgent();
  const run = await omega(["release", "create", "--spec", "omega.agent.json", "--environment", "production", "--json"], { cwd: project });
  assert.equal(run.exit, 0, run.stderr);
  const release = run.json.release;
  assert.deepEqual([release.status, release.environment, release.policy.id], ["ready", "production", "development"]);
  assert.deepEqual(release.gates.filter((item) => item.required).map((item) => item.id), ["contract"]);
});

test("an unhealthy deployment stops the gate at the deployment step", async () => {
  const sick = await startHealthServer({ status: 503 });
  try {
    const result = await runReleaseGate({ dir: copyAgent(), healthUrl: sick.url });
    assert.deepEqual(result.results.map((item) => [item.step, item.ok]), [
      ["contract", true], ["eval", true], ["bundle", true], ["bundle-check", true], ["deployment", false]
    ]);
    assert.equal(result.runs.deployment.exit, 1);
    assert.equal(result.runs.deployment.json.health.statusCode, 503);
  } finally {
    await sick.close();
  }
});

test("node index.mjs runs the demo; node index.mjs gate <dir> runs one gate and exits by its verdict", async () => {
  const demo = await node([INDEX]);
  assert.equal(demo.exit, 0, demo.stderr);
  assert.match(demo.stdout, /^  PASS  promote {6}exit 0  rel_[0-9a-f]+ promoted production$/m);
  assert.match(demo.stdout, /^rollback: rel_[0-9a-f]+ -> rel_[0-9a-f]+ rolled_back/m);
  assert.match(demo.stdout, /^  FAIL  eval {9}exit 1  1\/2 cases passed, score 0\.833$/m);

  const project = copyAgent();
  const one = await node([INDEX, "gate", project, "--health-url", health.url]);
  assert.equal(one.exit, 0, one.stdout + one.stderr);
  const list = (await omega(["release", "list", "--json"], { cwd: project })).json;
  assert.deepEqual(list.releases.map((item) => [item.status, item.environment]), [["ready", "development"], ["promoted", "production"]]);
  assert.equal((await node([INDEX, "gate"])).exit, 2);
});

async function node(args) {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const child = spawn(process.execPath, args, { env });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const exit = await new Promise((resolve) => child.on("close", resolve));
  return { exit, stdout, stderr };
}

test("evalDetail names and counts the errored cases from omega eval JSON", async (t) => {
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { messages, stream } = JSON.parse(body);
    const input = messages.findLast((message) => message.role === "user")?.content;
    if (input !== "Check ticket one.") {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Fixture provider failure" } }));
      return;
    }

    const message = { role: "assistant", content: "Resolved" };
    if (stream) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", choices: [{ index: 0, delta: message, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      response.end("data: [DONE]\n\n");
    } else {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ id: "fixture", object: "chat.completion", choices: [{ index: 0, message, finish_reason: "stop" }] }));
    }
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const spec = ".omega/gate/detail.agent.json";
  const suite = ".omega/gate/detail.eval.json";
  writeFileSync(join(dir, spec), JSON.stringify({ id: "detail", name: "Eval detail", instructions: "Check the ticket.", model: "omega-gateway" }));
  writeFileSync(join(dir, suite), JSON.stringify({
    id: "detail", judges: [{ kind: "output.exact", params: { text: "Resolved" } }],
    cases: ["one", "two", "three"].map((id) => ({ id, input: `Check ticket ${id}.` }))
  }));
  const run = await omega([
    "eval", "--spec", spec, "--suite", suite, "--json", "--provider", "chat-completions",
    "--base-url", `http://127.0.0.1:${server.address().port}/v1`, "--model", "fixture",
    "--api-key-env", "OMEGA_RELEASE_GATE_FIXTURE_API_KEY"
  ], { cwd: dir });
  assert.equal(run.exit, 1, run.stdout + run.stderr);
  assert.ok(run.json, run.stdout + run.stderr);
  assert.equal(evalDetail(run.json), "1/3 cases passed, score 0.333; 2 errored: two, three");
});

test("evalDetail omits the error suffix when each case is judged", () => {
  const json = {
    passedCases: 1, failedCases: 1, erroredCases: 0, score: 0.75,
    cases: [{ id: "one", status: "passed" }, { id: "two", status: "failed" }]
  };
  assert.equal(evalDetail(json), "1/2 cases passed, score 0.750");
});

test("evalDetail lists the first five errored IDs and counts the rest", () => {
  const erroredIds = ["three", "one", "six", "two", "five", "four", "seven"];
  const json = {
    passedCases: 1, failedCases: 1, erroredCases: erroredIds.length, score: 1 / 9,
    cases: [
      { id: "pass", status: "passed" },
      ...erroredIds.map((id) => ({ id, status: "errored" })),
      { id: "fail", status: "failed" }
    ]
  };
  assert.equal(evalDetail(json), "1/9 cases passed, score 0.111; 7 errored: three, one, six, two, five, ... (2 more)");
});
