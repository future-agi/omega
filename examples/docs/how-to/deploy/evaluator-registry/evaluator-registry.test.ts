// Real omega serve, not a mock: registry CRUD against the support-bot fixture, no runs or models.
// The server receives only a random token's digest. All scratch state stays under .omega/.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect } from "@omega/sdk";
import { OMEGA_CLI, PROJECT } from "../../../deploy/omega-deploy/session.ts";
import { main } from "./evaluator-registry.ts";

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const TYPESCRIPT = fileURLToPath(new URL("./evaluator-registry.ts", import.meta.url));
const PYTHON = fileURLToPath(new URL("./evaluator_registry.py", import.meta.url));
const PY_CLIENT = join(REPO, "sdks/python/omega_client/src");
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
const NAMES = ["docs-answer-check", "docs-z-summary"];
let root = "";
let url = "";
let serve: ChildProcess | undefined;
let serveLog = "";
let serveError: Error | undefined;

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
  root = realpathSync(mkdtempSync(join(scratch, "evaluator-registry-")));
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: root,
    TMPDIR: root,
    OMEGA_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1",
    NODE_NO_WARNINGS: "1",
    OMEGA_SERVE_TOKEN: `sha256:${DIGEST}`,
    ...(process.env.NODE_OPTIONS === undefined ? {} : { NODE_OPTIONS: process.env.NODE_OPTIONS })
  };
  serve = spawn(process.execPath, [
    OMEGA_CLI, "serve", "--project", PROJECT, "--host", "127.0.0.1", "--port", String(port),
    "--store", join(root, "runs.sqlite")
  ], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  serve.on("error", (error) => { serveError = error; });
  serve.stdout?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
  serve.stderr?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
  url = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 300 && serve.exitCode === null; attempt += 1) {
    if (serveError !== undefined) throw serveError;
    if ((await fetch(`${url}/health`).catch(() => undefined))?.status === 200) return;
    await sleep(100);
  }
  throw new Error(`omega serve did not answer /health: ${serveLog}`);
});

after(async () => {
  if (serve?.pid !== undefined && serve.exitCode === null && serve.signalCode === null) {
    const exited = once(serve, "exit");
    serve.kill("SIGTERM");
    const kill = setTimeout(() => { serve?.kill("SIGKILL"); }, 10_000);
    try { await exited; } finally { clearTimeout(kill); }
  }
  if (root !== "") rmSync(root, { recursive: true, force: true });
});

// Both languages return the same step report, so every API result is checked in both runs.
function assertSteps(ran: Awaited<ReturnType<typeof main>>) {
  const { first, second } = ran.created;
  assert.deepEqual([first.name, second.name], NAMES);
  assert.deepEqual([first.version, second.version], [1, 1]);
  assert.equal(first.description, "Checks the answer mentions the order.");
  assert.deepEqual(first.judge, { kind: "output.contains", params: { text: "order" } });
  assert.deepEqual(second.judge, { kind: "output.contains", params: { text: "summary" } });
  assert.equal(second.description, undefined);
  for (const row of [first, second, ran.revised.changed]) {
    assert.ok(Number.isFinite(Date.parse(row.createdAt)));
  }

  const { changed, unchanged, reordered } = ran.revised;
  assert.equal(changed.name, first.name);
  assert.equal(changed.version, 2);
  assert.equal(changed.description, first.description);
  assert.deepEqual(changed.judge, { kind: "output.contains", params: { text: "shipping" } });
  // Identical input and reordered JSON keys return the SAME version, including createdAt.
  assert.deepEqual(unchanged, changed);
  assert.deepEqual(reordered, changed);
  assert.deepEqual(ran.read.latest, changed);
  assert.deepEqual(ran.read.older, first);

  // Pages contain latest versions in name order, not a page per version.
  assert.deepEqual(ran.pages, [
    { evaluators: [changed], total: 2 },
    { evaluators: [second], total: 2 }
  ]);
  assert.deepEqual(ran.removed.deleted, [
    { protocol: 1, evaluator: first.name, versions: 2 },
    { protocol: 1, evaluator: second.name, versions: 1 }
  ]);
  const missing = { status: 404, code: "evaluator_not_found" };
  assert.deepEqual(ran.removed.missing, NAMES.map((name) => ({
    name, latest: missing, older: missing
  })));
  assert.deepEqual(ran.removed.remaining, { evaluators: [], total: 0 });
  assert.ok(!JSON.stringify(ran).includes(TOKEN));
}

async function assertEmpty() {
  const client = connect(url, { token: TOKEN });
  assert.deepEqual(await client.evaluators.list(), { evaluators: [], total: 0 });
  assert.deepEqual((await client.runs.list()).runs, [], "registry calls start no model runs");
  assert.ok(!serveLog.includes(TOKEN));
}

test("examples keep every line at 100 characters or fewer", () => {
  for (const path of [TYPESCRIPT, PYTHON]) {
    const tooLong = readFileSync(path, "utf8").split("\n")
      .flatMap((line, index) => line.length > 100 ? [index + 1] : []);
    assert.deepEqual(tooLong, [], path);
  }
});

test("registry requires the deployment bearer token", async () => {
  const path = `${url}/studio/v1/evaluators`;
  assert.equal((await fetch(path)).status, 401);
  const wrong = connect(url, { token: "not-the-deployment-token" });
  await assert.rejects(wrong.evaluators.list(), { status: 401 });
  await assertEmpty();
});

test("TypeScript creates, versions, pages, reads and deletes evaluators", {
  timeout: 60_000
}, async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const ran = await main(url, TOKEN);
  assertSteps(ran);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[JSON.stringify(ran)]]);
  await assertEmpty();
});

test("Python runs the same registry steps through the repository SDK in isolated mode", {
  timeout: 60_000
}, async () => {
  const result = await new Promise<{ code: number | null; out: string; err: string }>(
    (resolve, reject) => {
      const child = spawn("python3", ["-I", PYTHON], {
        cwd: root,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: root,
          TMPDIR: root,
          OMEGA_PY_CLIENT: PY_CLIENT,
          OMEGA_URL: url,
          OMEGA_TOKEN: TOKEN
        },
        timeout: 45_000
      });
      let out = "";
      let err = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { err += chunk; });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, out, err }));
    }
  );
  assert.equal(result.code, 0, result.err);
  assert.equal(result.err, "");
  assert.ok(!result.out.includes(TOKEN));
  const lines = result.out.trim().split("\n");
  assert.equal(lines.length, 1, "Python prints exactly one JSON line");
  assertSteps(JSON.parse(lines[0] ?? "") as Awaited<ReturnType<typeof main>>);
  await assertEmpty();
});

test("description changes version; missing versions differ from missing names", async () => {
  const client = connect(url, { token: TOKEN });
  const body = { name: "docs-description-check", judge: { kind: "output.contains", params: { text: "order" } } };
  try {
    const first = await client.evaluators.create(body);
    const second = await client.evaluators.create({ ...body, description: "" });
    assert.equal(first.version, 1);
    assert.equal(second.version, 2, "absent description and empty description are distinct");
    assert.deepEqual(await client.evaluators.getVersion(body.name, 1), first);
    await assert.rejects(client.evaluators.getVersion(body.name, 99), {
      status: 404, code: "version_not_found"
    });
    assert.deepEqual(await client.evaluators.list({ limit: 0 }), { evaluators: [], total: 1 });
    assert.deepEqual(await client.evaluators.list({ offset: 1 }), { evaluators: [], total: 1 });
    assert.deepEqual(await client.evaluators.delete(body.name), {
      protocol: 1, evaluator: body.name, versions: 2
    });
    await assert.rejects(client.evaluators.getVersion(body.name, 1), {
      status: 404, code: "evaluator_not_found"
    });
    await assert.rejects(client.evaluators.delete(body.name), {
      status: 404, code: "evaluator_not_found"
    });
  } finally {
    // Remove a partially created fixture if an earlier assertion failed.
    await client.evaluators.delete(body.name).catch((error: unknown) => {
      if (!(error instanceof Error && "status" in error && error.status === 404)) throw error;
    });
  }
  await assertEmpty();
});
