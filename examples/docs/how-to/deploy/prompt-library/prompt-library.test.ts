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
import { main } from "./prompt-library.ts";

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const TYPESCRIPT = fileURLToPath(new URL("./prompt-library.ts", import.meta.url));
const PYTHON = fileURLToPath(new URL("./prompt_library.py", import.meta.url));
const PY_CLIENT = join(REPO, "sdks/python/omega_client/src");
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
const ID = "docs-greeting";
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
  root = realpathSync(mkdtempSync(join(scratch, "prompt-library-")));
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
  const { first, repeated, second } = ran.pushed;
  assert.deepEqual([first.version, second.version], [1, 2]);
  assert.equal(first.created, true);
  assert.equal(repeated.created, false, "an unchanged push writes no version");
  assert.equal(repeated.id, first.id);
  assert.equal(second.created, true);
  assert.deepEqual(first.variables, [
    { name: "name", type: "string", required: true },
    { name: "place", type: "string", required: true }
  ]);
  assert.deepEqual(ran.read.tagged, { protocol: "studio-prompt/1", promptId: ID, tag: "prod", versionId: first.id });
  assert.deepEqual(ran.read.untagged, { protocol: "studio-prompt/1", promptId: ID, tags: [] });
  assert.equal(ran.read.pointers.promptId, ID);
  assert.equal(ran.read.pointers.protocol, "studio-prompt/1");
  assert.deepEqual(ran.read.pointers.tags.map(({ tag, versionId }) => [tag, versionId]), [
    ["beta", second.id], ["prod", first.id]
  ]);
  for (const { updatedAt } of ran.read.pointers.tags) assert.ok(Number.isFinite(Date.parse(updatedAt)));
  assert.equal(ran.read.prod.id, first.id);
  assert.equal(ran.read.one.id, first.id);
  assert.equal(ran.read.latest.id, second.id);
  assert.deepEqual(ran.filled, {
    prod: "Hello Ada, welcome to the lab.",
    latest: "Hi Ada! Welcome to Omega."
  });
  assert.deepEqual(ran.missing.missing, ["place"]);
  assert.match(ran.missing.message, /place/);
  const listed = ran.library.prompts.items.map((item) => [item.promptId, item.latestVersion]);
  assert.deepEqual(listed, [[ID, 2]]);
  assert.deepEqual(ran.library.prompts.items[0]?.tags, { beta: second.id, prod: first.id });
  assert.deepEqual(ran.library.versions.items.map((item) => item.version), [2, 1]);
  assert.ok(!JSON.stringify(ran).includes(TOKEN));
}

test("examples keep every line at 100 characters or fewer", () => {
  for (const path of [TYPESCRIPT, PYTHON]) {
    const tooLong = readFileSync(path, "utf8").split("\n")
      .flatMap((line, index) => line.length > 100 ? [index + 1] : []);
    assert.deepEqual(tooLong, [], path);
  }
});

test("the library requires the deployment bearer token", async () => {
  assert.equal((await fetch(`${url}/studio/v1/prompts`)).status, 401);
  const wrong = connect(url, { token: "not-the-deployment-token" });
  await assert.rejects(wrong.prompts.list(), { status: 401 });
  const client = connect(url, { token: TOKEN });
  assert.ok(!serveLog.includes(TOKEN));
  assert.deepEqual((await client.runs.list()).runs, [], "prompt calls start no model runs");
});

test("TypeScript pushes, tags, reads and fills a prompt", { timeout: 60_000 }, async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const ran = await main(url, TOKEN, ID);
  assertSteps(ran);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[JSON.stringify(ran)]]);
});

test("Python runs the same steps through the repository SDK in isolated mode", {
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
          OMEGA_TOKEN: TOKEN,
          OMEGA_PROMPT_ID: "docs-greeting-python"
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
  const ran = JSON.parse(lines[0] ?? "") as Awaited<ReturnType<typeof main>>;
  assert.equal(ran.read.tagged.promptId, "docs-greeting-python");
  // The TypeScript run's prompt is in the library too: check the Python run's own rows.
  const mine = ran.library.prompts.items.filter((item) => item.promptId === "docs-greeting-python");
  assert.equal(ran.library.prompts.items.length, 2, "the library holds both prompts");
  const withId = JSON.parse(JSON.stringify({ ...ran, library: { ...ran.library, prompts: { ...ran.library.prompts, items: mine } } })
    .replaceAll("docs-greeting-python", ID));
  assertSteps(withId);
});

test("a missing version number and a prompt with no versions are 404s", async () => {
  const client = connect(url, { token: TOKEN });
  await assert.rejects(client.prompts.get(ID, { version: 99 }), { status: 404, code: "version_not_found" });
  await assert.rejects(client.prompts.get("docs-no-such-prompt"), { status: 404 });
  await assert.rejects(client.prompts.tags("docs-no-such-prompt"), {
    status: 404,
    code: "prompt_not_found",
    message: "GET /studio/v1/prompts/docs-no-such-prompt/tags was refused with 404 prompt_not_found: No prompt has this id."
  });
});
