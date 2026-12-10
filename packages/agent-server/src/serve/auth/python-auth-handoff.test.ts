// Layout H: a Python auth worker takes the same child-identity hand-off as a bridge child (setpriv run as the child, the host
// self-check, the setpriv check, data-directory preparation, the per-child status check). Seams stand in for the spawn, the
// /proc reads and the directory preparation, so no root is needed; the root-only case starts a real worker as a fresh user.
import { execFileSync, spawn as realSpawn, spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadProjectAuth, pythonAuthHandOff } from "./project-auth.js";
import { langGraphAuthEnvironment } from "./langgraph-auth.js";
import { LAYOUT_H_PYTHON_AUTH_REFUSAL, PYTHON_AUTH_UNAVAILABLE, startPythonAuth } from "./python-auth.js";

type StartOptions = NonNullable<Parameters<typeof startPythonAuth>[3]>;
const OWNER = { uid: 2001, gid: 2002 };
const HOST_BND = "00000000000000eb";
const HOST = `Name:\tnode\nNoNewPrivs:\t1\nCapBnd:\t${HOST_BND}\n`;
const status = (fields: Record<string, string> = {}): string => Object.entries({
  Name: "python", NoNewPrivs: "1", CapInh: "0".repeat(16), CapPrm: "0".repeat(16), CapEff: "0".repeat(16), CapBnd: "0".repeat(16), CapAmb: "0".repeat(16),
  Uid: "2001\t2001\t2001\t2001", Gid: "2002\t2002\t2002\t2002", Groups: "", ...fields
}).map(([key, value]) => `${key}:\t${value}`).join("\n") + "\n";

// The fake worker: omega-auth/1 over stdin and stdout. What it does with a request is the word in <root>/mode.
const WORKER = `const fs = require("fs"), path = require("path");
const dump = (name, value) => fs.appendFileSync(path.join(process.cwd(), name), JSON.stringify(value) + "\\n");
dump("started.jsonl", { env: Object.keys(process.env), home: process.env.HOME, tmp: process.env.TMPDIR, cwd: process.cwd() });
const send = (value) => process.stdout.write((typeof value === "string" ? value : JSON.stringify(value)) + "\\n");
send({ protocol: "omega-auth/1", ready: true, handlers: ["*"] });
let buffered = "";
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  for (let end = buffered.indexOf("\\n"); end !== -1; end = buffered.indexOf("\\n")) {
    const message = JSON.parse(buffered.slice(0, end)); buffered = buffered.slice(end + 1);
    const mode = fs.readFileSync(path.join(process.cwd(), "mode"), "utf8").trim();
    if (mode === "exit") process.exit(3);
    if (mode === "silent") continue;
    if (mode === "huge") { process.stdout.write("x".repeat(2 * 1024 * 1024) + "\\n"); continue; }
    if (mode === "garbage") { send("not json"); continue; }
    const id = mode === "wrongid" ? message.id + 100 : message.id;
    send(message.op === "authenticate" ? { id, user: { id: "user-1" } } : { id, decision: { allow: true, implicit: true } });
  }
});
setInterval(() => undefined, 1000);
`;

interface Spawned { program: string; args: string[]; options: SpawnOptions }
interface Rig {
  readonly root: string; readonly file: string; readonly dataRoot: string; readonly calls: string[]; readonly spawns: Spawned[]; readonly logs: string[];
  mode(word: string): void; handOff(extra?: Record<string, unknown>): Record<string, unknown>; seams(extra?: Record<string, unknown>): Record<string, unknown>;
  start(extra?: Record<string, unknown>, handOff?: Record<string, unknown>): Promise<{ ok?: Awaited<ReturnType<typeof startPythonAuth>>; error?: Error }>;
}
const dirs: string[] = [];
const workers: Array<{ close(): Promise<void> }> = [];
let stderr: ReturnType<typeof vi.spyOn>;
beforeEach(() => { stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true); });
afterEach(async () => {
  stderr.mockRestore();
  await Promise.all(workers.splice(0).map((worker) => worker.close().catch(() => undefined)));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function rig(): Rig {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "py-auth-handoff-")));
  dirs.push(root);
  const script = path.join(root, "worker.cjs"), file = path.join(root, "auth.py");
  writeFileSync(script, WORKER); writeFileSync(file, "# project auth\n"); writeFileSync(path.join(root, "mode"), "echo");
  const h: Rig = {
    root, file, dataRoot: path.join(root, ".omega", "bridge"), calls: [], spawns: [], logs: [],
    mode: (word) => writeFileSync(path.join(root, "mode"), word),
    handOff: (extra = {}) => ({ owner: OWNER, dataRoot: h.dataRoot, seams: h.seams(), ...extra }),
    // The spawn seam records the setpriv command and runs the fake worker in its place, as the test's own user.
    seams: (extra = {}) => ({
      access: () => { h.calls.push("access"); },
      prepareChildDataDirs: (dir: string) => { h.calls.push(`prep:${dir}`); },
      readStatus: (pid: number | "self") => pid === "self" ? HOST : status(),
      log: (line: string) => { h.logs.push(line); },
      sleep: async () => undefined,
      spawn: (program: string, args: string[], options: SpawnOptions): ChildProcess => {
        h.calls.push("spawn"); h.spawns.push({ program, args, options });
        return realSpawn(process.execPath, [script], { ...options, uid: undefined, gid: undefined });
      },
      ...extra
    }),
    start: async (extra = {}, handOff = {}) => {
      try {
        const ok = await startPythonAuth(root, file, "auth", { layoutH: true, handshakeMs: 3000, callMs: 1000, closeMs: 500, handOff: h.handOff(handOff), ...extra } as StartOptions);
        workers.push(ok);
        return { ok };
      } catch (error) { return { error: error as Error }; }
    }
  };
  return h;
}
const request = { method: "GET", pathname: "/", headers: {} };
const authenticate = (auth: { authenticate: (r: typeof request) => unknown }) => Promise.resolve(auth.authenticate(request));

describe("PY-AUTH-HANDOFF: a Python auth worker starts through the bridge hand-off", () => {
  it("PY-AUTH-HANDOFF-SPAWN-SHAPE: setpriv as the child with the exact flags, no uid or gid flags, the worker's own data directory for HOME and TMPDIR", async () => {
    const h = rig();
    const { ok, error } = await h.start();
    expect(error).toBeUndefined();
    expect(ok).toBeDefined();
    const [spawned] = h.spawns;
    expect(spawned?.program).toBe("/usr/bin/setpriv");
    expect(spawned?.args.slice(0, 4)).toEqual(["--no-new-privs", "--inh-caps=-all", "--ambient-caps=-all", "--"]);
    expect(spawned?.args.slice(4)).toEqual([path.join(h.root, ".venv", "bin", "python"), "-m", "omega_client.auth_serve", h.file, "auth"]);
    for (const flag of ["--reuid", "--regid", "--clear-groups", "--bounding-set"]) expect(spawned?.args.some((arg) => arg.startsWith(flag))).toBe(false);
    expect(spawned?.options).toMatchObject({ uid: OWNER.uid, gid: OWNER.gid, cwd: h.root, shell: false });
    const own = path.join(h.dataRoot, "auth-python");
    expect(h.calls).toEqual(["access", `prep:${own}`, "spawn"]);
    const env = spawned?.options.env as Record<string, string>;
    expect(env.HOME).toBe(own); expect(env.TMPDIR).toBe(own);
    expect(own).not.toBe(path.join(h.dataRoot, "process"));
  });

  it.each([
    ["CapBnd", { CapBnd: "ffffffffffffffff" }],
    ["Uid", { Uid: "2001\t2001\t0\t2001" }],
    ["NoNewPrivs", { NoNewPrivs: "0" }]
  ])("PY-AUTH-HANDOFF-CHECKS-SHARED: the per-child status check refuses the start and names %s", async (field, fields) => {
    const h = rig();
    const { ok, error } = await h.start({}, { seams: h.seams({ readStatus: (pid: number | "self") => pid === "self" ? HOST : status(fields) }) });
    expect(ok).toBeUndefined();
    expect(error?.message).toBe(LAYOUT_H_PYTHON_AUTH_REFUSAL);
    expect(h.logs.join("\n")).toContain(`bridge child start refused: ${field}`);
  });

  it("PY-AUTH-HANDOFF-CHECKS-SHARED: a worker that exits during the check refuses the start", async () => {
    const h = rig();
    const exiting = (): ChildProcess => Object.assign(realSpawn(process.execPath, ["-e", "0"]), {});
    const { ok, error } = await h.start({}, { seams: h.seams({ spawn: () => { const child = exiting(); return child; }, readStatus: (pid: number | "self") => { if (pid === "self") return HOST; throw new Error("gone"); } }) });
    expect(ok).toBeUndefined();
    expect(error?.message).toBe(LAYOUT_H_PYTHON_AUTH_REFUSAL);
    expect(h.logs.join("\n")).toMatch(/bridge child start refused: (child exited|status unreadable)/);
  });

  it("PY-AUTH-NO-SETPRIV-REFUSES: a missing setpriv refuses before any directory is prepared, with the plain message and the reason", async () => {
    const h = rig();
    const { error } = await h.start({}, { seams: h.seams({ access: () => { h.calls.push("access"); throw new Error("ENOENT"); } }) });
    expect(error?.message).toBe(LAYOUT_H_PYTHON_AUTH_REFUSAL);
    expect(h.calls).toEqual(["access"]);
    expect(h.logs.join("\n")).toContain("/usr/bin/setpriv is missing or not executable");
  });

  it("PY-AUTH-OWNER-FROM-PARAMETER: the owner is the one passed, whatever process.env names", async () => {
    const h = rig();
    const saved = { uid: process.env.OMEGA_BRIDGE_CHILD_UID, gid: process.env.OMEGA_BRIDGE_CHILD_GID };
    delete process.env.OMEGA_BRIDGE_CHILD_UID; delete process.env.OMEGA_BRIDGE_CHILD_GID;
    try {
      const child = status({ Uid: "3011\t3011\t3011\t3011", Gid: "3012\t3012\t3012\t3012" });
      const { error } = await h.start({}, { owner: { uid: 3011, gid: 3012 }, seams: h.seams({ readStatus: (pid: number | "self") => pid === "self" ? HOST : child }) });
      expect(error).toBeUndefined();
      expect(h.spawns[0]?.options).toMatchObject({ uid: 3011, gid: 3012 });
    } finally {
      if (saved.uid !== undefined) process.env.OMEGA_BRIDGE_CHILD_UID = saved.uid;
      if (saved.gid !== undefined) process.env.OMEGA_BRIDGE_CHILD_GID = saved.gid;
    }
  });

  it("PY-AUTH-ENV-NO-CREDENTIALS: the child env has no server credential and no host configuration name, on the first start and on a restart", async () => {
    const h = rig();
    const environment = {
      PATH: "/usr/bin", HOME: "/home/alice", OMEGA_SERVE_TOKEN: "t", OMEGA_REVISION_CONTROL_DIGEST: "d", OMEGA_PLATFORM_CREDENTIAL_DIGEST: "p", OMEGA_DISPATCH_PUBLIC_KEYS: "k",
      OMEGA_BRIDGE_CHILD_UID: "2001", OMEGA_BRIDGE_CHILD_GID: "2002", OMEGA_BRIDGE_POSTGRES_ADMIN_PATH: "/admin", OMEGA_BRIDGE_POSTGRES_KEY_PATH: "/key", OMEGA_AUTH_PYTHON: "/opt/py/bin/python"
    };
    const { ok } = await h.start({}, { environment });
    expect(ok).toBeDefined();
    h.mode("exit");
    await expect(authenticate(ok!)).rejects.toThrow(PYTHON_AUTH_UNAVAILABLE);
    h.mode("echo");
    await expect(authenticate(ok!)).resolves.toMatchObject({ id: "user-1" });
    expect(h.spawns).toHaveLength(2);
    for (const spawned of h.spawns) {
      const names = Object.keys(spawned.options.env as object);
      for (const name of ["OMEGA_SERVE_TOKEN", "OMEGA_REVISION_CONTROL_DIGEST", "OMEGA_PLATFORM_CREDENTIAL_DIGEST", "OMEGA_DISPATCH_PUBLIC_KEYS", "OMEGA_BRIDGE_CHILD_UID", "OMEGA_BRIDGE_CHILD_GID",
        "OMEGA_BRIDGE_POSTGRES_ADMIN_PATH", "OMEGA_BRIDGE_POSTGRES_KEY_PATH", "OMEGA_AUTH_PYTHON"]) expect(names).not.toContain(name);
      expect((spawned.options.env as Record<string, string>).PATH).toBe("/usr/bin");
    }
  });
});

describe("PY-AUTH-FAIL-CLOSED: every failure of the worker denies the request", () => {
  const denied = async (word: string, extra: Record<string, unknown> = {}) => {
    const h = rig();
    const { ok, error } = await h.start(extra);
    expect(error).toBeUndefined();
    h.mode(word);
    await expect(authenticate(ok!)).rejects.toThrow(PYTHON_AUTH_UNAVAILABLE);
    return { h, ok: ok! };
  };
  it("PY-AUTH-FAIL-CLOSED: the worker exits mid-request", async () => { await denied("exit"); });
  it("PY-AUTH-FAIL-CLOSED: the request times out", async () => { await denied("silent", { callMs: 200 }); });
  it("PY-AUTH-FAIL-CLOSED: an oversized stdout line", async () => { await denied("huge"); });
  it("PY-AUTH-FAIL-CLOSED: a malformed stdout line", async () => { await denied("garbage"); });
  it("PY-AUTH-FAIL-CLOSED: an unknown response id", async () => { await denied("wrongid"); });
  it("PY-AUTH-FAIL-CLOSED: restarts past the bound deny for the rest of the server life", async () => {
    const h = rig();
    const { ok } = await h.start({}, { maxRestarts: 2 });
    expect(ok).toBeDefined();
    h.mode("exit");
    for (let attempt = 0; attempt < 3; attempt += 1) await expect(authenticate(ok!)).rejects.toThrow(PYTHON_AUTH_UNAVAILABLE);
    expect(h.spawns).toHaveLength(3);
    h.mode("echo");
    await expect(authenticate(ok!)).rejects.toThrow(PYTHON_AUTH_UNAVAILABLE);
    await expect(authenticate(ok!)).rejects.toThrow(PYTHON_AUTH_UNAVAILABLE);
    expect(h.spawns).toHaveLength(3);
  });
});

describe("PY-AUTH-INTERPRETER: nothing tenant-controlled runs or is probed as the host", () => {
  it("PY-AUTH-NO-HOST-PROBE: the project interpreter is handed to setpriv unprobed, even when it does not exist, and the source is logged without a path", async () => {
    const h = rig();
    expect(existsSync(path.join(h.root, ".venv"))).toBe(false);
    const { error } = await h.start();
    expect(error).toBeUndefined();
    expect(h.spawns.map((item) => item.program)).toEqual(["/usr/bin/setpriv"]);
    expect(h.spawns[0]?.args[4]).toBe(path.join(h.root, ".venv", "bin", "python"));
    expect(h.spawns[0]?.args).not.toContain("python3");
    const line = h.logs.filter((entry) => entry.includes("python auth interpreter"));
    expect(line).toHaveLength(1);
    expect(line[0]).toContain("project-venv");
    expect(line[0]).not.toContain(h.root);
  });
  it("PY-AUTH-NO-HOST-PROBE: an absolute OMEGA_AUTH_PYTHON of the host configuration is the program, and is logged as host-configured", async () => {
    const h = rig();
    const { error } = await h.start({}, { hostConfiguration: { OMEGA_AUTH_PYTHON: "/opt/auth/bin/python" } });
    expect(error).toBeUndefined();
    expect(h.spawns[0]?.args[4]).toBe("/opt/auth/bin/python");
    expect(h.logs.filter((entry) => entry.includes("python auth interpreter")).join("")).toContain("host-configured");
  });
  it("PY-AUTH-NO-HOST-PROBE: a relative OMEGA_AUTH_PYTHON is refused and nothing is prepared or spawned", async () => {
    const h = rig();
    const { error } = await h.start({}, { hostConfiguration: { OMEGA_AUTH_PYTHON: "python3" } });
    expect(error?.message).toBe(LAYOUT_H_PYTHON_AUTH_REFUSAL);
    expect(h.spawns).toHaveLength(0);
    expect(h.calls.filter((call) => call.startsWith("prep:"))).toHaveLength(0);
    expect(h.logs.join("\n")).toContain("OMEGA_AUTH_PYTHON must be an absolute path");
  });
  it("PY-AUTH-NO-HOST-PROBE: a langgraph worker's arguments run under the same interpreter rule, not the host python3 fallback", async () => {
    const h = rig();
    const worker = { command: "python3", args: ["-I", "-B", "worker.py", "./auth.py", "auth"], declared: {} };
    const { error } = await h.start({ worker });
    expect(error).toBeUndefined();
    expect(h.spawns[0]?.args.slice(4)).toEqual([path.join(h.root, ".venv", "bin", "python"), "-I", "-B", "worker.py", "./auth.py", "auth"]);
  });
});

const PLANTED = { FI_API_KEY: "fi-key", FI_SECRET_KEY: "fi-secret", OMEGA_SERVE_TOKEN: "serve-token", OMEGA_X: "x", PYTHONPATH: "/planted", SOME_HOST_SECRET: "secret", GLIBC_TUNABLES: "glibc.malloc.check=1" };
const startedNames = (root: string): string[][] => readFileSync(path.join(root, "started.jsonl"), "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { env: string[] }).env);

describe("AUTH-ENV-ALLOWLIST: the worker's environment is built from names, on every route and every start", () => {
  it("AUTH-ENV-ALLOWLIST: under the hand-off, no server or host name reaches the worker on the first start or on a restart, and the allowed names do", async () => {
    const h = rig();
    const { ok } = await h.start({}, { environment: { PATH: "/usr/bin", LANG: "C", TZ: "UTC", ...PLANTED } });
    expect(ok).toBeDefined();
    h.mode("exit");
    await expect(authenticate(ok!)).rejects.toThrow(PYTHON_AUTH_UNAVAILABLE);
    h.mode("echo");
    await expect(authenticate(ok!)).resolves.toMatchObject({ id: "user-1" });
    const starts = startedNames(h.root);
    expect(starts).toHaveLength(2);
    for (const names of starts) {
      for (const name of Object.keys(PLANTED)) expect(names, name).not.toContain(name);
      expect(names).toEqual(expect.arrayContaining(["PATH", "LANG", "TZ", "HOME", "TMPDIR"]));
    }
  });
  it("AUTH-ENV-ALLOWLIST: without the hand-off, the manifest route starts the worker with the same allowlist", async () => {
    const h = rig();
    const wrapper = path.join(h.root, "py.sh");
    writeFileSync(wrapper, `#!/bin/sh\nexec ${process.execPath} ${path.join(h.root, "worker.cjs")}\n`); chmodSync(wrapper, 0o755);
    const saved: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries({ ...PLANTED, OMEGA_AUTH_PYTHON: wrapper })) { saved[name] = process.env[name]; process.env[name] = value; }
    try {
      const ok = await startPythonAuth(h.root, h.file, "auth", { layoutH: false, handshakeMs: 3000, callMs: 1000, closeMs: 500 });
      workers.push(ok);
      const [names] = startedNames(h.root);
      for (const name of [...Object.keys(PLANTED), "OMEGA_AUTH_PYTHON"]) expect(names, name).not.toContain(name);
      expect(names).toContain("PATH");
    } finally { for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } }
  });
  it("AUTH-ENV-ALLOWLIST: the langgraph route's worker environment keeps only the allowed names and the project's own declared names", () => {
    const env = langGraphAuthEnvironment({ PATH: "/bin", HOME: "/h", ...PLANTED, KEEP: "1" }, { DECLARED: "v", OMEGA_Y: "1", ld_library_path: "/x", PYTHONHOME: "/y", glibc_tunables: "z", NODE_PATH: "/n", DYLD_INSERT_LIBRARIES: "/d" }, false);
    expect(Object.keys(env).sort()).toEqual(["DECLARED", "HOME", "PATH"]);
  });
});

describe("NO-KILL-AFTER-EXIT: a worker that has ended is not signalled again", () => {
  it("NO-KILL-AFTER-EXIT: close() after the worker exited does not signal its old process group", async () => {
    const h = rig();
    const { ok } = await h.start({}, { maxRestarts: 0 });
    expect(ok).toBeDefined();
    h.mode("exit");
    await expect(authenticate(ok!)).rejects.toThrow(PYTHON_AUTH_UNAVAILABLE);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const kill = vi.spyOn(process, "kill");
    try {
      await ok!.close();
      expect(kill.mock.calls.filter(([target]) => typeof target === "number" && target < 0)).toEqual([]);
    } finally { kill.mockRestore(); }
  });
});

describe("AUTH-SETUP-FAILURE-MESSAGE: a start the hand-off cannot make says so in plain words", () => {
  const PLAIN = "Custom auth is not supported on shared hosting yet.";
  it("AUTH-SETUP-FAILURE-MESSAGE: no owner given, the message is plain and the reason is on stderr", async () => {
    const h = rig();
    let error: Error | undefined;
    try { await startPythonAuth(h.root, h.file, "auth", { layoutH: true }); } catch (caught) { error = caught as Error; }
    expect(error?.message).toBe(PLAIN);
    expect(stderr.mock.calls.map((call) => String(call[0])).join("")).toContain(PLAIN);
  });
  it("AUTH-SETUP-FAILURE-MESSAGE: a missing setpriv gives the plain message, with the reason in the log", async () => {
    const h = rig();
    const { error } = await h.start({}, { seams: h.seams({ access: () => { throw new Error("ENOENT"); } }) });
    expect(error?.message).toBe(PLAIN);
    expect(h.logs.join("\n")).toContain("/usr/bin/setpriv is missing or not executable");
  });
  it("AUTH-SETUP-FAILURE-MESSAGE: a handshake failure after the hand-off is a fixed auth-start error, not the configuration error", async () => {
    const h = rig();
    const spawn = (_program: string, _args: string[], options: SpawnOptions): ChildProcess =>
      realSpawn(process.execPath, ["-e", "console.log('not a handshake'); setInterval(() => undefined, 1000)"], { ...options, uid: undefined, gid: undefined });
    const { ok, error } = await h.start({}, { seams: h.seams({ spawn }) });
    expect(ok).toBeUndefined();
    expect(error?.message).toBe("Project authorization could not start.");
    expect(error?.message).not.toBe("Invalid project auth configuration");
  });
});

describe("AUTH-PYTHON-PRECEDENCE: OMEGA_AUTH_PYTHON comes from the same source as the owner", () => {
  it("AUTH-PYTHON-PRECEDENCE: where the process environment and the server's start environment differ, both take the process environment's value", () => {
    const saved = { py: process.env.OMEGA_AUTH_PYTHON, uid: process.env.OMEGA_BRIDGE_CHILD_UID, gid: process.env.OMEGA_BRIDGE_CHILD_GID };
    process.env.OMEGA_AUTH_PYTHON = "/process/bin/python"; process.env.OMEGA_BRIDGE_CHILD_UID = "2101"; process.env.OMEGA_BRIDGE_CHILD_GID = "2102";
    try {
      const handOff = pythonAuthHandOff("/proj", { OMEGA_AUTH_PYTHON: "/start/bin/python", OMEGA_BRIDGE_CHILD_UID: "2001", OMEGA_BRIDGE_CHILD_GID: "2002" });
      expect(handOff?.owner).toEqual({ uid: 2101, gid: 2102 });
      expect(handOff?.hostConfiguration?.OMEGA_AUTH_PYTHON).toBe("/process/bin/python");
    } finally {
      for (const [name, value] of [["OMEGA_AUTH_PYTHON", saved.py], ["OMEGA_BRIDGE_CHILD_UID", saved.uid], ["OMEGA_BRIDGE_CHILD_GID", saved.gid]] as const) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    }
  });
});

describe("PY-AUTH-GUARDS: without the hand-off the worker starts as before", () => {
  it("starts directly, with no setpriv and no seam use, when the decision is not Layout H", async () => {
    const h = rig();
    const marker = path.join(h.root, "spawned");
    const worker = { command: "/bin/sh", args: ["-c", `touch ${marker}; sleep 1`], declared: {} };
    await startPythonAuth(h.root, h.file, "auth", { worker, handshakeMs: 300, layoutH: false, handOff: h.handOff() } as StartOptions).catch(() => undefined);
    expect(existsSync(marker)).toBe(true);
    expect(h.spawns).toHaveLength(0);
    expect(h.calls).toEqual([]);
  });
});

describe("PY-AUTH-CALLERS: both Python auth routes reach the hand-off with the identity they are given", () => {
  it("pythonAuthHandOff takes the owner and the host's interpreter from the environment it is handed, and the project's bridge data root", () => {
    const handOff = pythonAuthHandOff("/proj", { OMEGA_BRIDGE_CHILD_UID: "2001", OMEGA_BRIDGE_CHILD_GID: "2002", OMEGA_AUTH_PYTHON: "/opt/py/bin/python" });
    expect(handOff?.owner).toEqual({ uid: 2001, gid: 2002 });
    expect(handOff?.dataRoot).toBe("/proj/.omega/bridge");
    expect(handOff?.hostConfiguration?.OMEGA_AUTH_PYTHON).toBe("/opt/py/bin/python");
    expect(pythonAuthHandOff("/proj", {})).toBeUndefined();
  });
  it.each([
    ["manifest auth.py", (dir: string) => { writeFileSync(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [], auth: { path: "./auth.py:auth" } })); }],
    ["langgraph.json auth.path", (dir: string) => {
      writeFileSync(path.join(dir, "agent.py"), "graph = None\n");
      writeFileSync(path.join(dir, "langgraph.json"), JSON.stringify({ graphs: { agent: "./agent.py:graph" }, auth: { path: "./auth.py:auth" } }));
    }]
  ])("PY-AUTH-CALLERS: %s under Layout H attempts the hand-off, and a start that cannot is the plain refusal with the reason logged", async (_name, prepare) => {
    const h = rig();
    prepare(h.root);
    const env = { ...process.env, OMEGA_BRIDGE_CHILD_UID: String(process.getuid!() + 1000), OMEGA_BRIDGE_CHILD_GID: String(process.getgid!() + 1000) };
    await expect(loadProjectAuth(h.root, env, true)).rejects.toThrow(LAYOUT_H_PYTHON_AUTH_REFUSAL);
    const written = stderr.mock.calls.map((call) => String(call[0])).join("");
    expect(written).toMatch(/omega-bridge: bridge (child start|data directory) refused/);
  });
});

describe.skipIf(process.getuid?.() !== 0 || process.platform !== "linux")("PY-AUTH-ROOT: a real worker as a fresh system user", () => {
  it("PY-AUTH-ROOT-WORKER: answers an auth call as the child uid, and no worker survives the close", async (context) => {
    const suffix = Math.random().toString(36).slice(2, 8), user = `omegaau${suffix}`;
    const added = spawnSync("useradd", ["--system", "--user-group", "--no-create-home", user]);
    if (added.error !== undefined || added.status !== 0) { context.skip(); return; }
    const top = path.join("/srv", `omega-au-${suffix}`);
    try {
      const uid = Number(execFileSync("id", ["-u", user]).toString()), gid = Number(execFileSync("id", ["-g", user]).toString());
      mkdirSync(path.join(top, "project"), { recursive: true });
      for (const dir of [top, path.join(top, "project")]) spawnSync("chmod", ["755", dir]);
      const project = path.join(top, "project");
      const marker = path.join(top, "marker");
      const real = (pid: number | "self"): string => { const text = readFileSync(`/proc/${pid}/status`, "utf8"); return pid === "self" ? text.replace(/^NoNewPrivs:\t0$/m, "NoNewPrivs:\t1") : text; };
      // The project's own interpreter is a script that writes the effective uid, then becomes the fake worker.
      mkdirSync(path.join(project, ".venv", "bin"), { recursive: true });
      writeFileSync(path.join(project, ".venv", "bin", "python"), `#!/bin/sh\nid -u > ${marker}\nexec ${process.execPath} -e '${WORKER.replace(/'/g, "'\\''")}'\n`, { mode: 0o755 });
      writeFileSync(path.join(project, "mode"), "echo"); spawnSync("chmod", ["644", path.join(project, "mode")]);
      writeFileSync(path.join(project, "auth.py"), "#\n");
      spawnSync("chmod", ["777", project]);
      const auth = await startPythonAuth(project, path.join(project, "auth.py"), "auth", { layoutH: true, handshakeMs: 5000, handOff: { owner: { uid, gid }, dataRoot: path.join(top, ".omega", "bridge"), seams: { readStatus: real } } } as StartOptions);
      await expect(authenticate(auth)).resolves.toMatchObject({ id: "user-1" });
      expect(readFileSync(marker, "utf8").trim()).toBe(String(uid));
      const pids = execFileSync("pgrep", ["-u", String(uid)]).toString().split("\n").filter(Boolean);
      expect(pids.length).toBeGreaterThan(0);
      await auth.close();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(spawnSync("pgrep", ["-u", String(uid)]).status).toBe(1);
    } finally { rmSync(top, { recursive: true, force: true }); spawnSync("userdel", [user]); }
  });
});
