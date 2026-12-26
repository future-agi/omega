// Python project auth: real python3 child processes speaking the worker wire. The worker is a small fake
// `omega_client.auth_serve` written into each project root (python -m finds it there first), never the real one.
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioWorkerHost } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { authKeyValid } from "./python-auth.js";
import { startAgentServer, type AgentServerOptions } from "../agent-server.js";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { serveTokenDigest } from "../token.js";
import type { ServeAuthDecision, ServeAuthRequest, ServeUserPrincipal } from "./actions.js";

// Structural types and a computed import keep each test failing on its own before the module exists.
type Authenticate = (request: { readonly method: string; readonly pathname: string; readonly headers: Readonly<IncomingHttpHeaders> }) =>
  ServeUserPrincipal | null | undefined | Promise<ServeUserPrincipal | null | undefined>;
type Handler = (request: ServeAuthRequest) => ServeAuthDecision | Promise<ServeAuthDecision>;
interface PythonAuth {
  readonly authenticate: Authenticate;
  readonly auth: Readonly<Record<string, Handler>>;
  close(): Promise<void>;
}
interface PythonAuthModule {
  startPythonAuth(root: string, file: string, name: string, options?: { handshakeMs?: number; callMs?: number; closeMs?: number }): Promise<PythonAuth>;
  readonly PYTHON_AUTH_HANDSHAKE_MS: number;
  readonly PYTHON_AUTH_CALL_MS: number;
  readonly PYTHON_AUTH_CLOSE_MS: number;
  readonly PYTHON_AUTH_MAX_LINE: number;
  readonly PYTHON_AUTH_UNAVAILABLE: string;
}
const MODULE = "./python-auth.js";
const load = async (): Promise<PythonAuthModule> => await import(/* @vite-ignore */ MODULE) as PythonAuthModule;

const ERROR = "Invalid project auth configuration";
const SECRET = "synthetic-stderr-secret";
const FIXTURE = fileURLToPath(new URL("../../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../../.omega/", import.meta.url));
const TOKEN = "synthetic-python-auth-deployment-token-000000000";

const AUTH_SERVE = `import json, os, runpy, sys
root = os.getcwd()
def record(name, value):
    with open(os.path.join(root, name), "a") as log:
        log.write(json.dumps(value) + "\\n")
record("started.jsonl", {"argv": sys.argv[1:], "cwd": root, "pid": os.getpid()})
spec = runpy.run_path(sys.argv[1])[sys.argv[2]]
def send(value):
    sys.stdout.write(value if isinstance(value, str) else json.dumps(value))
    sys.stdout.write("\\n")
    sys.stdout.flush()
spec["start"](send)
while True:
    line = sys.stdin.readline()
    if not line:
        break
    message = json.loads(line)
    record("seen.jsonl", message)
    spec["reply"](message, send)
spec["after"]()
`;
// Defaults a test body overrides by assigning HANDLERS, HELLO or DECISIONS, or by defining start, reply or after again.
const PRELUDE = `import json, os, sys, time
HANDLERS = ["runs:create", "threads", "*"]
HELLO = None
DECISIONS = {}
def start(send):
    send(HELLO if HELLO is not None else {"protocol": "omega-auth/1", "ready": True, "handlers": HANDLERS})
def reply(message, send):
    sys.stderr.write("${SECRET}\\n")
    sys.stderr.flush()
    if message["op"] == "authenticate":
        user = message["request"]["headers"].get("x-user")
        if user == "boom":
            send({"id": message["id"], "error": True})
        else:
            send({"id": message["id"], "user": {"id": user, "attributes": {"team": "py"}} if user else None})
        return
    decision = DECISIONS.get(message["request"]["operationId"], {"allow": True})
    if decision == "error-allow":
        send({"id": message["id"], "error": True, "decision": {"allow": True}})
    else:
        send({"id": message["id"], "error": True} if decision == "error" else {"id": message["id"], "decision": decision})
def after():
    pass
`;
const SUFFIX = `auth = {"start": start, "reply": reply, "after": after}\n`;
/** A JSON value as a Python expression. */
const py = (value: unknown) => `json.loads(${JSON.stringify(JSON.stringify(value))})`;

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function project(body = "", base?: string): Promise<{ readonly dir: string; readonly file: string }> {
  const dir = base ?? await realpath(await mkdtemp(path.join(tmpdir(), "python-auth-")));
  if (base === undefined) cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, "omega_client"), { recursive: true });
  await writeFile(path.join(dir, "omega_client", "__init__.py"), "");
  await writeFile(path.join(dir, "omega_client", "auth_serve.py"), AUTH_SERVE);
  await writeFile(path.join(dir, "auth.py"), `${PRELUDE}\n${body}\n${SUFFIX}`);
  return { dir, file: path.join(dir, "auth.py") };
}
async function start(body = "", options: { handshakeMs?: number; callMs?: number; closeMs?: number } = {}) {
  const { startPythonAuth } = await load();
  const { dir, file } = await project(body);
  const worker = await startPythonAuth(dir, file, "auth", options);
  cleanups.push(() => worker.close());
  return { dir, file, worker };
}
async function lines(file: string): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(file, "utf8").catch(() => "");
  return text.split("\n").filter(line => line !== "").map(line => JSON.parse(line) as Record<string, unknown>);
}
const started = (dir: string) => lines(path.join(dir, "started.jsonl"));
const seen = (dir: string) => lines(path.join(dir, "seen.jsonl"));
async function gone(pid: number): Promise<boolean> {
  for (const deadline = Date.now() + 3_000; Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 25))) {
    try { process.kill(pid, 0); } catch { return true; }
  }
  return false;
}
const request = (operationId: string, extra: Partial<ServeAuthRequest> = {}): ServeAuthRequest => ({
  operationId, resource: "runs", action: "create", method: "POST", pathname: "/studio/v1/runs", principal: { kind: "user", id: "alice" }, ...extra
});
const headers = (extra: Record<string, string> = {}) => ({ method: "GET", pathname: "/studio/v1/runs", headers: { authorization: "Bearer synthetic", ...extra } });

describe("Python auth handler keys", () => {
  it("accepts projects:read, projects:write and projects:delete, the actions the project routes are decided under", () => {
    expect(authKeyValid("projects")).toBe(true);
    expect(authKeyValid("projects:read")).toBe(true);
    expect(authKeyValid("projects:write")).toBe(true);
    expect(authKeyValid("projects:delete")).toBe(true);
    expect(authKeyValid("annotationQueues:delete")).toBe(true);
  });
  it("keeps write to the resources that have write routes", () => {
    for (const key of ["runs:write", "threads:write", "crons:write", "*:write", "projects:write:extra", "projects:bogus"]) expect(authKeyValid(key), key).toBe(false);
    for (const key of ["*", "runs", "runs:create", "threads:create_run", "crons:delete"]) expect(authKeyValid(key), key).toBe(true);
  });
});

describe("Python auth worker", () => {
  it("pins the documented limits", async () => {
    const module = await load();
    expect([module.PYTHON_AUTH_HANDSHAKE_MS, module.PYTHON_AUTH_CALL_MS, module.PYTHON_AUTH_CLOSE_MS, module.PYTHON_AUTH_MAX_LINE])
      .toEqual([10_000, 5_000, 2_000, 1024 * 1024]);
    expect(module.PYTHON_AUTH_UNAVAILABLE).not.toContain(SECRET);
  });

  // RED on dea29219: the worker was spawned with process.env as it stands, digests included.
  it("RED-P1 the worker's environment has no serve token, revision control digest, platform credential digest or dispatch keys, and keeps only the allowed names", async () => {
    vi.stubEnv("OMEGA_PLATFORM_CREDENTIAL_DIGEST", serveTokenDigest("platform"));
    vi.stubEnv("OMEGA_REVISION_CONTROL_DIGEST", serveTokenDigest("control"));
    vi.stubEnv("OMEGA_SERVE_TOKEN", "fixture-serve-value");
    vi.stubEnv("OMEGA_DISPATCH_PUBLIC_KEYS", "fixture-keys");
    vi.stubEnv("PYTHON_AUTH_FIXTURE_KEEP", "kept");
    vi.stubEnv("TZ", "UTC");
    const { dir } = await start(`NAMES = ["OMEGA_PLATFORM_CREDENTIAL_DIGEST", "OMEGA_REVISION_CONTROL_DIGEST", "OMEGA_SERVE_TOKEN", "OMEGA_DISPATCH_PUBLIC_KEYS", "PYTHON_AUTH_FIXTURE_KEEP", "TZ"]
def start(send):
    with open(os.path.join(os.getcwd(), "environ.json"), "w") as out:
        json.dump({name: os.environ.get(name) for name in NAMES}, out)
    send({"protocol": "omega-auth/1", "ready": True, "handlers": HANDLERS})`);
    expect(JSON.parse(await readFile(path.join(dir, "environ.json"), "utf8"))).toEqual({
      OMEGA_PLATFORM_CREDENTIAL_DIGEST: null, OMEGA_REVISION_CONTROL_DIGEST: null, OMEGA_SERVE_TOKEN: null, OMEGA_DISPATCH_PUBLIC_KEYS: null, PYTHON_AUTH_FIXTURE_KEEP: null, TZ: "UTC"
    });
    // The parent's own environment is left as it was.
    expect(process.env.OMEGA_PLATFORM_CREDENTIAL_DIGEST).toBe(serveTokenDigest("platform"));
  }, 20_000);

  it("starts python -m omega_client.auth_serve with the absolute module and export in the project root", async () => {
    const { dir, file, worker } = await start();
    expect(await started(dir)).toEqual([expect.objectContaining({ argv: [file, "auth"], cwd: dir })]);
    // One handler per handshake key, in handshake order.
    expect(Object.keys(worker.auth)).toEqual(["runs:create", "threads", "*"]);
    expect(Object.values(worker.auth).every(handler => typeof handler === "function")).toBe(true);
    expect(Object.isFrozen(worker.auth)).toBe(true);
  }, 20_000);

  it("uses OMEGA_AUTH_PYTHON as the interpreter, and a missing one is the startup error", async () => {
    vi.stubEnv("OMEGA_AUTH_PYTHON", "/nonexistent/synthetic-python");
    const { startPythonAuth } = await load();
    const { dir, file } = await project();
    await expect(startPythonAuth(dir, file, "auth")).rejects.toThrow(new RegExp(`^${ERROR}$`));
    expect(await started(dir)).toEqual([]);
  }, 20_000);

  describe("interpreter", () => {
    // A shell wrapper that records which interpreter path ran, then runs the real python3.
    async function wrapper(file: string, label: string) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, `#!/bin/sh\necho ${label} >> "$PWD/interpreter.log"\nexec python3 "$@"\n`, { mode: 0o755 });
    }
    const used = async (dir: string) => (await readFile(path.join(dir, "interpreter.log"), "utf8").catch(() => "")).split("\n").filter(line => line !== "");
    async function outside(): Promise<string> {
      const dir = await realpath(await mkdtemp(path.join(tmpdir(), "python-auth-outside-")));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));
      return dir;
    }
    function unconfigured() {
      const saved = process.env.OMEGA_AUTH_PYTHON;
      delete process.env.OMEGA_AUTH_PYTHON;
      cleanups.push(async () => { if (saved !== undefined) process.env.OMEGA_AUTH_PYTHON = saved; });
    }
    async function run(dir: string, file: string) {
      const { startPythonAuth } = await load();
      const worker = await startPythonAuth(dir, file, "auth");
      cleanups.push(() => worker.close());
      expect(await worker.authenticate(headers({ "x-user": "alice" }))).toEqual({ kind: "user", id: "alice", attributes: { team: "py" } });
      expect(await started(dir)).toHaveLength(1);
    }

    it("OMEGA_AUTH_PYTHON wins over the project's .venv", async () => {
      const { dir, file } = await project();
      await wrapper(path.join(dir, ".venv", "bin", "python"), "venv");
      const configured = path.join(await outside(), "python");
      await wrapper(configured, "configured");
      vi.stubEnv("OMEGA_AUTH_PYTHON", configured);
      await run(dir, file);
      expect(await used(dir)).toEqual(["configured"]);
    }, 20_000);

    it("uses the project's .venv/bin/python when it is a regular file", async () => {
      unconfigured();
      const { dir, file } = await project();
      await wrapper(path.join(dir, ".venv", "bin", "python"), "venv");
      await run(dir, file);
      expect(await used(dir)).toEqual(["venv"]);
    }, 20_000);

    it("uses a .venv/bin/python symlink that resolves inside the root", async () => {
      unconfigured();
      const { dir, file } = await project();
      await wrapper(path.join(dir, "tools", "python"), "inside");
      await mkdir(path.join(dir, ".venv", "bin"), { recursive: true });
      await symlink(path.join(dir, "tools", "python"), path.join(dir, ".venv", "bin", "python"));
      await run(dir, file);
      expect(await used(dir)).toEqual(["inside"]);
    }, 20_000);

    it("falls back to python3 without a .venv", async () => {
      unconfigured();
      const { dir, file } = await project();
      await run(dir, file);
      expect(await used(dir)).toEqual([]);
    }, 20_000);

    it("uses a .venv/bin/python that links to a base interpreter outside the root", async () => {
      unconfigured();
      const { dir, file } = await project();
      const base = path.join(await outside(), "python");
      await wrapper(base, "base");
      await mkdir(path.join(dir, ".venv", "bin"), { recursive: true });
      await symlink(base, path.join(dir, ".venv", "bin", "python"));
      await run(dir, file);
      expect(await used(dir)).toEqual(["base"]);
    }, 20_000);

    it.each([".venv", path.join(".venv", "bin")])("falls back to python3 when %s is a symlink out of the root", async (linked) => {
      unconfigured();
      const { dir, file } = await project();
      const elsewhere = await outside();
      // The escaped folder holds a python at the same relative place, so only the folder check refuses it.
      const target = path.join(elsewhere, "venv");
      await wrapper(path.join(target, ...(linked === ".venv" ? ["bin", "python"] : ["python"])), "escaped");
      await mkdir(path.dirname(path.join(dir, linked)), { recursive: true });
      await symlink(target, path.join(dir, linked));
      await run(dir, file);
      expect(await used(dir)).toEqual([]);
    }, 20_000);

    it("falls back to python3 when .venv/bin/python is not a file", async () => {
      unconfigured();
      const { dir, file } = await project();
      await mkdir(path.join(dir, ".venv", "bin", "python"), { recursive: true });
      await run(dir, file);
      expect(await used(dir)).toEqual([]);
    }, 20_000);
  });

  it.each([
    ["ready false", `def start(send):\n    send({"protocol": "omega-auth/1", "ready": False})\n    sys.exit(2)`],
    ["import failure", `raise RuntimeError("${SECRET}")`],
    ["exit before handshake", `def start(send):\n    sys.exit(1)`],
    ["unknown action", `HANDLERS = ["runs:typo"]`],
    ["unknown resource", `HANDLERS = ["typo"]`],
    ["three parts", `HANDLERS = ["runs:create:extra"]`],
    ["empty action", `HANDLERS = ["runs:"]`],
    ["duplicate key", `HANDLERS = ["runs", "runs"]`],
    ["non-string key", `HANDLERS = [1]`],
    ["handlers not a list", `HELLO = ${py({ protocol: "omega-auth/1", ready: true, handlers: "runs" })}`],
    ["missing handlers", `HELLO = ${py({ protocol: "omega-auth/1", ready: true })}`],
    ["other protocol", `HELLO = ${py({ protocol: "omega-auth/2", ready: true, handlers: [] })}`],
    ["truthy ready", `HELLO = ${py({ protocol: "omega-auth/1", ready: "yes", handlers: [] })}`],
    ["array handshake", `HELLO = "[]"`],
    ["non-JSON handshake", `HELLO = "ready"`]
  ])("%s gives the fixed startup error and leaves no worker", async (_label, body) => {
    const { startPythonAuth } = await load();
    const { dir, file } = await project(body);
    const failure = await startPythonAuth(dir, file, "auth").then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(ERROR);
    for (const { pid } of await started(dir)) expect(await gone(pid as number)).toBe(true);
  }, 20_000);

  it("a handshake that does not come within the limit gives the startup error and kills the worker", async () => {
    const { startPythonAuth } = await load();
    const { dir, file } = await project(`def start(send):\n    time.sleep(30)`);
    const begun = Date.now();
    await expect(startPythonAuth(dir, file, "auth", { handshakeMs: 300 })).rejects.toThrow(new RegExp(`^${ERROR}$`));
    expect(Date.now() - begun).toBeLessThan(5_000);
    const [first] = await started(dir);
    expect(await gone(first!.pid as number)).toBe(true);
  }, 20_000);

  it("authenticates a user and refuses null, sending the request metadata with increasing ids", async () => {
    const { dir, worker } = await start(`def reply(message, send):\n    user = message["request"]["headers"].get("x-user")\n    send({"id": message["id"], "user": {"id": user, "attributes": {"team": "py"}, "kind": "token", "extra": 1} if user else None})`);
    expect(await worker.authenticate(headers({ "x-user": "alice" }))).toEqual({ kind: "user", id: "alice", attributes: { team: "py" } });
    expect(await worker.authenticate(headers())).toBeNull();
    expect(await seen(dir)).toEqual([
      { id: 1, op: "authenticate", request: { method: "GET", pathname: "/studio/v1/runs", headers: { authorization: "Bearer synthetic", "x-user": "alice" } } },
      { id: 2, op: "authenticate", request: { method: "GET", pathname: "/studio/v1/runs", headers: { authorization: "Bearer synthetic" } } }
    ]);
  }, 20_000);

  it("an authenticate error or malformed user fails closed without detail", async () => {
    const { PYTHON_AUTH_UNAVAILABLE } = await load();
    const { worker } = await start(`def reply(message, send):
    mode = message["request"]["headers"]["x-mode"]
    if mode == "error":
        send({"id": message["id"], "error": True})
    elif mode == "error-user":
        send({"id": message["id"], "error": True, "user": {"id": "alice"}})
    elif mode == "string":
        send({"id": message["id"], "user": "alice"})
    else:
        send({"id": message["id"]})`);
    for (const mode of ["error", "error-user", "string", "missing"]) {
      await expect(worker.authenticate(headers({ "x-mode": mode }))).rejects.toThrow(new RegExp(`^${PYTHON_AUTH_UNAVAILABLE}$`));
    }
  }, 20_000);

  it("authorize passes allow and deny decisions on and turns an error or a malformed decision into a throw", async () => {
    const { PYTHON_AUTH_UNAVAILABLE } = await load();
    const { dir, worker } = await start(`DECISIONS = ${py({
      allow: { allow: true, metadata: { owner: "alice" }, filter: { team: "py" }, extra: 1 },
      deny403: { allow: false, status: 403, reason: "py denied" },
      deny404: { allow: false, status: 404, reason: "py hidden" },
      error: "error", errorAllow: "error-allow",
      truthy: { allow: "yes" }, status500: { allow: false, status: 500, reason: "x" }, noReason: { allow: false, status: 403 },
      list: [], scalar: true
    })}`);
    const handler = worker.auth["runs:create"]!;
    expect(await handler(request("allow"))).toEqual({ allow: true, metadata: { owner: "alice" }, filter: { team: "py" } });
    expect(await handler(request("deny403"))).toEqual({ allow: false, status: 403, reason: "py denied" });
    expect(await handler(request("deny404"))).toEqual({ allow: false, status: 404, reason: "py hidden" });
    for (const operationId of ["error", "errorAllow", "truthy", "status500", "noReason", "list", "scalar"]) {
      await expect(handler(request(operationId))).rejects.toThrow(new RegExp(`^${PYTHON_AUTH_UNAVAILABLE}$`));
    }
    const resourceContext = { kind: "thread", state: "missing", threadId: "t1" } as const;
    await worker.auth.threads!(request("allow", { resource: "threads", action: "read", resourceContext }));
    expect((await seen(dir)).at(-1)).toEqual({ id: 11, op: "authorize", key: "threads", request: {
      operationId: "allow", resource: "threads", action: "read", method: "POST", pathname: "/studio/v1/runs",
      principal: { kind: "user", id: "alice" }, resourceContext
    } });
  }, 20_000);

  it("maps worker answers over HTTP exactly as the same JS hooks, and stderr never reaches a response", async () => {
    const { PYTHON_AUTH_UNAVAILABLE } = await load();
    const { worker } = await start(`HANDLERS = ["runs"]\nDECISIONS = ${py({
      listRuns: "error", getRun: { allow: false, status: 404, reason: "py hidden" }, createRun: { allow: false, status: 403, reason: "py denied" }
    })}`);
    const js = {
      authenticate: (({ headers: given }) => {
        const user = given["x-user"];
        if (user === "boom") throw new Error("synthetic-js-exception");
        return typeof user === "string" ? { kind: "user", id: user, attributes: { team: "py" } } : null;
      }) as Authenticate,
      auth: { runs: ((input) => {
        if (input.operationId === "listRuns") throw new Error(PYTHON_AUTH_UNAVAILABLE);
        if (input.operationId === "getRun") return { allow: false, status: 404, reason: "py hidden" };
        if (input.operationId === "createRun") return { allow: false, status: 403, reason: "py denied" };
        return { allow: true };
      }) as Handler }
    };
    const python = await front(worker.authenticate, worker.auth);
    const native = await front(js.authenticate, js.auth);
    const cases: Array<[string, string, Record<string, string>, number]> = [
      ["GET", "/studio/v1/runs", { "x-user": "alice" }, 500],
      ["GET", "/studio/v1/runs/r1", { "x-user": "alice" }, 404],
      ["POST", "/studio/v1/runs", { "x-user": "alice" }, 403],
      ["GET", "/studio/v1/threads", { "x-user": "alice" }, 200],
      ["GET", "/studio/v1/runs", {}, 401],
      ["GET", "/studio/v1/runs", { "x-user": "boom" }, 401]
    ];
    for (const [method, pathname, extra, status] of cases) {
      const init = { method, headers: { authorization: `Bearer ${TOKEN}`, ...extra } };
      const [fromPython, fromJs] = await Promise.all([fetch(python + pathname, init), fetch(native + pathname, init)]);
      expect([fromPython.status, fromJs.status]).toEqual([status, status]);
      // Each 500 names its own line of the log.
      const [body, jsBody] = (await Promise.all([fromPython.text(), fromJs.text()])).map((text) => text.replace(/under [0-9a-f]{8}\b/, "under REF"));
      expect(body).toBe(jsBody);
      expect(body).not.toContain(SECRET);
    }
  }, 30_000);

  it("a call past its deadline fails closed, and its late answer never settles a later call", async () => {
    const { PYTHON_AUTH_UNAVAILABLE } = await load();
    const { worker } = await start(`def reply(message, send):
    if message["op"] == "authenticate":
        send({"id": message["id"], "user": {"id": "alice"}})
    elif message["request"]["operationId"] == "slow":
        time.sleep(2.5)
        send({"id": message["id"], "decision": {"allow": True}})
    else:
        send({"id": message["id"], "decision": {"allow": False, "status": 403, "reason": "fresh"}})`, { callMs: 2_000 });
    const handler = worker.auth["runs:create"]!;
    const begun = Date.now();
    await expect(handler(request("slow"))).rejects.toThrow(new RegExp(`^${PYTHON_AUTH_UNAVAILABLE}$`));
    expect(Date.now() - begun).toBeLessThan(2_400);
    // Sent while the slow call still holds the worker; the late allow is discarded, this call gets its own answer.
    expect(await handler(request("fresh"))).toEqual({ allow: false, status: 403, reason: "fresh" });
    // A timeout does not end the worker.
    expect(await worker.authenticate(headers())).toEqual({ kind: "user", id: "alice" });
  }, 20_000);

  it("after the worker exits every call fails closed and it is never started again", async () => {
    const { PYTHON_AUTH_UNAVAILABLE } = await load();
    const { dir, worker } = await start(`def reply(message, send):\n    os._exit(3)`);
    await expect(worker.auth["runs:create"]!(request("first"))).rejects.toThrow(new RegExp(`^${PYTHON_AUTH_UNAVAILABLE}$`));
    const begun = Date.now();
    await expect(worker.auth["*"]!(request("second"))).rejects.toThrow(new RegExp(`^${PYTHON_AUTH_UNAVAILABLE}$`));
    await expect(worker.authenticate(headers({ "x-user": "alice" }))).rejects.toThrow(new RegExp(`^${PYTHON_AUTH_UNAVAILABLE}$`));
    expect(Date.now() - begun).toBeLessThan(1_000);
    expect(await started(dir)).toHaveLength(1);
  }, 20_000);

  it.each([
    ["an unknown id", `send({"id": message["id"] + 100, "decision": {"allow": True}})`],
    ["a non-JSON line", `send("allow")`],
    ["a non-object reply", `send("[]")`],
    ["a line over the limit", `send(padded(message, 1024 * 1024 + 1))`],
    ["an unfinished line over the limit", `sys.stdout.write("x" * (1024 * 1024 + 10))\n    sys.stdout.flush()\n    time.sleep(30)`]
  ])("%s kills the worker and refuses every later call", async (_label, line) => {
    const { PYTHON_AUTH_UNAVAILABLE } = await load();
    const { dir, worker } = await start(`def padded(message, size):
    head = json.dumps({"id": message["id"], "decision": {"allow": True}, "pad": ""})
    return head[:-2] + "x" * (size - len(head)) + '"}'
def reply(message, send):
    ${line}`, { callMs: 10_000 });
    const begun = Date.now();
    await expect(worker.auth["runs:create"]!(request("first"))).rejects.toThrow(new RegExp(`^${PYTHON_AUTH_UNAVAILABLE}$`));
    expect(Date.now() - begun).toBeLessThan(5_000);
    await expect(worker.authenticate(headers({ "x-user": "alice" }))).rejects.toThrow(new RegExp(`^${PYTHON_AUTH_UNAVAILABLE}$`));
    const [first] = await started(dir);
    expect(await gone(first!.pid as number)).toBe(true);
  }, 20_000);

  it("a reply of exactly the line limit is read", async () => {
    const { worker } = await start(`def reply(message, send):
    head = json.dumps({"id": message["id"], "decision": {"allow": True}, "pad": ""})
    send(head[:-2] + "x" * (1024 * 1024 - len(head)) + '"}')`);
    expect(await worker.auth["runs:create"]!(request("exact"))).toEqual({ allow: true });
  }, 20_000);

  it("a duplicate reply kills the worker after the first answer", async () => {
    const { PYTHON_AUTH_UNAVAILABLE } = await load();
    const { dir, worker } = await start(`def reply(message, send):
    send({"id": message["id"], "decision": {"allow": True}})
    send({"id": message["id"], "decision": {"allow": True}})`);
    expect(await worker.auth["runs:create"]!(request("first"))).toEqual({ allow: true });
    const [first] = await started(dir);
    expect(await gone(first!.pid as number)).toBe(true);
    await expect(worker.auth["runs:create"]!(request("second"))).rejects.toThrow(new RegExp(`^${PYTHON_AUTH_UNAVAILABLE}$`));
  }, 20_000);

  it("close ends a worker that exits on end of input, then refuses every call", async () => {
    const { PYTHON_AUTH_UNAVAILABLE } = await load();
    const { dir, worker } = await start();
    const begun = Date.now();
    await worker.close();
    expect(Date.now() - begun).toBeLessThan(1_500);
    const [first] = await started(dir);
    expect(await gone(first!.pid as number)).toBe(true);
    await expect(worker.authenticate(headers({ "x-user": "alice" }))).rejects.toThrow(new RegExp(`^${PYTHON_AUTH_UNAVAILABLE}$`));
  }, 20_000);

  it("close kills a worker that ignores end of input after the close limit", async () => {
    const { dir, worker } = await start(`def after():\n    time.sleep(30)`, { closeMs: 300 });
    const begun = Date.now();
    await worker.close();
    expect(Date.now() - begun).toBeLessThan(5_000);
    const [first] = await started(dir);
    expect(await gone(first!.pid as number)).toBe(true);
  }, 20_000);
});

describe("Python project auth in omega serve", () => {
  async function servedProject(body: string, declaration: unknown = { path: "./auth.py:auth" }) {
    await mkdir(SCRATCH, { recursive: true });
    const dir = await realpath(await mkdtemp(path.join(SCRATCH, "python-auth-")));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await cp(FIXTURE, dir, { recursive: true });
    await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
      entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: declaration
    }));
    await project(body, dir);
    return dir;
  }
  const options = (dir: string, extra: Partial<AgentServerOptions> = {}): AgentServerOptions => ({
    projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" }, ...extra
  });

  it("serves with a .py policy and stops its worker on close", async () => {
    const dir = await servedProject(`HANDLERS = ["runs"]\nDECISIONS = ${py({ listRuns: { allow: false, status: 404, reason: "py policy" } })}`);
    const server = await startAgentServer(options(dir));
    let closed = false;
    cleanups.push(async () => { if (!closed) await server.close(); });
    expect((await fetch(server.url + "/studio/v1/runs")).status).toBe(401);
    const refused = await fetch(server.url + "/studio/v1/runs", { headers: { "x-user": "alice" } });
    expect(refused.status).toBe(404);
    expect(await refused.json()).toEqual({ error: { code: "not_found", message: "py policy" } });
    expect((await fetch(server.url + "/studio/v1/threads", { headers: { "x-user": "alice" } })).status).toBe(200);
    const document = await (await fetch(server.url + "/studio/v1/openapi.json")).json();
    expect(document.info["x-omega-server"].authHandlers).toBe(true);
    await server.close();
    closed = true;
    const [first] = await started(dir);
    expect(await gone(first!.pid as number)).toBe(true);
  }, 60_000);

  it.each(["authenticate", "auth"])("explicit %s with a .py policy is the startup error and leaves no worker", async field => {
    const dir = await servedProject("");
    const worker = vi.spyOn(StudioWorkerHost, "start").mockRejectedValue(new Error("worker started before auth"));
    const extra = field === "authenticate" ? { authenticate: () => null } : { auth: {} };
    await expect(startAgentServer(options(dir, extra))).rejects.toThrow(new RegExp(`^${ERROR}$`));
    expect(worker).not.toHaveBeenCalled();
    for (const { pid } of await started(dir)) expect(await gone(pid as number)).toBe(true);
  }, 30_000);

  it("a failed start after the auth worker stops it", async () => {
    const dir = await servedProject("");
    vi.spyOn(StudioWorkerHost, "start").mockRejectedValue(new Error("synthetic worker failure"));
    await expect(startAgentServer(options(dir))).rejects.toThrow("synthetic worker failure");
    const [first] = await started(dir);
    expect(await gone(first!.pid as number)).toBe(true);
  }, 30_000);

  it("a .py declaration whose file resolves to another extension is the startup error before any process", async () => {
    const dir = await servedProject("");
    await writeFile(path.join(dir, "real.mjs"), "export const auth = { authenticate: () => null };");
    await rm(path.join(dir, "auth.py"));
    await symlink(path.join(dir, "real.mjs"), path.join(dir, "auth.py"));
    const worker = vi.spyOn(StudioWorkerHost, "start").mockRejectedValue(new Error("worker started before auth"));
    await expect(startAgentServer(options(dir))).rejects.toThrow(new RegExp(`^${ERROR}$`));
    expect(worker).not.toHaveBeenCalled();
    expect(await started(dir)).toEqual([]);
  }, 30_000);

  it("an .mjs declaration whose file resolves to .py is the startup error before any process", async () => {
    const dir = await servedProject("", { path: "./auth.mjs:auth" });
    await symlink(path.join(dir, "auth.py"), path.join(dir, "auth.mjs"));
    const worker = vi.spyOn(StudioWorkerHost, "start").mockRejectedValue(new Error("worker started before auth"));
    await expect(startAgentServer(options(dir))).rejects.toThrow(new RegExp(`^${ERROR}$`));
    expect(worker).not.toHaveBeenCalled();
    expect(await started(dir)).toEqual([]);
  }, 30_000);
});

async function front(authenticate: Authenticate, auth: Readonly<Record<string, Handler>>): Promise<string> {
  const upstream = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.close(() => resolve()); upstream.closeAllConnections(); }));
  const server = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest(TOKEN),
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: "synthetic-private-studio-token-0000000000000000" },
    origins: new ServeOriginPolicy([]), studioPage: false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    draining: () => false, authenticate, auth
  });
  cleanups.push(() => server.close(100));
  return `http://127.0.0.1:${server.port}`;
}
