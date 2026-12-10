// Tests "Check a deployment": the script's three outcomes (the page's output block), the evidence a
// release record reads, the target-file variation, and the limits the page states. Every command is
// the built CLI against a stand-in health endpoint on 127.0.0.1.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startHealthEndpoint } from "../support/local-servers.ts";
import { scratchProject } from "../support/omega-cli.ts";
import { CASES, SCRIPT, main, type Evidence } from "./check.ts";

const TARGET_FILE = fileURLToPath(new URL("./deployment.target.json", import.meta.url));

test("check that it works: ready with the key, failed without it, degraded on a 503", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { lines, runs } = await main();
  assert.deepEqual(runs.map((run) => run.exit), [0, 1, 1]);
  assert.deepEqual(lines, [
    "deployed and healthy: Deployment ready: Deployment adapter kubernetes is ready for support-api. (exit 0)",
    "  evidence: target ready, health ready, adapter ready",
    "OPENAI_API_KEY not set: Deployment not ready: Deployment adapter kubernetes has 1 readiness finding for support-api. (exit 1)",
    "  evidence: target failed, health ready, adapter failed",
    "  critical missing_credential: Deployment adapter kubernetes is missing credential ref OPENAI_API_KEY.",
    "endpoint answers 503: Deployment not ready: Deployment adapter kubernetes has 1 readiness finding for support-api. (exit 1)",
    "  evidence: target degraded, health degraded, adapter degraded",
    "  warning health_not_ready: Deployment target support-api health is degraded."
  ]);
  assert.equal(CASES.length, 3);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});

test("steps 1 and 3: the body expectation and the evidence file", async () => {
  const endpoint = await startHealthEndpoint();
  const project = scratchProject(null, "omega-check-deployment-");
  const env = { HEALTH_URL: endpoint.healthUrl, ROLLBACK_TO: "rel_previous", OPENAI_API_KEY: "set" };
  try {
    // A 200 whose body lacks "status":"ok" misses the expectation: health is degraded.
    endpoint.state.body = { status: "starting" };
    const starting = await project.bash(SCRIPT, [], env);
    assert.equal(starting.exit, 1);
    const evidence = JSON.parse(readFileSync(join(project.dir, ".omega/gate/deployment.json"), "utf8")) as Evidence & {
      action: string;
      target: { id: string; kind: string; environment: string; adapter: string };
      health: { metadata: { expectedStatus: number; expectedBodyContains: string[] } };
      adapterReadiness: { rollbackRef: string; requiredCapabilities: string[]; resolvedCredentialRefs: string[] };
    };
    assert.equal(evidence.action, "deployment.check");
    assert.equal(evidence.health.statusCode, 200);
    assert.equal(evidence.health.status, "degraded");
    assert.deepEqual(evidence.health.metadata.expectedBodyContains, ['"status":"ok"']);
    assert.equal(evidence.health.metadata.expectedStatus, 200);
    assert.deepEqual(
      [evidence.target.id, evidence.target.kind, evidence.target.environment, evidence.target.adapter],
      ["support-api", "kubernetes", "production", "kubernetes"]
    );
    assert.equal(evidence.adapterReadiness.rollbackRef, "rel_previous");
    assert.deepEqual(evidence.adapterReadiness.requiredCapabilities, ["health_check", "rollback"]);
    assert.deepEqual(evidence.adapterReadiness.resolvedCredentialRefs, ["OPENAI_API_KEY"]);
  } finally {
    project.remove();
    await endpoint.close();
  }
});

test("step 2: a required rollback capability with no rollback ref is a critical finding", async () => {
  const endpoint = await startHealthEndpoint();
  const project = scratchProject(null, "omega-check-deployment-");
  try {
    const run = await project.omega([
      "deployment", "check", "--endpoint", endpoint.healthUrl, "--id", "support-api", "--adapter", "kubernetes",
      "--required-capability", "rollback", "--observed-capability", "rollback", "--json"
    ]);
    assert.equal(run.exit, 1);
    const payload = JSON.parse(run.stdout) as Evidence;
    assert.deepEqual(payload.adapterReadiness.findings.map((f) => [f.severity, f.kind]), [["critical", "missing_rollback"]]);
    // A readiness flag with no adapter fails with missing_adapter.
    const noAdapter = await project.omega(["deployment", "check", "--endpoint", endpoint.healthUrl, "--rollback-ref", "rel_1", "--json"]);
    assert.equal(noAdapter.exit, 1);
    assert.deepEqual((JSON.parse(noAdapter.stdout) as Evidence).adapterReadiness.findings.map((f) => f.kind), ["missing_adapter"]);
  } finally {
    project.remove();
    await endpoint.close();
  }
});

test("step 4: a release record reads the evidence; its deployment gate passes only on a ready target", async () => {
  const endpoint = await startHealthEndpoint();
  const project = scratchProject(null, "omega-check-deployment-");
  project.write("omega.agent.json", JSON.stringify({ id: "support", name: "Support", instructions: "Answer.", model: "echo" }));
  const env = { HEALTH_URL: endpoint.healthUrl, ROLLBACK_TO: "rel_previous" };
  const deploymentGate = async (policy: string) => {
    // The command step 4 shows (with the policy under test), and the gate line it prints.
    const created = await project.omega([
      "release", "create", "--spec", "omega.agent.json", "--policy", policy, "--contract-policy", "release",
      "--deployment-target", ".omega/gate/deployment.json"
    ]);
    // A blocked record exits 1; every other record exits 0.
    assert.equal(created.exit, /^Omega release: blocked$/m.test(created.stdout) ? 1 : 0, created.stderr);
    return created.stdout.split("\n").find((line) => / deployment: /.test(line));
  };
  try {
    assert.equal((await project.bash(SCRIPT, [], { ...env, OPENAI_API_KEY: "set" })).exit, 0);
    assert.equal(await deploymentGate("release"), "- REQUIRED PASSED deployment: 1 deployment target ready.");
    assert.equal((await project.bash(SCRIPT, [], env)).exit, 1);
    assert.equal(await deploymentGate("release"), "- REQUIRED FAILED deployment: 1 deployment target need review.");
    // Under development the gate is optional, and a degraded target is only a warning.
    endpoint.state.status = 503;
    assert.equal((await project.bash(SCRIPT, [], { ...env, OPENAI_API_KEY: "set" })).exit, 1);
    assert.equal(await deploymentGate("development"), "- OPTIONAL WARNING deployment: 1 deployment target need review.");
    assert.equal(await deploymentGate("release"), "- REQUIRED FAILED deployment: 1 deployment target need review.");
  } finally {
    project.remove();
    await endpoint.close();
  }
});

test("variation: a target file names the target; its fields win over the target flags", async () => {
  const endpoint = await startHealthEndpoint();
  const project = scratchProject(null, "omega-check-deployment-");
  try {
    const target = JSON.parse(readFileSync(TARGET_FILE, "utf8")) as Record<string, string>;
    assert.equal(target.healthUrl, "https://agents.example.com/support/health");
    project.write("deployment.target.json", JSON.stringify({ ...target, healthUrl: endpoint.healthUrl }));
    // The command the variation shows.
    const shown = ["deployment", "check", "--target", "deployment.target.json", "--expected-status", "200",
      "--out", ".omega/gate/deployment.json"];
    const run = await project.omega(shown);
    assert.equal(run.exit, 0, run.stdout + run.stderr);
    assert.equal(run.stdout.trim(), "Deployment ready: Deployment adapter kubernetes is ready for support-api.");
    // The target flags are ignored when a target file is given.
    const flagged = await project.omega([...shown, "--id", "other", "--kind", "docker", "--environment", "staging"]);
    assert.equal(flagged.exit, 0);
    const evidence = JSON.parse(readFileSync(join(project.dir, ".omega/gate/deployment.json"), "utf8")) as {
      target: { id: string; kind: string; status: string };
    };
    assert.deepEqual([evidence.target.id, evidence.target.kind, evidence.target.status], ["support-api", "kubernetes", "ready"]);
  } finally {
    project.remove();
    await endpoint.close();
  }
});

test("limits: only a 2xx passes, and an unreachable endpoint fails", async () => {
  const endpoint = await startHealthEndpoint({ status: 503, body: { status: "down" } });
  const project = scratchProject(null, "omega-check-deployment-");
  try {
    const listed = await project.omega(["deployment", "check", "--endpoint", endpoint.healthUrl, "--expected-status", "503"]);
    assert.equal(listed.exit, 1, "--expected-status 503 still fails: the probe also needs a 2xx");
    assert.match(listed.stdout, /responded but missed health expectations \(503\)/);
    endpoint.state.status = 200;
    const plain = await project.omega(["deployment", "check", "--endpoint", endpoint.healthUrl, "--id", "support-api"]);
    assert.equal(plain.exit, 0);
    assert.equal(plain.stdout.trim(), "Deployment ready: Deployment target support-api is ready (200).");
    await endpoint.close();
    const gone = await project.omega(["deployment", "check", "--endpoint", endpoint.healthUrl, "--id", "support-api", "--timeout-ms", "2000"]);
    assert.equal(gone.exit, 1);
    assert.equal(gone.stdout.trim(), "Deployment not ready: Deployment target support-api health check failed.");
  } finally {
    project.remove();
  }
});
