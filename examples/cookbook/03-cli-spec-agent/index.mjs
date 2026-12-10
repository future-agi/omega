/**
 * Cookbook 03: a spec-file agent and the CI gate around it, all through the omega CLI.
 *
 * The agent is two JSON files you check into git: agent/omega.agent.json (the AgentSpec) and
 * agent/omega.eval.json (its eval suite). The gate runs the real CLI on a copy of them the way a CI
 * job would (validate, run, eval, then the release contract policy) and fails unless every command
 * exits with the code CI expects. Then it scaffolds a fuller project with `omega init` and runs the
 * same commands on that, where the release policy is expected to say no.
 *
 * Keyless by default: every command runs on the built-in `echo` model. With OMEGA_LIVE_MODEL=<vendor>:<model>
 * (or OMEGA_LIVE_VERTEX=1 and OMEGA_VERTEX_CREDS for Vertex AI) the `run` step of the first gate asks it: one call.
 *
 *     node examples/cookbook/03-cli-spec-agent/index.mjs
 */
import { spawnSync } from "node:child_process";
import { cpSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { appendJsonLine, isMain, tempDir } from "../_shared/fixtures.mjs";
import { isLive } from "@omega/core/testing";

const HERE = dirname(fileURLToPath(import.meta.url));
const OMEGA_BIN = join(HERE, "../../../packages/cli/dist/index.js");
export const SAMPLE_INPUT = "Merged: add CSV export; fix login timeout";

// 1. Run the real CLI in a child process, with a throwaway HOME and the update check off. Ambient
//    Google credentials are dropped: with OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA or GOOGLE_APPLICATION_CREDENTIALS set, the
//    CLI can route chat and memory embeddings to Vertex AI and bill that project (F-004, F-006).
let home;
export function cliEnv(extra = {}) {
  home ??= tempDir("omega-cookbook-03-home-");
  const env = { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1" };
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  for (const name of ["OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS"]) delete env[name];
  return { ...env, ...extra };
}

export function omega(args, { cwd, env } = {}) {
  const run = spawnSync(process.execPath, [OMEGA_BIN, ...args], { cwd, env: cliEnv(env), encoding: "utf8", timeout: 60_000 });
  return { command: `omega ${args.map(quote).join(" ")}`, exit: run.status, stdout: run.stdout, stderr: run.stderr };
}

// 2. The gate: each step is one CLI command plus the exit code CI expects from it. The copy of agent/
//    keeps what the commands write (.omega/contract.json) out of your checkout.
export function gateSteps({ live = false } = {}) {
  return [
    { step: "validate", args: ["validate", "--spec", "omega.agent.json"], expect: 0 },
    {
      step: "run",
      args: ["run", "--spec", "omega.agent.json", "--input", SAMPLE_INPUT, ...(live ? liveRunArgs() : [])],
      expect: 0,
      ...(live ? { env: liveRunEnv() } : {})
    },
    { step: "eval", args: ["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json"], expect: 0 },
    {
      step: "contract",
      args: ["contract", "--spec", "omega.agent.json", "--policy", "release", "--version-out", ".omega/contract.json"],
      expect: 0
    }
  ];
}

export function copyAgent() {
  const dir = tempDir("omega-cookbook-03-agent-");
  cpSync(join(HERE, "agent"), dir, { recursive: true });
  return dir;
}

export function runGate({ dir, steps }) {
  const results = steps.map((step) => {
    const result = omega(step.args, { cwd: dir, env: step.env });
    return { ...step, ...result, ok: result.exit === step.expect };
  });
  return { dir, ok: results.every((result) => result.ok), results };
}

// 3. Where specs come from: `omega init` scaffolds a whole project. Its spec names tools and skills,
//    omega.capabilities.json declares them (the tools as stubs), so it validates, runs and passes its
//    own suite on echo. The release policy still blocks it: its tools are stubs, and its handoff to
//    "human-reviewer" has no agent behind it.
export const SCAFFOLD_STEPS = [
  { step: "validate", args: ["validate", "--spec", "omega.agent.json"], expect: 0 },
  { step: "run", args: ["run", "--spec", "omega.agent.json", "--input", "Where is my order?"], expect: 0 },
  { step: "eval", args: ["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json"], expect: 0 },
  { step: "contract", args: ["contract", "--spec", "omega.agent.json", "--policy", "release"], expect: 1 }
];

export function scaffoldProject({ name = "support-desk" } = {}) {
  const parent = tempDir("omega-cookbook-03-init-");
  const init = omega(["init", name, "--name", "Support Desk", "--model", "echo"], { cwd: parent });
  const dir = join(parent, name);
  return { init, dir, files: init.exit === 0 ? listFiles(dir) : [] };
}

// 4. Live: when OMEGA_LIVE_MODEL names a model (`openai:gpt-4o-mini`), `omega run --backend openai
//    --model openai/gpt-4o-mini` runs on it with the vendor's own key variable. Otherwise the step runs on
//    Vertex AI: `--backend vertex` reads the key from GOOGLE_APPLICATION_CREDENTIALS and the project from
//    GOOGLE_CLOUD_PROJECT (else the key's project_id), so the OMEGA_VERTEX_* settings are mapped onto those.
//    The spec has no tools and no memory: one model call.
export function liveVendorModel(spec = process.env.OMEGA_LIVE_MODEL) {
  const named = spec?.trim();
  const colon = named ? named.indexOf(":") : -1;
  if (!named || colon < 1 || named.startsWith("vertex:")) return undefined;
  return { vendor: named.slice(0, colon), model: named.slice(colon + 1) };
}

function liveRunArgs() {
  const named = liveVendorModel();
  if (named) {
    // OpenRouter ids are already vendor/model; every other vendor takes the canonical vendor/model form.
    return ["--backend", named.vendor, "--model", named.vendor === "openrouter" ? named.model : `${named.vendor}/${named.model}`];
  }
  return ["--backend", "vertex", ...(process.env.OMEGA_VERTEX_MODEL ? ["--model", process.env.OMEGA_VERTEX_MODEL] : [])];
}

function liveRunEnv() {
  if (liveVendorModel()) return {};
  const creds = process.env.OMEGA_VERTEX_CREDS;
  if (!creds) {
    throw new Error("Recipe 03's live step runs on Vertex AI unless OMEGA_LIVE_MODEL names a model: set OMEGA_VERTEX_CREDS to a Vertex AI service-account key file.");
  }
  return {
    GOOGLE_APPLICATION_CREDENTIALS: creds,
    GOOGLE_CLOUD_LOCATION: process.env.OMEGA_VERTEX_LOCATION || "global",
    ...(process.env.OMEGA_VERTEX_PROJECT ? { GOOGLE_CLOUD_PROJECT: process.env.OMEGA_VERTEX_PROJECT } : {})
  };
}

/** The line of a step's output worth printing in a CI log. */
export function headline(result) {
  const lines = `${result.stdout}\n${result.stderr}`.split("\n").map((line) => line.trim()).filter(Boolean);
  const pick = (pattern) => lines.find((line) => pattern.test(line));
  if (result.step === "eval") return pick(/^Result: /) ?? lines[0] ?? "";
  if (result.step === "contract") return pick(/^- ERROR policy\./) ?? pick(/^Omega contract policy: /) ?? lines[0] ?? "";
  return lines[0] ?? "";
}

function listFiles(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath ?? entry.path, entry.name)))
    .sort();
}

function quote(arg) {
  return /^[\w./:=@-]+$/.test(arg) ? arg : `"${arg.replace(/(["\\$`])/g, "\\$1")}"`;
}

function printGate(title, gate) {
  console.log(title);
  for (const result of gate.results) {
    console.log(`  ${result.ok ? "PASS" : "FAIL"}  ${result.step.padEnd(8)}  exit ${result.exit} (want ${result.expect})  ${headline(result)}`);
  }
}

if (isMain(import.meta.url)) {
  const live = isLive();
  const gate = runGate({ dir: copyAgent(), steps: gateSteps({ live }) });
  const liveLabel = liveVendorModel() ? `${process.env.OMEGA_LIVE_MODEL} (run step only)` : "Vertex AI (run step only)";
  printGate(`gate: agent/omega.agent.json on ${live ? liveLabel : "echo"}`, gate);
  if (live && process.env.OMEGA_LIVE_SPEND_LOG) {
    // A CLI child process reports no token usage back to this script, so the line records the call only.
    appendJsonLine(process.env.OMEGA_LIVE_SPEND_LOG, {
      at: new Date().toISOString(),
      label: "03-cli-spec-agent",
      model: liveVendorModel() ? process.env.OMEGA_LIVE_MODEL.trim() : `vertex:${process.env.OMEGA_VERTEX_MODEL || "gemini-3.5-flash"}`,
      calls: 1,
      usage: null
    });
  }

  const scaffold = scaffoldProject();
  console.log(`\nomega init support-desk: exit ${scaffold.init.exit}, ${scaffold.files.length} files`);
  const scaffoldGate = scaffold.init.exit === 0 ? runGate({ dir: scaffold.dir, steps: SCAFFOLD_STEPS }) : { ok: false, results: [] };
  printGate("gate: the scaffold's own spec and suite on echo", scaffoldGate);

  const ok = gate.ok && scaffoldGate.ok;
  console.log(`\n${ok ? "gate passed" : "gate FAILED"}: every command exited with ${ok ? "the expected code" : "an unexpected code"}`);
  process.exitCode = ok ? 0 : 1;
}
