/**
 * Cookbook 54: a CI release gate for an agent, built from the omega CLI.
 *
 * The gate runs the real CLI on a copy of agent/ the way a CI job would: the release contract policy,
 * the eval suite, a framework bundle and its check, a health probe of the deployed agent, a release
 * record under the `release` policy, and a promotion to production. It stops at the first step that
 * does not give the answer CI needs. Then it rolls the promoted release back, and it runs the gate once
 * more with a stricter suite to show where a failing eval stops it.
 *
 * Keyless: every command runs on the CLI's built-in echo model, and the "deployment" is a local HTTP
 * server. There is no live mode (see the README).
 *
 *     node examples/cookbook/54-ci-release-gate/index.mjs                                   # the demo
 *     node examples/cookbook/54-ci-release-gate/index.mjs gate <project-dir> --health-url <url>   # one gate run
 */
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain, tempDir } from "../_shared/fixtures.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const OMEGA_BIN = join(HERE, "../../../packages/cli/dist/index.js");

// 1. The real CLI in a child process, with a throwaway HOME and the update check off. Ambient Google
//    credentials are dropped to keep the gate hermetic (before F-004 and F-006, the CLI used them to
//    call Vertex AI). Asynchronous, so the health server below can answer while a command runs.
let home;
export async function omega(args, { cwd } = {}) {
  home ??= tempDir("omega-cookbook-54-home-");
  const env = { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1" };
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  for (const name of ["OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS"]) delete env[name];
  const child = spawn(process.execPath, [OMEGA_BIN, ...args], { cwd, env, timeout: 60_000 });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const exit = await new Promise((resolve) => child.on("close", resolve));
  return { args, exit, stdout, stderr, json: parseJson(stdout) };
}

// 2. The deployed agent's health endpoint. In CI this is your staging URL; here it is a local server.
export async function startHealthServer({ status = 200 } = {}) {
  const server = createServer((request, response) => {
    response.writeHead(request.url === "/health" ? status : 404, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: status === 200 ? "ok" : "unavailable" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/health`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

// 3. The gate. Each step is one CLI command plus the check CI needs from it. `release create` exits 1
//    for a blocked record but 0 for a review_required one, so that step checks the record's status too.
//    Evidence files land in .omega/gate/ so the release record can cite them.
export async function runReleaseGate({ dir, healthUrl, suite = "omega.eval.json", promotedBy = "ci" }) {
  const evidence = (name) => join(".omega", "gate", name);
  mkdirSync(join(dir, ".omega", "gate"), { recursive: true });
  const steps = [
    { step: "contract", args: ["contract", "--spec", "omega.agent.json", "--policy", "release", "--version-out", ".omega/contract.json"] },
    { step: "eval", args: ["eval", "--spec", "omega.agent.json", "--suite", suite, "--json"], save: "eval.json" },
    { step: "bundle", args: ["framework", "bundle", "--spec", "omega.agent.json", "--out-dir", ".omega/framework/app"] },
    { step: "bundle-check", args: ["framework", "check", ".omega/framework/app/omega.framework.json", "--json"], save: "framework-check.json" },
    { step: "deployment", args: ["deployment", "check", "--endpoint", healthUrl, "--json", "--out", evidence("deployment.json")] },
    {
      step: "release",
      args: [
        "release", "create", "--spec", "omega.agent.json",
        "--policy", "release", "--contract-policy", "release", "--capture-prompt",
        "--eval-result", evidence("eval.json"),
        "--framework-check-result", evidence("framework-check.json"),
        "--deployment-target", evidence("deployment.json"),
        "--json"
      ],
      passes: (run) => run.exit === 0 && run.json?.release?.status === "ready"
    },
    {
      step: "promote",
      args: (done) => ["release", "promote", done.release.json.release.id, "--environment", "production", "--promoted-by", promotedBy, "--json"]
    }
  ];

  const done = {};
  const results = [];
  for (const step of steps) {
    const run = await omega(typeof step.args === "function" ? step.args(done) : step.args, { cwd: dir });
    if (step.save) writeFileSync(join(dir, evidence(step.save)), run.stdout);
    const ok = step.passes ? step.passes(run) : run.exit === 0;
    done[step.step] = run;
    results.push({ step: step.step, ok, exit: run.exit, detail: detail(step.step, run) });
    if (!ok) break;
  }
  return { ok: results.length === steps.length && results.every((result) => result.ok), results, runs: done };
}

// 4. Rollback appends a rolled_back record for a promoted release. It changes no deployment by
//    itself: your deploy system does that, and the record says what happened and why.
export async function rollback(dir, releaseId, { by = "on-call", reason = "error rate above the SLO" } = {}) {
  return omega(["release", "rollback", releaseId, "--rolled-back-by", by, "--reason", reason, "--json"], { cwd: dir });
}

export function copyAgent() {
  const dir = tempDir("omega-cookbook-54-agent-");
  cpSync(join(HERE, "agent"), dir, { recursive: true });
  return dir;
}

function detail(step, run) {
  const json = run.json;
  if (step === "eval" && json) return evalDetail(json);
  if (step === "bundle-check" && json) return `passed=${json.result.passed}, ${json.result.errors} error(s)`;
  if (step === "deployment" && json?.target) return `target ${json.target.status}, health ${json.health?.statusCode ?? "no answer"}`;
  if ((step === "release" || step === "promote") && json?.release) return `${json.release.id} ${json.release.status} ${json.release.environment}`;
  return firstLine(run.stdout || run.stderr);
}

// The eval step's line: cases passed out of every case, the score, and each case that errored (its model call or run
// threw, so it was not judged), named so CI shows which ones to re-run.
export function evalDetail(json) {
  const total = json.passedCases + json.failedCases + (json.erroredCases ?? 0);
  const errored = (Array.isArray(json.cases) ? json.cases : []).filter((entry) => entry?.status === "errored").map((entry) => entry.id);
  const shown = errored.slice(0, 5).join(", ") + (errored.length > 5 ? `, ... (${errored.length - 5} more)` : "");
  return `${json.passedCases}/${total} cases passed, score ${json.score.toFixed(3)}${errored.length > 0 ? `; ${errored.length} errored: ${shown}` : ""}`;
}

function firstLine(text) {
  return String(text ?? "").split("\n").map((line) => line.trim()).find(Boolean) ?? "";
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function printGate(title, gate) {
  console.log(title);
  for (const result of gate.results) {
    console.log(`  ${result.ok ? "PASS" : "FAIL"}  ${result.step.padEnd(12)} exit ${result.exit}  ${result.detail}`);
  }
  console.log(`  => ${gate.ok ? "gate passed" : "gate FAILED"}`);
}

if (isMain(import.meta.url)) {
  const [command, projectDir] = process.argv.slice(2);
  if (command === "gate") {
    // One gate run in a real project directory, for a CI step. Exits 1 unless it promoted.
    const flag = process.argv.indexOf("--health-url");
    const healthUrl = flag > 0 ? process.argv[flag + 1] : undefined;
    if (!projectDir || !healthUrl) {
      console.error("usage: node index.mjs gate <project-dir> --health-url <url>");
      process.exit(2);
    }
    const gate = await runReleaseGate({ dir: projectDir, healthUrl });
    printGate(`release gate: ${projectDir}`, gate);
    process.exitCode = gate.ok ? 0 : 1;
  } else {
    const health = await startHealthServer();
    try {
      const dir = copyAgent();
      const gate = await runReleaseGate({ dir, healthUrl: health.url });
      printGate("gate: agent/ with omega.eval.json", gate);

      const promoted = gate.runs.promote?.json?.release;
      if (promoted) {
        const rolledBack = (await rollback(dir, promoted.id)).json.release;
        console.log(`\nrollback: ${promoted.id} -> ${rolledBack.id} ${rolledBack.status} (rolledBackFromReleaseId ${rolledBack.metadata.rolledBackFromReleaseId})`);
        const list = (await omega(["release", "list", "--json"], { cwd: dir })).json;
        console.log(`release store: ${list.releases.map((release) => `${release.id} ${release.status}`).join(", ")}`);
      }

      const stricter = await runReleaseGate({ dir: copyAgent(), healthUrl: health.url, suite: "stricter.eval.json" });
      console.log("");
      printGate("gate: the same agent with stricter.eval.json", stricter);
      process.exitCode = gate.ok && promoted && !stricter.ok ? 0 : 1;
    } finally {
      await health.close();
    }
  }
}
