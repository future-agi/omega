// The evaluate-from-code page runs the checkout's real SDKs: local examples need no server; the dataset and experiment
// steps read a loopback stand-in for the server's dataset and experiment routes with a token made for this test.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { scoreADataset, scoreLocalExamples, startAndWait } from "./evaluate-from-code.ts";

const DRIVER = fileURLToPath(new URL("./drive.py", import.meta.url));
const TS_DRIVER = "examples/docs/how-to/production/evaluate-from-code/drive.ts";
const ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const EXAMPLE = fileURLToPath(new URL("./evaluate_from_code.py", import.meta.url));
const TOKEN = randomBytes(24).toString("base64url");
const ROWS = [{ id: "r1", input: "2+2", output: "4", source: null, createdAt: null }, { id: "r2", input: "3+3", output: "6", source: null, createdAt: null }];
const LOCAL = "arithmetic: 2 examples, 0 failed, 0 evaluators failed, exact_match mean 0.5";
const DATASET = "2 rows: r1=4 r2=7";
const WAITED = "exp-1 completed (3 of 3 rows)";
const ROW_LINES = ["row 0: scored, output 4, score 1", "row 1: scored, output 7, score 0", "row 2: failed, output none, score none"];
const PY_ROW_LINES = ["row 0: scored, output 4, score 1", "row 1: scored, output 7, score 0", "row 2: failed, output none, score none"];
const RESULTS = [
  { index: 0, rowId: "r1", status: "scored", runId: "run_1", runStatus: "succeeded", score: 1, passed: true, judges: [], error: null, reference: "4", output: "4" },
  { index: 1, rowId: "r2", status: "scored", runId: "run_2", runStatus: "succeeded", score: 0, passed: false, judges: [], error: null, reference: "6", output: "7" },
  { index: 2, rowId: "r3", status: "failed", runId: "run_3", runStatus: "failed", score: null, passed: null, judges: [], error: "The run failed." }
];

let server: Server;
let url = "";
let reads = 0;
let stored: typeof ROWS | null = ROWS;
const posted: string[] = [];
const seen: string[] = [];

before(async () => {
  server = createServer((request, response) => {
    seen.push(`${request.method} ${request.url} ${request.headers.authorization === `Bearer ${TOKEN}`}`);
    response.setHeader("content-type", "application/json");
    if (request.method === "POST" && request.url === "/studio/v1/datasets/arithmetic/rows") {
      let body = "";
      request.setEncoding("utf8").on("data", (chunk: string) => { body += chunk; }).on("end", () => {
        posted.push(body);
        const { input, output } = JSON.parse(body) as { input: string; output: string };
        const row = { id: `r${posted.length}`, input, output, source: null, createdAt: null };
        stored = [...(stored ?? []), row];
        response.statusCode = 201;
        response.end(JSON.stringify({ protocol: "studio-datasets/1", dataset: "arithmetic", row, rows: stored.length }));
      });
    } else if (request.url === "/studio/v1/datasets/arithmetic" && stored === null) {
      response.statusCode = 404;
      response.end(JSON.stringify({ error: { code: "dataset_not_found", message: "no dataset arithmetic" } }));
    } else if (request.url === "/studio/v1/datasets/arithmetic") response.end(JSON.stringify({ protocol: "studio-datasets/1", name: "arithmetic", location: null, rows: stored }));
    else if (request.method === "POST" && request.url === "/studio/v1/experiments") {
      let body = "";
      request.setEncoding("utf8").on("data", (chunk: string) => { body += chunk; }).on("end", () => {
        seen.push(`body ${body}`);
        response.statusCode = 202;
        response.end(JSON.stringify({ protocol: "studio-experiments/1", id: "exp-1", status: "running", total: 3, done: 0, results: [] }));
      });
    } else if (request.url === "/studio/v1/experiments/exp-1") { reads += 1; response.end(JSON.stringify({ protocol: "studio-experiments/1", id: "exp-1", status: reads % 2 === 1 ? "running" : "completed", total: 3, done: reads % 2 === 1 ? 1 : 3, results: reads % 2 === 1 ? [] : RESULTS })); }
    else { response.statusCode = 404; response.end(JSON.stringify({ error: { code: "not_found", message: "no route" } })); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); });
afterEach(() => { stored = ROWS; });

// Children get PATH and the network settings only: no token or key from this process's environment reaches them.
const CHILD_ENV = Object.fromEntries(["PATH", "NODE_OPTIONS", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]])));
function run(command: string, args: readonly string[], cwd?: string, env: NodeJS.ProcessEnv = CHILD_ENV): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, cwd, timeout: 60_000 });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => { resolve({ code, stdout, stderr }); });
  });
}
const SERVED = () => ({ ...CHILD_ENV, OMEGA_URL: url, OMEGA_TOKEN: TOKEN });
const python = (args: readonly string[], env: NodeJS.ProcessEnv = CHILD_ENV) => run("python3", ["-I", DRIVER, ...args], undefined, env);

test("the TypeScript example scores local examples with no server", async () => {
  assert.equal(await scoreLocalExamples(), LOCAL);
});

test("the TypeScript example reads a dataset by name, starts an experiment and waits for it, sending the token", async () => {
  seen.length = 0; reads = 0;
  assert.equal(await scoreADataset(url, TOKEN), DATASET);
  assert.equal(await startAndWait(url, TOKEN, "support"), [WAITED, ...ROW_LINES].join("\n"));
  assert.deepEqual(seen, ["GET /studio/v1/datasets/arithmetic true", "POST /studio/v1/experiments true", 'body {"dataset":"arithmetic","entry":"support"}',
    "GET /studio/v1/experiments/exp-1 true", "GET /studio/v1/experiments/exp-1 true"]);
});

test("the page's TypeScript command prints the same lines", async () => {
  reads = 0;
  const local = await run(process.execPath, ["--import", "tsx", "--import", "./examples/docs/_shared/preload.ts", TS_DRIVER], ROOT);
  assert.equal(local.code, 0, local.stderr);
  assert.equal(local.stdout.trim(), LOCAL);
  const served = await run(process.execPath, ["--import", "tsx", "--import", "./examples/docs/_shared/preload.ts", TS_DRIVER, "support"], ROOT, SERVED());
  assert.equal(served.code, 0, served.stderr);
  assert.deepEqual(served.stdout.trim().split("\n"), [LOCAL, DATASET, WAITED, ...ROW_LINES]);
});

test("on a fresh serve the TypeScript command adds the two rows, then prints the same lines", async () => {
  reads = 0; stored = null; posted.length = 0;
  const served = await run(process.execPath, ["--import", "tsx", "--import", "./examples/docs/_shared/preload.ts", TS_DRIVER, "support"], ROOT, SERVED());
  assert.equal(served.code, 0, served.stderr);
  assert.deepEqual(posted, ['{"input":"2+2","output":"4"}', '{"input":"3+3","output":"6"}']);
  assert.deepEqual(served.stdout.trim().split("\n"), [LOCAL, "2 rows: r1=4 r2=7", WAITED, ...ROW_LINES]);
});

test("on a fresh serve the Python command adds the two rows, then prints the same lines", async () => {
  reads = 0; stored = null; posted.length = 0;
  const served = await python(["support"], SERVED());
  assert.equal(served.code, 0, served.stderr);
  assert.deepEqual(posted.map((body) => JSON.parse(body)), [{ input: "2+2", output: "4" }, { input: "3+3", output: "6" }]);
  assert.deepEqual(served.stdout.trim().split("\n"), [LOCAL, "2 rows: r1=4 r2=7", WAITED, ...PY_ROW_LINES]);
});

test("the Python example prints the same lines", async () => {
  reads = 0;
  const local = await python([]);
  assert.equal(local.code, 0, local.stderr);
  assert.equal(local.stdout.trim(), LOCAL);
  const served = await python(["support"], SERVED());
  assert.equal(served.code, 0, served.stderr);
  assert.deepEqual(served.stdout.trim().split("\n"), [LOCAL, DATASET, WAITED, ...PY_ROW_LINES]);
});

test("shown Python lines stay within 110 characters", () => {
  for (const line of readFileSync(EXAMPLE, "utf8").split("\n")) assert.ok(line.length <= 110, line);
});
