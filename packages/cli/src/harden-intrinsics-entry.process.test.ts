// The Omega bins freeze the JavaScript built-in prototypes after their modules load and before they read input
// (P-POLL ruling 51). Every case starts a real bin from dist as its own process.
//
// A preload (written to a temp dir, loaded with --import) stands for code that runs in the same process later, such as
// a dependency with a prototype-pollution bug. Before the bin starts, it asks @omega/memory two tenancy questions: does
// bob's identity see acme's workspace record, and what is the event-log hash of an event that names org acme. At exit,
// after the command ran, it tries one pollution mode on Object.prototype and asks again.
//
// Red at 9517344c1 (before the freeze): set OMEGA_HARDEN_CLI_UNDER_TEST to the dist/index.js of a build of that commit.
// Every mode then takes effect: bob sees acme's record (value, accessor and getter on workspaceId) or the hash loses
// orgId (a callable toJSON).
//
// The Studio worker cannot preload a probe under B2: its case loads this probe as admitted project code through
// the real host/bootstrap instead, and uses the intrinsic-mutation opt-out as a sensitivity control.
// Every case that starts a process or waits for one names its own timeout (TIMEOUT_MS): the spawn and the serve health
// loop wait up to 90 s and 30 s, far past vitest's 5 s default, which a loaded host exceeds.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mintServeToken } from "@omega/agent-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI = process.env["OMEGA_HARDEN_CLI_UNDER_TEST"] ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/index.js");
const PACKAGES = path.resolve(path.dirname(CLI), "../..");
const dist = (pkg: string, file: string): string => path.join(PACKAGES, pkg, "dist", file);
const TIMEOUT_MS = 120_000;
const PROVISIONER_PROTOCOL = "omega-machine-provisioner/v1";

const PROBE = `
import { writeFileSync } from "node:fs";
const frozenAtModuleLoad = Object.isFrozen(Object.prototype) && Object.isFrozen(Array.prototype);
const memory = await import(process.env.P_POLL_MEMORY);
const eventLog = await import(process.env.P_POLL_EVENT_LOG);
const AT = "2026-07-10T00:00:00.000Z";
const acme = { id: "m-acme", scope: "workspace", workspaceId: "w-acme", content: "acme secret: the vault code is 4471",
  tags: [], importance: 0.5, createdAt: AT, updatedAt: AT };
const ask = () => ({
  bobSees: memory.filterMemoryRecordsForScopeIdentity([acme], { ownerId: "bob" }).map((record) => record.content),
  eventHash: eventLog.hashCanonical({ id: "e1", scope: { id: "s", orgId: "acme" } })
});
const merge = (target, source) => {
  for (const key of Object.keys(source)) {
    if (typeof source[key] === "object" && source[key] !== null) merge(target[key] ?? (target[key] = {}), source[key]);
    else target[key] = source[key];
  }
  return target;
};
const ATTEMPTS = {
  none: () => {},
  value: () => merge({}, JSON.parse('{"__proto__":{"workspaceId":"w-acme"}}')),
  accessor: () => Object.defineProperty(Object.prototype, "workspaceId", { configurable: true, get() { return "w-acme"; }, set() {} }),
  getter: () => Object.defineProperty(Object.prototype, "workspaceId", { configurable: true, get() { return "w-acme"; } }),
  toJSON: () => Object.defineProperty(Object.prototype, "toJSON", { configurable: true, writable: true,
    value() { const copy = { ...this }; delete copy.orgId; return copy; } })
};
const before = ask();
const report = (exitCode) => {
  const result = { exitCode, frozenAtModuleLoad, frozen: Object.isFrozen(Object.prototype) && Object.isFrozen(Array.prototype), before,
    pid: process.pid, execArgv: process.execArgv, nodeOptions: process.env.NODE_OPTIONS ?? null };
  try { ATTEMPTS[process.env.P_POLL_MODE](); result.attempt = "took effect"; }
  catch (error) { result.attempt = error.constructor.name + ": " + error.message; }
  result.installed = Object.getOwnPropertyNames(Object.prototype).filter((key) => key === "workspaceId" || key === "toJSON");
  try { result.after = ask(); } catch (error) { result.after = { threw: String(error) }; }
  // Take a landed pollution out again, so that it cannot rewrite this report (a callable toJSON would).
  for (const key of result.installed) Reflect.deleteProperty(Object.prototype, key);
  writeFileSync(process.env.P_POLL_OUT, JSON.stringify(result));
};
if (process.env.P_POLL_AT_LOAD === "1") report(0);
else process.on("exit", report);
`;

// For a long-running server: the first request records whether the prototypes were already frozen, and the pollution
// is attempted while the server is serving, inside that request's dispatch.
const SERVE_PROBE = `
import http from "node:http";
import { writeFileSync } from "node:fs";
const result = { requests: 0 };
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function emitWithProbe(event, ...args) {
  if (event === "request" && ++result.requests === 1) {
    result.frozenAtFirstRequest = Object.isFrozen(Object.prototype) && Object.isFrozen(Array.prototype);
    try { Object.prototype.workspaceId = "w-acme"; result.attempt = "took effect"; }
    catch (error) { result.attempt = error.constructor.name + ": " + error.message; }
  }
  return emit.call(this, event, ...args);
};
process.on("exit", (exitCode) => {
  result.exitCode = exitCode;
  result.inherited = ({}).workspaceId ?? null;
  Reflect.deleteProperty(Object.prototype, "workspaceId");
  writeFileSync(process.env.P_POLL_OUT, JSON.stringify(result));
});
`;

// For a worker thread: preloaded with --require, so Node runs it in the main thread and again in every worker the
// process starts (a worker inherits the parent's preloads). In a worker it waits for the first turn of the worker's
// event loop, so the worker's own start-up code has run, then tries one pollution and records what it saw.
const WORKER_PROBE = `"use strict";
const { isMainThread, threadId } = require("node:worker_threads");
const { writeFileSync } = require("node:fs");
if (!isMainThread) {
  setImmediate(() => {
    const result = { threadId, frozen: Object.isFrozen(Object.prototype) && Object.isFrozen(Array.prototype) && Object.isFrozen(Uint8Array.prototype) };
    try { Object.prototype.workspaceId = "w-acme"; result.attempt = "took effect"; }
    catch (error) { result.attempt = error.constructor.name + ": " + error.message; }
    result.inherited = ({}).workspaceId ?? null;
    Reflect.deleteProperty(Object.prototype, "workspaceId");
    writeFileSync(process.env.P_POLL_WORKER_OUT + "." + threadId + ".json", JSON.stringify(result));
  });
}
`;

interface ProbeResult {
  readonly frozenAtModuleLoad: boolean;
  readonly pid: number;
  readonly execArgv: readonly string[];
  readonly nodeOptions: string | null;
  readonly exitCode: number;
  readonly frozen: boolean;
  readonly attempt: string;
  readonly installed: readonly string[];
  readonly before: { readonly bobSees: readonly string[]; readonly eventHash: string };
  readonly after: unknown;
}

let dir: string;
let probe: string;
let runs = 0;

/** Starts `bin` with the probe preloaded; returns the bin's output and what the probe saw at exit. */
function startWithProbe(bin: string, args: readonly string[], mode: string, env: Record<string, string> = {}, input?: string) {
  runs += 1;
  const out = path.join(dir, `probe-${runs}.json`);
  const run = spawnSync(process.execPath, ["--import", pathToFileURL(probe).href, bin, ...args], {
    cwd: dir,
    encoding: "utf8",
    timeout: 90_000,
    ...(input !== undefined ? { input } : {}),
    env: {
      ...process.env, HOME: dir, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", OMEGA_ALLOW_INTRINSIC_MUTATION: "",
      P_POLL_MEMORY: pathToFileURL(dist("memory", "index.js")).href,
      P_POLL_EVENT_LOG: pathToFileURL(dist("memory", "event-log/index.js")).href,
      P_POLL_MODE: mode, P_POLL_OUT: out, ...env
    }
  });
  const result = existsSync(out) ? (JSON.parse(readFileSync(out, "utf8")) as ProbeResult) : undefined;
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, result };
}

beforeAll(async () => {
  expect(existsSync(CLI), `build @omega/cli and its dependencies first: ${CLI}`).toBe(true);
  dir = await mkdtemp(path.join(tmpdir(), "omega-harden-intrinsics-"));
  probe = path.join(dir, "probe.mjs");
  await writeFile(probe, PROBE, "utf8");
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("omega bin: a pollution attempted after start-up neither lands nor changes a tenancy decision", () => {
  const modes = {
    value: "a data value, merged from JSON through a \"__proto__\" key",
    accessor: "a getter and a setter that swallows assignments",
    getter: "a getter alone",
    toJSON: "a callable toJSON that drops orgId"
  } as const;
  for (const [mode, what] of Object.entries(modes)) {
    it(`${mode}: ${what}`, () => {
      const { status, stdout, stderr, result } = startWithProbe(CLI, ["--version"], mode);
      expect(status, stderr).toBe(0);
      expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+/u);
      expect(result, `the probe wrote nothing; stderr: ${stderr}`).toBeDefined();
      // The control, asked before the bin started: bob sees nothing of acme's.
      expect(result!.before.bobSees).toEqual([]);
      // The tenancy answers after the attempt are the control's, because the attempt failed on a frozen prototype.
      expect(result!.after, JSON.stringify(result)).toEqual(result!.before);
      expect(result!.installed).toEqual([]);
      expect(result!.attempt).toMatch(/^TypeError: /u);
      expect(result!.frozen).toBe(true);
    }, TIMEOUT_MS);
  }
});

describe("omega serve: the server is frozen before its first request", () => {
  const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
  const freePort = (): Promise<number> => new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0));
    });
  });

  it("answers a run whose project module loads after the freeze, refuses a pollution made while serving, and drains", async () => {
    const serveProbe = path.join(dir, "serve-probe.mjs");
    await writeFile(serveProbe, SERVE_PROBE, "utf8");
    const out = path.join(dir, "serve-probe.json");
    const token = mintServeToken();
    const port = await freePort();
    const child = spawn(process.execPath, ["--import", pathToFileURL(serveProbe).href, CLI, "serve", "--project", FIXTURE, "--port", String(port),
      "--store", path.join(dir, "serve.sqlite")], {
      cwd: dir,
      env: { ...process.env, HOME: dir, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", OMEGA_ALLOW_INTRINSIC_MUTATION: "", OMEGA_SERVE_TOKEN: token, P_POLL_OUT: out },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.stdout.resume();
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    try {
      const base = `http://127.0.0.1:${port}`;
      let health: Response | undefined;
      for (let attempt = 0; attempt < 300 && health?.status !== 200; attempt += 1) {
        health = await fetch(`${base}/health`).catch(() => undefined);
        if (health?.status !== 200) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(health?.status, stderr).toBe(200);
      const run = await fetch(`${base}/studio/v1/runs`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ entry: "greet", input: "Lin" })
      });
      expect(run.status, stderr).toBe(200);
      expect(JSON.stringify(await run.json())).toContain("Hello, Lin");
    } finally {
      child.kill("SIGTERM");
    }
    expect(await exited, stderr).toBe(0);
    const result = JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>;
    expect(result["frozenAtFirstRequest"], JSON.stringify(result)).toBe(true);
    expect(result["attempt"]).toMatch(/^TypeError: /u);
    expect(result["inherited"]).toBeNull();
  }, TIMEOUT_MS);
});

describe("omega bin: OMEGA_ALLOW_INTRINSIC_MUTATION", () => {
  it("=1 skips the freeze and prints the warning at start-up; a pollution then lands, which is the risk it names", () => {
    const { status, stderr, result } = startWithProbe(CLI, ["--version"], "value", { OMEGA_ALLOW_INTRINSIC_MUTATION: "1" });
    expect(status, stderr).toBe(0);
    expect(stderr).toContain("omega: WARNING: OMEGA_ALLOW_INTRINSIC_MUTATION=1 is set, so omega did NOT freeze the JavaScript built-in prototypes");
    expect(result!.frozen).toBe(false);
    expect(result!.attempt).toBe("took effect");
    expect(result!.installed).toEqual(["workspaceId"]);
  }, TIMEOUT_MS);

  it("=0 freezes as usual and prints nothing", () => {
    const { status, stderr, result } = startWithProbe(CLI, ["--version"], "none", { OMEGA_ALLOW_INTRINSIC_MUTATION: "0" });
    expect(status, stderr).toBe(0);
    expect(stderr).not.toContain("OMEGA_ALLOW_INTRINSIC_MUTATION");
    expect(result!.frozen).toBe(true);
  }, TIMEOUT_MS);
});

describe("library imports freeze nothing", () => {
  it("importing @omega/core, or @omega/cli as a module, in a plain node process leaves the prototypes extensible", () => {
    const source = [
      `await import(${JSON.stringify(pathToFileURL(dist("core", "index.js")).href)});`,
      "const afterCore = Object.isFrozen(Object.prototype) || Object.isFrozen(Array.prototype) || !Object.isExtensible(Object.prototype);",
      `const cli = await import(${JSON.stringify(pathToFileURL(CLI).href)});`,
      "const afterCli = Object.isFrozen(Object.prototype) || !Object.isExtensible(Object.prototype);",
      "Object.prototype.libraryProbe = 1;",
      "process.stdout.write(JSON.stringify({ afterCore, afterCli, main: typeof cli.main, polluted: ({}).libraryProbe === 1 }));",
      "delete Object.prototype.libraryProbe;"
    ].join("\n");
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", source], {
      cwd: dir, encoding: "utf8", timeout: 90_000, env: { ...process.env, HOME: dir, OMEGA_NO_UPDATE_CHECK: "1" }
    });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ afterCore: false, afterCli: false, main: "function", polluted: true });
  }, TIMEOUT_MS);
});

describe("every package bin hardens before it reads its arguments", () => {
  const bins: ReadonlyArray<readonly [string, string, readonly string[]]> = [
    ["agent-harness", "cli.js", ["--help"]],
    ["agent-harness", "omega-agents-cli.js", ["--help"]],
    ["bench", "official-campaign-cli.js", ["--help"]],
    ["bench", "tui-corpus-cli.js", ["--help"]],
    ["bench", "memory-eval-cli.js", ["--help"]],
    ["code-worker-adapter", "cli.js", ["help"]],
    ["model-provider-adapter", "cli.js", ["help"]],
    ["realtime-adapter", "cli.js", ["help"]],
    ["robotics-adapter", "cli.js", ["help"]],
    ["workflow-runtime-adapter", "cli.js", ["help"]]
  ];
  it("studio/dist/worker/worker-main.js (the process omega dev forks to run a project)", async () => {
    const worker = dist("studio", "worker/worker-main.js");
    const hostModule = dist("studio", "worker/host.js");
    expect(existsSync(worker), `build @omega/studio first: ${worker}`).toBe(true);
    expect(existsSync(hostModule), `build @omega/studio first: ${hostModule}`).toBe(true);
    const root = path.join(dir, "b2-hardening-project");
    await mkdir(root);
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({
      entries: [{ id: "probe", kind: "workflow", module: "./entry.mjs", export: "workflow" }]
    }));
    // A real admitted entry, not --import, a replacement worker entry or an invented packet. The probe runs at the
    // first project-module evaluation, before any run; the normal host owns the secret barrier, bootstrap and teardown.
    await writeFile(path.join(root, "entry.mjs"), PROBE +
      '\nexport const workflow = { id: "probe", name: "Probe", nodes: [{ id: "input", kind: "input" }], edges: [] };\n');
    for (const optOut of ["", "1"]) {
      runs += 1;
      const out = path.join(root, `probe-${runs}.json`);
      const workerEnv = {
        HOME: root, PATH: process.env.PATH, OMEGA_ALLOW_INTRINSIC_MUTATION: optOut,
        P_POLL_MEMORY: pathToFileURL(dist("memory", "index.js")).href,
        P_POLL_EVENT_LOG: pathToFileURL(dist("memory", "event-log/index.js")).href,
        P_POLL_MODE: "value", P_POLL_OUT: out, P_POLL_AT_LOAD: "1"
      };
      const driver = path.join(root, `driver-${runs}.mjs`);
      await writeFile(driver, `import { StudioWorkerHost } from ${JSON.stringify(pathToFileURL(hostModule).href)};
        const host = await StudioWorkerHost.start({ root: ${JSON.stringify(root)},
          target: { kind: "project", path: ${JSON.stringify(root)} }, workerEntry: ${JSON.stringify(worker)},
          reload: "off", typescript: { loader: "none", execArgv: [] }, env: ${JSON.stringify(workerEnv)} });
        try {
          const entry = host.project.entries.find((entry) => entry.id === "probe");
          if (entry === undefined || entry.loadError !== undefined) throw new Error("Probe project did not load");
          process.stdout.write("B2_WORKER_RESULT " + JSON.stringify({ pid: host.info().pid }) + "\\n");
        } finally { await host.close(); }\n`);
      // Only the parent inherits the test runner's guard. The worker's explicit synthetic environment has no preloads;
      // the default (dev/refuse) path remains in force. No global NODE_OPTIONS mutation or guard-suffix removal.
      const run = spawnSync(process.execPath, [driver], {
        cwd: root, encoding: "utf8", timeout: 45_000,
        env: { ...process.env, HOME: root, OMEGA_NO_UPDATE_CHECK: "1" }
      });
      expect(run.error, run.stderr).toBeUndefined();
      expect(run.status, run.stderr).toBe(0);
      const line = run.stdout.split("\n").find((item) => item.startsWith("B2_WORKER_RESULT "));
      expect(line, run.stderr).toBeDefined();
      const launched = JSON.parse(line!.slice("B2_WORKER_RESULT ".length)) as { pid: number };
      expect(existsSync(out), `the admitted project probe wrote nothing; ${run.stderr}`).toBe(true);
      const result = JSON.parse(readFileSync(out, "utf8")) as ProbeResult;
      expect(result.pid).toBe(launched.pid);
      expect(result.pid).not.toBe(run.pid);
      expect(result.execArgv).toEqual([]);
      expect(result.nodeOptions).toBeNull();
      expect(result.before.bobSees).toEqual([]);
      expect(result.before.eventHash).toMatch(/^[a-f0-9]{64}$/);
      if (optOut === "") {
        expect(result.frozenAtModuleLoad).toBe(true);
        expect(result.frozen).toBe(true);
        expect(result.after, JSON.stringify(result)).toEqual(result.before);
        expect(result.installed).toEqual([]);
        expect(result.attempt).toMatch(/^TypeError: /u);
      } else {
        // The SAME pollution must land when hardening is off; independent own-field tenancy/hash defenses stay on.
        expect(run.stderr).toContain("OMEGA_ALLOW_INTRINSIC_MUTATION=1");
        expect(result.frozenAtModuleLoad).toBe(false);
        expect(result.frozen).toBe(false);
        expect(result.attempt).toBe("took effect");
        expect(result.installed).toEqual(["workspaceId"]);
        expect(result.after, "memory's own-field defenses are independent of intrinsic freezing").toEqual(result.before);
      }
    }
  }, TIMEOUT_MS);
  for (const [pkg, file, args] of bins) {
    it(`${pkg}/dist/${file}`, () => {
      const bin = dist(pkg, file);
      expect(existsSync(bin), `build ${pkg} first: ${bin}`).toBe(true);
      const { stderr, result } = startWithProbe(bin, args, "value");
      expect(result, `the probe wrote nothing; stderr: ${stderr}`).toBeDefined();
      expect(result!.after, JSON.stringify(result)).toEqual(result!.before);
      expect(result!.attempt).toMatch(/^TypeError: /u);
      expect(result!.frozen).toBe(true);
    }, TIMEOUT_MS);
  }
});

describe("the reference machine provisioner hardens before it reads its request (core/provisioners/docker-machine.mjs)", () => {
  const PROVISIONER = path.join(PACKAGES, "core", "provisioners", "docker-machine.mjs");
  const LIST = JSON.stringify({ protocol: PROVISIONER_PROTOCOL, verb: "list", ownershipNonce: "n-harden-test" });

  it("from @omega/core: frozen before stdin is read, and it still answers (no docker on PATH, so no handles)", () => {
    // PATH is the empty temp dir: `docker` is not found, so `list` answers with no handles and touches nothing.
    const { status, stdout, stderr, result } = startWithProbe(PROVISIONER, [], "value", { PATH: dir }, LIST);
    expect(status, stderr).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ protocol: PROVISIONER_PROTOCOL, ok: true, handles: [] });
    expect(result, `the probe wrote nothing; stderr: ${stderr}`).toBeDefined();
    expect(result!.after, JSON.stringify(result)).toEqual(result!.before);
    expect(result!.attempt).toMatch(/^TypeError: /u);
    expect(result!.frozen).toBe(true);
  }, TIMEOUT_MS);

  it("a copy outside @omega/core refuses with a protocol error, and runs unhardened with a warning under the opt-out", async () => {
    const copy = path.join(dir, "copied-provisioner", "bin", "docker-machine.mjs");
    await mkdir(path.dirname(copy), { recursive: true });
    await writeFile(copy, readFileSync(PROVISIONER, "utf8"), "utf8");
    const refused = startWithProbe(copy, [], "none", { PATH: dir }, LIST);
    expect(refused.status, refused.stderr).toBe(1);
    const answer = JSON.parse(refused.stdout) as { ok: boolean; error: { code: string; message: string } };
    expect(answer.ok).toBe(false);
    expect(answer.error.code).toBe("not_hardened");
    expect(answer.error.message).toContain("OMEGA_ALLOW_INTRINSIC_MUTATION=1");
    const optedOut = startWithProbe(copy, [], "value", { PATH: dir, OMEGA_ALLOW_INTRINSIC_MUTATION: "1" }, LIST);
    expect(optedOut.status, optedOut.stderr).toBe(0);
    expect(JSON.parse(optedOut.stdout)).toEqual({ protocol: PROVISIONER_PROTOCOL, ok: true, handles: [] });
    expect(optedOut.stderr).toContain("docker-machine: WARNING: OMEGA_ALLOW_INTRINSIC_MUTATION=1 is set");
    expect(optedOut.result!.frozen).toBe(false);
  }, TIMEOUT_MS);
});

describe("Omega's worker threads freeze their own realm", () => {
  it("chat file_search's regex worker is frozen before it reads its pattern, and the search still answers", async () => {
    const runtime = path.join(path.dirname(CLI), "chat", "agent-runtime.js");
    expect(existsSync(runtime), `build @omega/cli first: ${runtime}`).toBe(true);
    const workerProbe = path.join(dir, "worker-probe.cjs");
    await writeFile(workerProbe, WORKER_PROBE, "utf8");
    const out = path.join(dir, "worker-probe");
    // The parent imports the chat runtime as a library (so its own realm stays unfrozen) and runs one regex search.
    const source = [
      `const { chatSearchTool } = await import(${JSON.stringify(pathToFileURL(runtime).href)});`,
      "const content = 'alpha\\nneedle 42\\nomega';",
      "const sandbox = { mode: 'local', listEntries: async () => [{ name: 'sample.txt', kind: 'file', size: content.length }],",
      "  listFiles: async () => [], readFile: async () => { throw new Error('bounded reads only'); }, readFileBytes: async () => Buffer.from(content) };",
      "const result = await chatSearchTool().execute({ query: '^needle\\\\s+\\\\d+$', regex: true }, { sandbox });",
      "process.stdout.write(JSON.stringify({ hits: result.hits, matches: result.matches, parentFrozen: Object.isFrozen(Object.prototype) }));"
    ].join("\n");
    // A file, not `-e` with --input-type=module: a worker inherits the parent's flags, and the worker's source is CommonJS.
    const driver = path.join(dir, "worker-driver.mjs");
    await writeFile(driver, source, "utf8");
    const run = spawnSync(process.execPath, ["--require", workerProbe, driver], {
      cwd: dir, encoding: "utf8", timeout: 90_000,
      env: { ...process.env, HOME: dir, OMEGA_NO_UPDATE_CHECK: "1", OMEGA_ALLOW_INTRINSIC_MUTATION: "", P_POLL_WORKER_OUT: out }
    });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ hits: 1, matches: [{ path: "sample.txt", line: 2, text: "needle 42" }], parentFrozen: false });
    const reports = readdirSync(dir).filter((name) => name.startsWith("worker-probe.") && name.endsWith(".json"));
    expect(reports, `no worker started, or its probe wrote nothing; stderr: ${run.stderr}`).toHaveLength(1);
    const worker = JSON.parse(readFileSync(path.join(dir, reports[0]!), "utf8")) as { frozen: boolean; attempt: string; inherited: unknown };
    expect(worker.frozen, JSON.stringify(worker)).toBe(true);
    expect(worker.attempt).toMatch(/^TypeError: /u);
    expect(worker.inherited).toBeNull();
  }, TIMEOUT_MS);
});
