// The Python auth how-to: a real `omega serve` of the keyless support-bot project, protected by auth.py through
// `"auth": {"path": "./auth.py:auth"}`, answers each caller on 127.0.0.1 with the status the page promises.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../../../", import.meta.url));
const AUTH = fileURLToPath(new URL("./auth.py", import.meta.url));
const SUPPORT_BOT = path.join(root, "examples/docs/deploy/omega-deploy/support-bot");

let temp = "";
let url = "";
let logs = "";
let child: ChildProcess | undefined;
let exited: Promise<unknown> | undefined;

interface Answer { readonly status: number; readonly body: Record<string, unknown> }

async function call(method: string, pathname: string, key?: string, body?: unknown): Promise<Answer> {
  const headers: Record<string, string> = {};
  if (key !== undefined) headers["x-api-key"] = key;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${url}${pathname}`, {
    method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
  });
  const text = await response.text();
  let parsed: unknown = undefined;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  const record = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  return { status: response.status, body: record };
}

async function runPython(args: readonly string[], python = "python3"): Promise<string> {
  const proc = spawn(python, [...args], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  proc.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
  proc.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
  const [code] = await once(proc, "exit") as [number | null];
  assert.equal(code, 0, `${python} ${args.join(" ")} failed:\n${err}`);
  return out;
}

const errorOf = (answer: Answer) => answer.body.error as { code?: unknown; message?: unknown } | undefined;

before(async () => {
  temp = await realpath(await mkdtemp(path.join(tmpdir(), "docs-python-auth-")));
  const project = path.join(temp, "project");
  await mkdir(project);
  await copyFile(path.join(SUPPORT_BOT, "agent.ts"), path.join(project, "agent.ts"));
  const manifest = JSON.parse(await readFile(path.join(SUPPORT_BOT, "omega.studio.json"), "utf8")) as Record<string, unknown>;
  await writeFile(path.join(project, "omega.studio.json"), `${JSON.stringify({ ...manifest, auth: { path: "./auth.py:auth" } }, null, 2)}\n`);
  await copyFile(AUTH, path.join(project, "auth.py"));
  // The copy lives outside the repository. Studio admits @omega/core only from the project's own
  // node_modules, as one link from its slot to the package directory, the layout pnpm writes.
  await mkdir(path.join(project, "node_modules", "@omega"), { recursive: true });
  await symlink(await realpath(path.join(root, "packages/core")), path.join(project, "node_modules", "@omega", "core"), "dir");
  // The auth worker gets no PYTHONPATH from the server (every PYTHON* name is refused), so the project's own .venv
  // imports omega_client: a venv whose site-packages lists the source checkout, as an editable install of
  // sdks/python/omega_client does, built offline.
  await runPython(["-m", "venv", "--without-pip", path.join(project, ".venv")]);
  const site = (await runPython(["-c", "import sysconfig; print(sysconfig.get_path('purelib'))"], path.join(project, ".venv", "bin", "python"))).trim();
  await writeFile(path.join(site, "omega_client_source.pth"), `${path.join(root, "sdks/python/omega_client/src")}\n`);

  const reservation = createServer();
  await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
  const port = (reservation.address() as AddressInfo).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  url = `http://127.0.0.1:${port}`;

  // omega serve always needs a deployment token to start; with a project policy it admits no one by itself.
  const token = randomBytes(32).toString("base64url");
  const env = {
    PATH: process.env.PATH ?? "", HOME: temp, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_OPTIONS: process.env.NODE_OPTIONS ?? "",
    OMEGA_SERVE_TOKEN: `sha256:${createHash("sha256").update(token).digest("hex")}`
  };
  const server = spawn(process.execPath, [path.join(root, "packages/cli/dist/index.js"), "serve",
    "--project", project, "--host", "127.0.0.1", "--port", String(port), "--store", path.join(temp, "runs.sqlite")], {
    cwd: root, env, stdio: ["ignore", "pipe", "pipe"]
  });
  child = server;
  exited = once(server, "exit");
  server.stdout.on("data", (chunk: Buffer) => { logs += chunk.toString(); });
  server.stderr.on("data", (chunk: Buffer) => { logs += chunk.toString(); });
  let ready = false;
  for (let attempt = 0; attempt < 600 && server.exitCode === null; attempt++) {
    if ((await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) }).catch(() => undefined))?.status === 200) { ready = true; break; }
    await setTimeout(100);
  }
  assert.equal(ready, true, `omega serve did not become healthy:\n${logs}`);
});

after(async () => {
  if (child !== undefined && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    const kill = globalThis.setTimeout(() => child?.kill("SIGKILL"), 10_000);
    try { await exited; } finally { clearTimeout(kill); }
  }
  if (temp !== "") await rm(temp, { recursive: true, force: true });
});

test("the page shows auth.py whole, so every line stays at 100 characters or fewer", async () => {
  const lines = (await readFile(AUTH, "utf8")).split("\n");
  assert.deepEqual(lines.filter((line) => line.length > 100), []);
});

test("a caller with no key, or an unknown key, is refused with 401", async () => {
  for (const key of [undefined, "demo-key-mallory"]) {
    const answer = await call("GET", "/studio/v1/threads", key);
    assert.equal(answer.status, 401, logs);
    assert.equal(errorOf(answer)?.code, "unauthorized");
  }
});

test("a known caller lists threads", async () => {
  assert.equal((await call("GET", "/studio/v1/threads", "demo-key-bob")).status, 200, logs);
});

test("a reader may not create a thread, and the handler's reason reaches the caller", async () => {
  const answer = await call("POST", "/studio/v1/threads", "demo-key-bob", {});
  assert.equal(answer.status, 403, logs);
  assert.deepEqual(errorOf(answer), { code: "forbidden", message: "Only writers create threads." });
});

test("a writer creates a thread, and no one deletes it", async () => {
  const created = await call("POST", "/studio/v1/threads", "demo-key-alice", {});
  assert.equal(created.status, 201, logs);
  const id = created.body.id;
  assert.equal(typeof id, "string");
  const deleted = await call("DELETE", `/studio/v1/threads/${encodeURIComponent(String(id))}`, "demo-key-alice");
  assert.equal(deleted.status, 403, logs);
  assert.deepEqual(errorOf(deleted), { code: "forbidden", message: "Access denied" });
});

test("health stays public", async () => {
  assert.equal((await call("GET", "/health")).status, 200);
});
