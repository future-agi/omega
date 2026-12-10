// The auth worker's environment is the one a project's graph child gets: the host's base names, the project's own values (manifest
// `env`; langgraph.json `env`), and the server's value for a declared name only where the operator allows it
// (OMEGA_BRIDGE_ENV_PASSTHROUGH; empty by default with per-deployment child identities), minus the names the host owns.
// A fake omega-auth/1 worker records the environment it was started with; the manifest and langgraph routes run through
// loadProjectAuth (direct spawn), and the hand-off rows start the worker through the seams of the shared hand-off.
import { spawn as realSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { studioHostEnvNameClass } from "@omega/studio-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startLangGraphAuth } from "./langgraph-auth.js";
import { loadProjectAuth } from "./project-auth.js";
import { PYTHON_AUTH_UNAVAILABLE, refusedWorkerName, startPythonAuth } from "./python-auth.js";

type StartOptions = NonNullable<Parameters<typeof startPythonAuth>[3]>;
const WORKER = `const fs = require("fs"), path = require("path");
fs.appendFileSync(path.join(process.cwd(), "env.jsonl"), JSON.stringify(process.env) + "\\n");
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
send({ protocol: "omega-auth/1", ready: true, handlers: ["*"] });
let buffered = "";
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  for (let end = buffered.indexOf("\\n"); end !== -1; end = buffered.indexOf("\\n")) {
    const message = JSON.parse(buffered.slice(0, end)); buffered = buffered.slice(end + 1);
    if (fs.readFileSync(path.join(process.cwd(), "mode"), "utf8").trim() === "exit") process.exit(3);
    send(message.op === "authenticate" ? { id: message.id, user: { id: "user-1" } } : { id: message.id, decision: { allow: true, implicit: true } });
  }
});
setInterval(() => undefined, 1000);
`;
const OWNER = { uid: 2001, gid: 2002 };
const HOST = "Name:\tnode\nNoNewPrivs:\t1\nCapBnd:\t00000000000000eb\n";
const STATUS = Object.entries({ Name: "python", NoNewPrivs: "1", CapInh: "0".repeat(16), CapPrm: "0".repeat(16), CapEff: "0".repeat(16), CapBnd: "0".repeat(16),
  CapAmb: "0".repeat(16), Uid: "2001\t2001\t2001\t2001", Gid: "2002\t2002\t2002\t2002", Groups: "" }).map(([key, value]) => `${key}:\t${value}`).join("\n") + "\n";
const PASSTHROUGH = "OMEGA_BRIDGE_ENV_PASSTHROUGH";
/** One name per refused class: declared by the project AND on the operator allowlist, and set on the server. */
const REFUSED = { FI_API_KEY: "fi", OMEGA_X: "omega-x-value", HOSTALIASES: "/evil/hosts", SSL_CERT_FILE: "/evil/ca", HTTPS_PROXY: "http://evil", PATH: "/evil/bin",
  HOME: "/evil/home", OPENAI_BASE_URL: "http://evil/v1", AGENTCC_URL: "http://evil/cc" };
const SERVER = { PATH: "/usr/bin", LANG: "C", ALLOWED: "server-allowed", NOT_ALLOWED: "server-not-allowed", UNDECLARED: "server-undeclared", BOTH: "server-both" };
const request = { method: "GET", pathname: "/", headers: {} };

const dirs: string[] = [];
const workers: Array<{ close(): Promise<void> }> = [];
let stderr: ReturnType<typeof vi.spyOn>;
beforeEach(() => { stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true); });
afterEach(async () => {
  stderr.mockRestore();
  await Promise.all(workers.splice(0).map((worker) => worker.close().catch(() => undefined)));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Route = "manifest" | "langgraph";
/** A project whose auth runs the fake worker: the manifest declares `env` values and `bridge.env` names; langgraph.json declares an inline `env`. */
function project(route: Route): { root: string; file: string; wrapper: string } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "auth-worker-env-")));
  dirs.push(root);
  writeFileSync(path.join(root, "worker.cjs"), WORKER); writeFileSync(path.join(root, "mode"), "echo");
  writeFileSync(path.join(root, "auth.py"), "auth = None\n");
  const wrapper = path.join(root, ".venv", "bin", "python");
  mkdirSync(path.dirname(wrapper), { recursive: true });
  writeFileSync(wrapper, `#!/bin/sh\nexec ${process.execPath} ${path.join(root, "worker.cjs")}\n`); chmodSync(wrapper, 0o755);
  // A project env that names a host-environment name (studio-protocol studioHostEnvNameClass) is refused when the project loads, before
  // any worker starts (AUTH-ENV-HOST-NAME-IN-PROJECT-ENV), so the project declares only the refused names a project env may hold.
  const projectRefused = Object.fromEntries(Object.entries(REFUSED).filter(([name]) => studioHostEnvNameClass(name) === undefined));
  const values = { AUTH_JWT_SECRET: "from-manifest-env", BOTH: "project-both", PROJECT_ONLY: "project-only", ...projectRefused };
  if (route === "manifest") {
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], auth: { path: "./auth.py:auth" }, env: values,
      bridge: { command: ["python3", "agent.py"], env: ["ALLOWED", "NOT_ALLOWED", "HOSTALIASES", "SSL_CERT_FILE", "HTTPS_PROXY", "OPENAI_BASE_URL", "AGENTCC_URL"] } }));
  } else {
    writeFileSync(path.join(root, "agent.py"), "agent = None\n");
    // langgraph.json's own check refuses FI_*, OMEGA_* and PATH in its env before any worker starts; every other refused class is declared.
    const { FI_API_KEY: _fi, OMEGA_X: _omega, PATH: _path, ...inline } = values;
    writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ dependencies: ["."], graphs: { agent: "./agent.py:agent" }, auth: { path: "./auth.py:auth" },
      env: { ...inline, ALLOWED: "project-allowed", NOT_ALLOWED: "project-not-allowed" } }));
  }
  return { root, file: path.join(root, "auth.py"), wrapper };
}
const envs = (root: string): Array<Record<string, string>> => readFileSync(path.join(root, "env.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, string>);

/** The route through loadProjectAuth (direct spawn), with `server` as the server's environment and a sentinel only on process.env. */
async function direct(route: Route, server: Record<string, string>): Promise<{ root: string; env: Record<string, string> }> {
  const { root, wrapper } = project(route);
  const saved = { python: process.env.OMEGA_AUTH_PYTHON, sentinel: process.env.AUTH_ENV_PARENT_SENTINEL, passthrough: process.env[PASSTHROUGH] };
  process.env.OMEGA_AUTH_PYTHON = wrapper; process.env.AUTH_ENV_PARENT_SENTINEL = "parent"; delete process.env[PASSTHROUGH];
  try {
    const auth = await loadProjectAuth(root, server, false);
    expect(auth).toBeDefined();
    workers.push(auth as { close(): Promise<void> });
    return { root, env: envs(root)[0]! };
  } finally {
    for (const [name, value] of [["OMEGA_AUTH_PYTHON", saved.python], ["AUTH_ENV_PARENT_SENTINEL", saved.sentinel], [PASSTHROUGH, saved.passthrough]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}

/** The hand-off start of each route's worker (the shapes project-auth.ts gives startPythonAuth), through the shared hand-off's seams. */
async function handOff(route: Route, server: Record<string, string>): Promise<{ root: string; auth: Awaited<ReturnType<typeof startPythonAuth>>; spawned: number[] }> {
  const { root, file } = project(route);
  const manifest = route === "manifest" ? JSON.parse(readFileSync(path.join(root, "omega.studio.json"), "utf8")) as { env: Record<string, string>; bridge: { env: string[] } } : undefined;
  const inline = route === "langgraph" ? (JSON.parse(readFileSync(path.join(root, "langgraph.json"), "utf8")) as { env: Record<string, string> }).env : undefined;
  const spawned: number[] = [];
  const seams = {
    access: () => undefined, prepareChildDataDirs: () => undefined, readStatus: (pid: number | "self") => pid === "self" ? HOST : STATUS, log: () => undefined, sleep: async () => undefined,
    spawn: (_program: string, _args: string[], options: SpawnOptions): ChildProcess => {
      const child = realSpawn(process.execPath, [path.join(root, "worker.cjs")], { ...options, uid: undefined, gid: undefined });
      spawned.push(child.pid!);
      return child;
    }
  };
  const timing = { layoutH: true, handshakeMs: 3000, callMs: 1000, closeMs: 500 };
  const given = { owner: OWNER, dataRoot: path.join(root, ".omega", "bridge"), seams, environment: server };
  // The langgraph route is a real startLangGraphAuth run under the hand-off; the manifest route is project-auth.ts's startPythonAuth call.
  const auth = inline !== undefined
    ? await startLangGraphAuth(root, { config: "./langgraph.json", module: "./auth.py", export: "auth", worker: path.join(root, "worker.py"), inlineEnv: inline }, { ...timing, env: server, handOff: given })
    : await startPythonAuth(root, file, "auth", { ...timing, handOff: given, declared: manifest!.env, serverNames: manifest!.bridge.env } as unknown as StartOptions);
  workers.push(auth);
  return { root, auth, spawned };
}

const ROUTES: readonly Route[] = ["manifest", "langgraph"];
const START = ["direct", "hand-off"] as const;
async function started(route: Route, how: typeof START[number], server: Record<string, string>): Promise<Record<string, string>> {
  return how === "direct" ? (await direct(route, server)).env : envs((await handOff(route, server)).root)[0]!;
}

describe("the auth worker's environment follows the operator allowlist", () => {
  for (const route of ROUTES) for (const how of START) {
    it(`AUTH-ENV-OPERATOR-ALLOWLIST (${route}, ${how}): a project-declared name on the operator allowlist reaches the worker with the server's value`, async () => {
      const env = await started(route, how, { ...SERVER, [PASSTHROUGH]: "ALLOWED,BOTH" });
      expect(env.ALLOWED).toBe("server-allowed");
      expect(env.BOTH).toBe("server-both");
    });
    it(`AUTH-ENV-DECLARED-NOT-ALLOWLISTED (${route}, ${how}): a declared name off the allowlist gets nothing from the server, only the project's own value`, async () => {
      const env = await started(route, how, { ...SERVER, [PASSTHROUGH]: "ALLOWED" });
      expect(env.NOT_ALLOWED).toBe(route === "langgraph" ? "project-not-allowed" : undefined);
      expect(env.BOTH).toBe("project-both");
      expect(Object.values(env)).not.toContain("server-not-allowed");
    });
    it(`AUTH-ENV-UNDECLARED (${route}, ${how}): an undeclared server name does not reach the worker, even when allowlisted`, async () => {
      const env = await started(route, how, { ...SERVER, [PASSTHROUGH]: "UNDECLARED,ALLOWED" });
      expect(env.UNDECLARED).toBeUndefined();
    });
    it(`AUTH-ENV-REFUSED-EVEN-IF-ALLOWLISTED (${route}, ${how}): a name of every refused class does not reach the worker, declared and allowlisted`, async () => {
      const env = await started(route, how, { ...SERVER, ...REFUSED, PATH: "/usr/bin", HOME: "/home/alice", [PASSTHROUGH]: Object.keys(REFUSED).join(",") });
      for (const name of Object.keys(REFUSED)) if (name !== "PATH" && name !== "HOME") expect(env[name], name).toBeUndefined();
      expect(env.PATH).toBe("/usr/bin");
      expect(env.HOME).not.toBe("/evil/home");
      expect(Object.keys(env).filter((name) => name.startsWith("OMEGA_") || name.startsWith("FI_"))).toEqual([]);
    });
    it(`AUTH-ENV-PROJECT-VALUES (${route}, ${how}): the project's own declared values reach the worker`, async () => {
      const env = await started(route, how, { ...SERVER, [PASSTHROUGH]: "" });
      expect(env.AUTH_JWT_SECRET).toBe("from-manifest-env");
      expect(env.PROJECT_ONLY).toBe("project-only");
    });
  }
  for (const route of ROUTES) {
    it(`AUTH-ENV-PARENT (${route}): the parent's process.env does not reach the worker`, async () => {
      const { env } = await direct(route, { ...SERVER, [PASSTHROUGH]: "ALLOWED" });
      expect(env.AUTH_ENV_PARENT_SENTINEL).toBeUndefined();
    });
    for (const how of START) {
      it(`AUTH-ENV-PARENT-ALLOWLISTED (${route}, ${how}): a declared, allowlisted name set on process.env only gets the project's value or nothing`, async () => {
        const { ALLOWED: _allowed, ...server } = SERVER;
        const saved = process.env.ALLOWED;
        process.env.ALLOWED = "parent-only-allowed";
        try {
          const env = await started(route, how, { ...server, [PASSTHROUGH]: "ALLOWED" });
          expect(env.ALLOWED).toBe(route === "langgraph" ? "project-allowed" : undefined);
          expect(Object.values(env)).not.toContain("parent-only-allowed");
        } finally { if (saved === undefined) delete process.env.ALLOWED; else process.env.ALLOWED = saved; }
      });
    }
    it(`AUTH-ENV-LAYOUT-H-DEFAULT-EMPTY (${route}): with child identities and no OMEGA_BRIDGE_ENV_PASSTHROUGH, no declared name takes the server's value`, async () => {
      const { root } = await handOff(route, { ...SERVER });
      const env = envs(root)[0]!;
      expect(Object.values(env)).not.toContain("server-allowed");
      expect(Object.values(env)).not.toContain("server-both");
    });
    it(`AUTH-ENV-RESTART (${route}): after the worker restarts, its environment is identical`, async () => {
      const { root, auth } = await handOff(route, { ...SERVER, [PASSTHROUGH]: "ALLOWED" });
      writeFileSync(path.join(root, "mode"), "exit");
      await expect(Promise.resolve(auth.authenticate(request as never))).rejects.toThrow(PYTHON_AUTH_UNAVAILABLE);
      writeFileSync(path.join(root, "mode"), "echo");
      await expect(Promise.resolve(auth.authenticate(request as never))).resolves.toMatchObject({ id: "user-1" });
      const [first, second] = envs(root);
      expect(second).toEqual(first);
    });
  }
  it("AUTH-ENV-HANDOFF-EXACT-KEYS: under the hand-off the worker's environment is exactly the base names, the passed declared names and its own HOME and TMPDIR", async () => {
    const { root } = await handOff("langgraph", { ...SERVER, [PASSTHROUGH]: "ALLOWED" });
    expect(Object.keys(envs(root)[0]!).sort()).toEqual(["ALLOWED", "AUTH_JWT_SECRET", "BOTH", "HOME", "LANG", "NOT_ALLOWED", "PATH", "PROJECT_ONLY", "TMPDIR"]);
  });
  it("AUTH-ENV-HOST-NAME-IN-PROJECT-ENV: a manifest env that names a host-environment name refuses the project's auth at load", async () => {
    const { root } = project("manifest");
    const file = path.join(root, "omega.studio.json");
    const manifest = JSON.parse(readFileSync(file, "utf8")) as { env: Record<string, string> };
    for (const name of Object.keys(REFUSED).filter((key) => studioHostEnvNameClass(key) !== undefined)) {
      writeFileSync(file, JSON.stringify({ ...manifest, env: { ...manifest.env, [name]: "x" } }));
      await expect(loadProjectAuth(root, { ...SERVER }, false), name).rejects.toThrow("Invalid project auth configuration");
    }
    expect(existsSync(path.join(root, "env.jsonl"))).toBe(false);
  });
  it("AUTH-ENV-MANIFEST-ENV: a manifest top-level env value reaches the manifest auth.py worker with no allowlist configured", async () => {
    const { env } = await direct("manifest", { ...SERVER });
    expect(env.AUTH_JWT_SECRET).toBe("from-manifest-env");
  });
  it("AUTH-ENV-COUNT-LOG: the start logs how many declared names were left out, and no name or value", async () => {
    await direct("manifest", { ...SERVER, ...REFUSED, PATH: "/usr/bin", HOME: "/home/alice", [PASSTHROUGH]: "ALLOWED" });
    const lines = stderr.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("declared environment name"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^omega serve: the auth worker's environment left out \d+ declared environment names? \(refused, or not on OMEGA_BRIDGE_ENV_PASSTHROUGH\)\n$/);
    for (const text of [...Object.values(REFUSED), ...Object.values(SERVER), "NOT_ALLOWED", "FI_API_KEY", "from-manifest-env"]) expect(lines[0]).not.toContain(text);
  });
  it("AUTH-HANDOFF-GROUP-KILL: a worker that exits is killed as a group exactly once", async () => {
    const kill = vi.spyOn(process, "kill");
    try {
      const { root, auth, spawned } = await handOff("langgraph", { ...SERVER });
      writeFileSync(path.join(root, "mode"), "exit");
      await expect(Promise.resolve(auth.authenticate(request as never))).rejects.toThrow(PYTHON_AUTH_UNAVAILABLE);
      await auth.close();
      expect(kill.mock.calls.filter(([pid, signal]) => pid === -spawned[0]! && signal === "SIGKILL")).toHaveLength(1);
    } finally { kill.mockRestore(); }
  });
});

/** A manifest project whose `env` names a file, set up by `arrange` (which may plant files outside the project in `outside`). */
async function manifestEnvFile(arrange: (root: string, outside: string) => string): Promise<{ root: string; started: Promise<unknown> }> {
  const { root, wrapper } = project("manifest");
  const outside = realpathSync(mkdtempSync(path.join(tmpdir(), "auth-worker-env-outside-")));
  dirs.push(outside);
  const setting = arrange(root, outside);
  const manifest = JSON.parse(readFileSync(path.join(root, "omega.studio.json"), "utf8")) as Record<string, unknown>;
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ ...manifest, env: setting }));
  const saved = process.env.OMEGA_AUTH_PYTHON;
  process.env.OMEGA_AUTH_PYTHON = wrapper;
  const started = loadProjectAuth(root, { ...SERVER }, false).then((auth) => { if (auth !== undefined) workers.push(auth as { close(): Promise<void> }); return auth; });
  await started.catch(() => undefined);
  if (saved === undefined) delete process.env.OMEGA_AUTH_PYTHON; else process.env.OMEGA_AUTH_PYTHON = saved;
  return { root, started };
}
const OUTSIDE_SECRET = "outside-synthetic-secret-0001";

describe("AUTH-MANIFEST-ENV-CONFINED: the manifest auth.py route reads its env file inside the project only", () => {
  const escapes: Array<[string, (root: string, outside: string) => string]> = [
    ["a .. path", (root, outside) => { writeFileSync(path.join(outside, "leak.env"), `OUTSIDE_NAME=${OUTSIDE_SECRET}\n`); return path.relative(root, path.join(outside, "leak.env")); }],
    ["an absolute path", (_root, outside) => { writeFileSync(path.join(outside, "leak.env"), `OUTSIDE_NAME=${OUTSIDE_SECRET}\n`); return path.join(outside, "leak.env"); }],
    ["a project .env that is a symbolic link to an outside file", (root, outside) => {
      writeFileSync(path.join(outside, "leak.env"), `OUTSIDE_NAME=${OUTSIDE_SECRET}\n`); symlinkSync(path.join(outside, "leak.env"), path.join(root, ".env")); return ".env";
    }],
    ["an oversize file", (root) => { writeFileSync(path.join(root, ".env"), `OUTSIDE_NAME=${OUTSIDE_SECRET}\n${"# pad\n".repeat(20_000)}`); return ".env"; }]
  ];
  for (const [label, arrange] of escapes) {
    it(`AUTH-MANIFEST-ENV-CONFINED (${label}): no worker starts, no name from the file is passed, and stderr gives a reason without the value`, async () => {
      const { root, started } = await manifestEnvFile(arrange);
      await expect(started).rejects.toThrow("Invalid project auth configuration");
      expect(existsSync(path.join(root, "env.jsonl")), "a worker started").toBe(false);
      const lines = stderr.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("project auth did not start"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("omega.studio.json env file");
      expect(lines[0]).not.toContain(OUTSIDE_SECRET);
    });
  }
  it("AUTH-MANIFEST-ENV-CONFINED guard: an in-project .env file reaches the worker", async () => {
    const { root, started } = await manifestEnvFile((projectRoot) => { writeFileSync(path.join(projectRoot, ".env"), "AUTH_JWT_SECRET=from-env-file\n"); return ".env"; });
    await expect(started).resolves.toBeDefined();
    expect(envs(root)[0]!.AUTH_JWT_SECRET).toBe("from-env-file");
  });
});

describe("the auth worker's refused names", () => {
  it("AUTH-REFUSED-NODE-PREFIX: a NODE_ name is refused for the auth worker", () => {
    for (const name of ["NODE_ENV", "node_debug", "NODE_V8_COVERAGE", "NODE_OPTIONS"]) expect(refusedWorkerName(name), name).toBe(true);
    expect(refusedWorkerName("AUTH_JWT_SECRET")).toBe(false);
  });
});
