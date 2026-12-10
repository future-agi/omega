// Both SDKs read the same trace from a real, keyless support-bot server, behind a token file the server creates.
// Runtime files and the copied project live in an ignored .omega directory, removed afterward.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect, RemoteAgentError } from "@omega/sdk";
import { OMEGA_CLI, PROJECT } from "../../../deploy/omega-deploy/session.ts";
import { main } from "./read-a-trace.ts";

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const PYTHON = fileURLToPath(new URL("./read_a_trace.py", import.meta.url));
type Result = Awaited<ReturnType<typeof main>>;

// The server creates the token file itself (--create-token-file), as the page tells a reader to; the test reads it back.
let TOKEN = "";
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
  root = realpathSync(mkdtempSync(join(scratch, "read-a-trace-")));
  const project = join(root, "support-bot");
  cpSync(PROJECT, project, { recursive: true });
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: root,
    TMPDIR: root,
    OMEGA_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1",
    NODE_NO_WARNINGS: "1",
    ...(process.env.NODE_OPTIONS === undefined ? {} : { NODE_OPTIONS: process.env.NODE_OPTIONS })
  };
  serve = spawn(process.execPath, [
    OMEGA_CLI, "serve", "--project", project, "--host", "127.0.0.1", "--port", String(port),
    "--token-file", join(root, "token"), "--create-token-file", "--store", join(root, "runs.sqlite")
  ], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
  serve.stdout?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
  serve.stderr?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
  serve.on("error", (error) => { serveLog += error.message; });
  url = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 300 && serve.exitCode === null; attempt += 1) {
    const health = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) })
      .catch(() => undefined);
    if (health?.status === 200) { TOKEN = readFileSync(join(root, "token"), "utf8").trim(); return; }
    await sleep(100);
  }
  throw new Error(`omega serve did not answer /health: ${(TOKEN === "" ? serveLog : serveLog.replaceAll(TOKEN, "[token]"))}`);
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
  const child = spawn("python3", ["-I", "-B", PYTHON, "--json"], {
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


// The first run and its repeat are one branch; the second run is a root of its own. Ids are the server's.
function assertTrace(result: Result) {
  assert.match(result.traceId, /^[0-9a-f]{32}$/);
  const { first, again, second } = result.started;
  for (const run of [first, again, second]) {
    assert.equal(run.traceId, result.traceId);
    assert.equal(run.status, "succeeded");
  }
  assert.equal(result.runs, 3);
  assert.equal(result.roots, 2);
  assert.deepEqual(result.outline, [`${first.id} succeeded`, `  ${again.id} succeeded`, `${second.id} succeeded`]);
}

test("TypeScript reads the trace as a tree", async () => {
  assertTrace(await main(url, TOKEN));
});

test("Python reads the trace as a tree", async () => {
  assertTrace(await pythonResult());
});

test("a trace id no run carries answers a typed 404 with a next step, and a wrong token a typed 401 without the token", async () => {
  const missing = await connect(url, { token: TOKEN }).traces.get("0".repeat(32)).then(() => undefined, (error: unknown) => error);
  assert.ok(missing instanceof RemoteAgentError);
  assert.deepEqual([missing.status, missing.code], [404, "trace_not_found"]);
  assert.match(missing.message, /runs\.list/);
  const wrong = "not-the-token-" + randomBytes(8).toString("hex");
  const refused = await connect(url, { token: wrong }).traces.get("0".repeat(32)).then(() => undefined, (error: unknown) => error);
  assert.ok(refused instanceof RemoteAgentError);
  assert.equal(refused.status, 401);
  assert.equal(refused.message.includes(wrong), false);
});
