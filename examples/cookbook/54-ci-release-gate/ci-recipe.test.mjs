// The GitHub Actions job in eval-gate.yml: its eval step, run as the job runs it, on a copy of agent/. It
// checks the step's exit code (0, 1, and 3 after its one re-run) and reads the JUnit report back. Every
// command is the built CLI; the failing model is a stand-in on 127.0.0.1. index.test.mjs imports this file,
// so the cookbook runner runs it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "../_shared/fixtures.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const OMEGA_BIN = join(HERE, "../../../packages/cli/dist/index.js");
const WORKFLOW = readFileSync(join(HERE, "eval-gate.yml"), "utf8");

/** The `run: |` block of the step named `name`, without its YAML indentation. */
export function stepScript(workflow, name) {
  const lines = workflow.split("\n");
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  assert.ok(start >= 0, `no step named ${name}`);
  const run = lines.findIndex((line, index) => index > start && line.trim() === "run: |");
  assert.ok(run > start, `step ${name} has no run block`);
  const indent = lines[run + 1].length - lines[run + 1].trimStart().length;
  const body = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() !== "" && line.length - line.trimStart().length < indent) break;
    body.push(line.slice(indent));
  }
  return `${body.join("\n").trimEnd()}\n`;
}

const STEP = stepScript(WORKFLOW, "Run the eval suite as a gate");

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
const decode = (text) => text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (_, name) =>
  name.startsWith("#x") ? String.fromCodePoint(parseInt(name.slice(2), 16))
    : name.startsWith("#") ? String.fromCodePoint(Number(name.slice(1))) : ENTITIES[name]);
const attribute = (tag, name) => {
  const match = new RegExp(`\\s${name}="([^"]*)"`, "u").exec(tag);
  return match ? decode(match[1]) : undefined;
};

/** The report's suite totals and its test cases, each with its failure or error element. */
export function readJunit(xml) {
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<testsuites /u);
  const suite = /<testsuite [^>]*>/u.exec(xml)[0];
  const cases = [...xml.matchAll(/<testcase [^>]*?(?:\/>|>([\s\S]*?)<\/testcase>)/gu)].map(([whole, inner = ""]) => {
    const issue = /<(failure|error|skipped) [^>]*\/>/u.exec(inner);
    return {
      name: attribute(whole.slice(0, whole.indexOf(">") + 1), "name"),
      outcome: issue ? issue[1] : "passed",
      type: issue ? attribute(issue[0], "type") : undefined,
      message: issue ? attribute(issue[0], "message") : undefined
    };
  });
  const total = (name) => Number(attribute(suite, name));
  return { name: attribute(suite, "name"), tests: total("tests"), failures: total("failures"), errors: total("errors"), cases };
}

/** Runs the eval step in a copy of agent/, with `omega` on PATH as the job's build step puts it there. */
async function runStep({ suite, extraArgs = "" } = {}) {
  const dir = tempDir("omega-cookbook-54-ci-");
  const bin = tempDir("omega-cookbook-54-ci-bin-");
  const home = tempDir("omega-cookbook-54-ci-home-");
  cpSync(join(HERE, "agent"), dir, { recursive: true });
  if (suite) cpSync(join(dir, suite), join(dir, "omega.eval.json"));
  writeFileSync(join(bin, "omega"), `#!/bin/sh\nexec "${process.execPath}" "${OMEGA_BIN}" "$@"${extraArgs}\n`);
  chmodSync(join(bin, "omega"), 0o755);
  mkdirSync(join(dir, ".omega"), { recursive: true });
  writeFileSync(join(dir, "step.sh"), STEP);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, OMEGA_NO_UPDATE_CHECK: "1", OMEGA_MODEL_API_KEY: "" };
  for (const name of ["GOOGLE_APPLICATION_CREDENTIALS", "OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS", "OMEGA_MODEL_BASE_URL", "OMEGA_MODEL"]) delete env[name];
  const child = spawn("bash", ["step.sh"], { cwd: dir, env, timeout: 120_000 });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const exit = await new Promise((resolve) => child.on("close", resolve));
  return { exit, stdout, stderr, report: () => readJunit(readFileSync(join(dir, ".omega/gate/eval-junit.xml"), "utf8")) };
}

test("CI recipe: the eval step passes agent/ with exit 0 and a JUnit report of its two cases", async () => {
  const run = await runStep();
  assert.equal(run.exit, 0, run.stderr);
  const report = run.report();
  assert.deepEqual([report.name, report.tests, report.failures, report.errors], ["ticket-summarizer-gate", 2, 0, 0]);
  assert.deepEqual(report.cases.map((entry) => [entry.name, entry.outcome]), [["keeps-the-error", "passed"], ["keeps-the-product-area", "passed"]]);
});

test("CI recipe: with stricter.eval.json the step exits 1 with no re-run, and the failure carries the judge reason", async () => {
  const run = await runStep({ suite: "stricter.eval.json" });
  assert.equal(run.exit, 1, run.stderr);
  assert.doesNotMatch(run.stdout, /::warning::/u);
  const report = run.report();
  assert.equal(report.failures, 1);
  const failed = report.cases.find((entry) => entry.outcome === "failure");
  assert.equal(failed.type, "failed");
  assert.match(failed.message, /^output\.(contains|exact|regex): /u);
});

test("CI recipe: a model endpoint that answers 500 exits 3, the step re-runs once, and each case is a JUnit error", async () => {
  let requests = 0;
  const server = createServer((request, response) => {
    requests += 1;
    request.resume();
    request.on("end", () => {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "upstream unavailable" } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const model = JSON.parse(readFileSync(join(HERE, "agent", "omega.agent.json"), "utf8")).model;
    const url = `http://127.0.0.1:${server.address().port}/v1`;
    const run = await runStep({ extraArgs: ` --provider chat-completions --provider-id "${model}" --base-url "${url}" --model stand-in` });
    assert.equal(run.exit, 3, run.stderr);
    assert.equal(run.stdout.split("\n").filter((line) => line.startsWith("::warning::")).length, 1);
    assert.ok(requests >= 4, `both runs sent each case to the model (${requests} requests)`);
    const report = run.report();
    assert.deepEqual([report.tests, report.failures, report.errors], [2, 0, 2]);
    assert.ok(report.cases.every((entry) => entry.outcome === "error" && entry.type === "errored" && entry.message.includes("500")));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
