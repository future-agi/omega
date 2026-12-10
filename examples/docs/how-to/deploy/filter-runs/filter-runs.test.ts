// Both SDKs use the same real, keyless support-bot server, behind a token digest.
// Runtime files and the copied project live in an ignored .omega directory, removed afterward.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect, RemoteAgentError } from "@omega/sdk";
import { OMEGA_CLI, PROJECT } from "../../../deploy/omega-deploy/session.ts";
import { main } from "./filter-runs.ts";

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const PYTHON = fileURLToPath(new URL("./filter_runs.py", import.meta.url));
// The token and its digest come from `omega serve token`, as the page's "Before you start" makes them.
let TOKEN = "";
let DIGEST = "";
type Result = Awaited<ReturnType<typeof main>>;

let root = "";
let url = "";
let serve: ChildProcess | undefined;
let serveLog = "";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

before(async () => {
  const scratch = join(REPO, ".omega", "docs-tests");
  mkdirSync(scratch, { recursive: true });
  root = realpathSync(mkdtempSync(join(scratch, "filter-runs-")));
  const project = join(root, "support-bot");
  cpSync(PROJECT, project, { recursive: true });
  const port = await freePort();
  const tokenFile = join(root, ".omega", "serve", "token");
  const made = spawnSync(process.execPath, [OMEGA_CLI, "serve", "token", "--file", tokenFile], {
    cwd: root, encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1" }
  });
  assert.equal(made.status, 0, made.stderr);
  TOKEN = readFileSync(tokenFile, "utf8").trim();
  DIGEST = made.stdout.trim();
  assert.equal(DIGEST, `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`);
  assert.equal(made.stdout.includes(TOKEN), false);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: root,
    TMPDIR: root,
    OMEGA_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1",
    NODE_NO_WARNINGS: "1",
    OMEGA_SERVE_TOKEN: DIGEST,
    ...(process.env.NODE_OPTIONS === undefined ? {} : { NODE_OPTIONS: process.env.NODE_OPTIONS })
  };
  serve = spawn(process.execPath, [
    OMEGA_CLI, "serve", "--project", project, "--host", "127.0.0.1", "--port", String(port),
    "--store", join(root, "runs.sqlite")
  ], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
  serve.stdout?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
  serve.stderr?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
  serve.on("error", (error) => { serveLog += error.message; });
  url = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 300 && serve.exitCode === null; attempt += 1) {
    const health = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) })
      .catch(() => undefined);
    if (health?.status === 200) return;
    await sleep(100);
  }
  throw new Error(`omega serve did not answer /health: ${serveLog.replaceAll(TOKEN, "[token]")}`);
});

after(async () => {
  if (serve !== undefined && serve.exitCode === null && serve.signalCode === null) {
    const exited = once(serve, "exit");
    serve.kill("SIGTERM");
    const kill = setTimeout(() => { serve?.kill("SIGKILL"); }, 10_000);
    try { await exited; } finally { clearTimeout(kill); }
  }
  if (root !== "") rmSync(root, { recursive: true, force: true });
});

async function pythonResult(): Promise<Result> {
  const child = spawn("python3", ["-I", "-B", PYTHON], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: root,
      TMPDIR: root,
      OMEGA_URL: url,
      OMEGA_TOKEN: TOKEN,
      OMEGA_PY_CLIENT: join(REPO, "sdks/python/omega_client/src")
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const kill = setTimeout(() => { child.kill("SIGKILL"); }, 60_000);
  try {
    const [code] = await once(child, "close");
    assert.equal(code, 0, stderr.replaceAll(TOKEN, "[token]"));
    assert.equal(stdout.includes(TOKEN), false);
    assert.equal(stderr.includes(TOKEN), false);
    const lines = stdout.trim().split("\n");
    assert.equal(lines.length, 1, "Python prints one JSON line");
    return JSON.parse(lines[0]!) as Result;
  } finally {
    clearTimeout(kill);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

function assertSteps(result: Result, earlierRated: readonly string[] = []) {
  const [first, second] = result.runIds;
  assert.equal(result.runIds.length, 2);
  assert.deepEqual(result.failed, { total: 0, ids: [] }); // support-bot answers every question.
  assert.deepEqual(result.rated, { total: 1 + earlierRated.length, ids: [second, ...earlierRated] });
  // Newest first; every page of one run is read, and only this example's runs are newer than its start.
  assert.ok(result.recent.length >= 2);
  assert.deepEqual(result.recent.slice(0, 2), [second, first]);
  assert.equal(result.older.includes(first!), false);
  assert.equal(result.older.includes(second!), false);
  assert.match(result.refusal, /entryId|entry_id/);
  assert.match(result.refusal, /runs\.iterate/);
}

test("filter runs from both SDKs on one real local server", { timeout: 120_000 }, async (t) => {
  let js!: Result;
  await t.test("TypeScript: errorOnly, feedback, iterate and a refused filter", async () => {
    js = await main(url, TOKEN);
    assertSteps(js);
    assert.equal(JSON.stringify(js).includes(TOKEN), false);
  });
  await t.test("Python: the same calls on the same server", async () => {
    const py = await pythonResult();
    // The server holds both examples' runs: newest first, Python's rated run comes before the TypeScript one.
    assertSteps(py, js.rated.ids);
    // Python's runs started after the TypeScript ones: the TypeScript runs read as older than its start.
    assert.ok(js.runIds.every((id) => py.older.includes(id)));
    assert.deepEqual(py.recent, [py.runIds[1], py.runIds[0]]);
  });
});

// The page's "If something goes wrong" says what a wrong token and a digest in place of the token look like.
test("a wrong token and a digest are refused with the sentences the page quotes", { timeout: 60_000 }, async (t) => {
  const wrong = `wrong-${randomBytes(12).toString("hex")}`;
  const next = "Pass the bearer token this server was started with: connect(url, ";
  await t.test("TypeScript", async () => {
    const error = await connect(url, { token: wrong }).runs.list({ errorOnly: true, limit: 20 }).catch((caught: unknown) => caught);
    assert.ok(error instanceof RemoteAgentError);
    assert.equal(error.status, 401);
    assert.equal(error.message,
      `The agent server refused the token for GET /studio/v1/runs?status=failed&limit=20&offset=0 (401 ${error.code}). ${next}{ token }).`);
    assert.equal(error.message.includes(wrong), false);
    assert.throws(() => connect(url, { token: DIGEST }), (caught: unknown) =>
      caught instanceof RemoteAgentError && caught.code === "invalid_token" && caught.message.includes("omega serve token") && !caught.message.includes(DIGEST));
  });
  await t.test("Python", () => {
    const script = [
      "import os, sys",
      "sys.path.insert(0, os.environ['OMEGA_PY_CLIENT'])",
      "from omega_client import connect, RemoteAgentError",
      "url = os.environ['OMEGA_URL']",
      "try:",
      "    connect(url, token=os.environ['WRONG']).runs.list(error_only=True, limit=20)",
      "except RemoteAgentError as error:",
      "    print(error.status, error.code, error)",
      "try:",
      "    connect(url, token=os.environ['DIGEST'])",
      "except RemoteAgentError as error:",
      "    print(error.code, 'omega serve token' in str(error))"
    ].join("\n");
    const ran = spawnSync("python3", ["-I", "-B", "-c", script], {
      cwd: root, encoding: "utf8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, OMEGA_URL: url, WRONG: wrong, DIGEST,
        OMEGA_PY_CLIENT: join(REPO, "sdks/python/omega_client/src") }
    });
    assert.equal(ran.status, 0, ran.stderr);
    const [refused, digest] = ran.stdout.trim().split("\n");
    assert.match(refused!, /^401 invalid_token The agent server refused the token for GET \/studio\/v1\/runs\?\S+ \(401 invalid_token\)\. /);
    assert.ok(refused!.endsWith(`${next}token=...).`));
    assert.equal(digest, "invalid_token True");
    assert.equal(ran.stdout.includes(wrong), false);
  });
});
