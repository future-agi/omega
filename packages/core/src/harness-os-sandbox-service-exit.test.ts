import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandboxProvider } from "./index.js";

// Lead rulings 369 Q-4 and 420 (R1-CORE-SANDBOX-RECONCILE): the harness OS's LocalSandboxProvider stops its services and
// their process groups when the process that started them ends (exit, SIGINT, SIGTERM, SIGHUP; best effort). A service is
// a DETACHED child leading its own process group, so without that it outlives a CLI process that ends without destroyWorkspace.
// Each case spawns a CLI-like process that creates a workspace and starts one service, which starts one child in its
// process group and listens on 127.0.0.1; the process then ends without destroyWorkspace. Outcome-only: once it has
// ended, no process it started is alive (pids and process groups checked with signal 0). afterEach kills only the
// pids and groups this file's processes started and recorded. A host with a handler of its own for the signal keeps its
// services through it. The last case checks, in this process, that the provider holds its SIGINT, SIGTERM and SIGHUP
// listeners only while a service runs, so a process with no service keeps its own.

const providerModule = fileURLToPath(new URL("./harness-os/sandbox/local-provider.ts", import.meta.url));

const created: string[] = [];
const cliProcesses: ChildProcess[] = [];
const startedServices: number[] = [];
const startedChildren: number[] = [];
afterEach(async () => {
  for (const cli of cliProcesses.splice(0)) {
    if (cli.exitCode === null && cli.signalCode === null) cli.kill("SIGKILL");
  }
  for (const pid of startedServices.splice(0)) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
  for (const pid of startedChildren.splice(0)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

const alive = (target: number): boolean => {
  try {
    process.kill(target, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** True once `check` is false, polled for up to 6 s. */
async function gone(check: () => boolean): Promise<boolean> {
  const end = Date.now() + 6_000;
  while (Date.now() < end) {
    if (!check()) return true;
    await sleep(50);
  }
  return !check();
}

async function waitForText(file: string, ms: number): Promise<string> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (existsSync(file)) {
      const text = readFileSync(file, "utf8").trim();
      if (text.length > 0) return text;
    }
    await sleep(25);
  }
  throw new Error(`${file} was not written`);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0));
    });
  });
}

interface CliRun {
  readonly cli: ChildProcess;
  readonly ended: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  readonly servicePid: number;
  readonly childPid: number;
  readonly stderr: () => string;
}

type OwnHandlerSignal = "SIGINT" | "SIGHUP";

/**
 * Starts the CLI-like process: it starts a service under `base`, records the service's pid and its child's in
 * `base/pids.json`, then (`ending`) calls `process.exit(0)` once this test has seen them alive and written `base/go`,
 * or waits to be signalled, or first installs a handler of its own for SIGINT or SIGHUP (`own-SIGINT`, `own-SIGHUP`,
 * which records the signal in `base/handled.txt` and keeps running).
 */
async function startCli(ending: "exit" | "wait" | `own-${OwnHandlerSignal}`): Promise<CliRun> {
  const base = await mkdtemp(path.join(tmpdir(), "omega-svc-exit-"));
  created.push(base);
  const port = await freePort();
  const script = `
    const { writeFileSync } = await import("node:fs");
    const path = await import("node:path");
    const { LocalSandboxProvider } = await import(${JSON.stringify(providerModule)});
    const [base, port, ending] = process.argv.slice(1);
    const provider = new LocalSandboxProvider({ baseDir: base });
    const workspace = await provider.createWorkspace({});
    const service = "const cp = require('child_process'); const fs = require('fs');" +
      " const c = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });" +
      " fs.writeFileSync('child.pid', String(c.pid));" +
      " require('net').createServer(() => {}).listen(" + port + ", '127.0.0.1');";
    const record = await provider.startService(workspace, {
      id: "exit", command: process.execPath, argv: ["-e", service], ports: [{ containerPort: Number(port) }],
      readinessTimeoutMs: 10000
    });
    const childFile = path.join(workspace.rootDir, "child.pid");
    const { existsSync, readFileSync } = await import("node:fs");
    while (!existsSync(childFile) || readFileSync(childFile, "utf8").trim() === "") await new Promise((r) => setTimeout(r, 25));
    if (ending.startsWith("own-")) {
      const own = ending.slice("own-".length);
      process.on(own, () => { writeFileSync(path.join(base, "handled.txt"), own); });
    }
    writeFileSync(path.join(base, "pids.json"), JSON.stringify({ service: record.pid, child: Number(readFileSync(childFile, "utf8")) }));
    if (ending === "exit") {
      while (!existsSync(path.join(base, "go"))) await new Promise((r) => setTimeout(r, 25));
      process.exit(0);
    }
    setInterval(() => {}, 1000);`;
  const cli = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, base, String(port), ending], {
    cwd: path.dirname(providerModule),
    env: { ...process.env, TMPDIR: base },
    stdio: ["ignore", "ignore", "pipe"]
  });
  cliProcesses.push(cli);
  let stderr = "";
  cli.stderr?.on("data", (chunk) => { stderr += String(chunk); });
  const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    cli.on("exit", (code, signal) => resolve({ code, signal }));
  });
  const pids = JSON.parse(await waitForText(path.join(base, "pids.json"), 60_000).catch((error: unknown) => {
    throw new Error(`${String(error)}\n${stderr}`);
  })) as { readonly service: number; readonly child: number };
  startedServices.push(pids.service);
  startedChildren.push(pids.child);
  expect(alive(pids.service)).toBe(true);
  expect(alive(pids.child)).toBe(true);
  if (ending === "exit") writeFileSync(path.join(base, "go"), "exit");
  return { cli, ended, servicePid: pids.service, childPid: pids.child, stderr: () => stderr };
}

async function expectNothingLeft(run: CliRun): Promise<void> {
  expect(await gone(() => alive(run.servicePid)), "the service").toBe(true);
  expect(await gone(() => alive(run.childPid)), "the service's child").toBe(true);
  expect(await gone(() => alive(-run.servicePid)), "the service's process group").toBe(true);
}

describe.skipIf(process.platform === "win32")("LocalSandboxProvider services when the process ends (lead ruling 369 Q-4)", () => {
  it("stops a service, its child and its process group when the process calls process.exit", async () => {
    const run = await startCli("exit");
    const ended = await run.ended;
    expect(ended, run.stderr()).toEqual({ code: 0, signal: null });
    await expectNothingLeft(run);
  }, 90_000);

  // SIGHUP is what a closed terminal sends: the same rule as SIGINT and SIGTERM.
  it.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)(
    "stops them when the process is sent %s, and the process still ends by that signal",
    async (signal) => {
      const run = await startCli("wait");
      run.cli.kill(signal);
      const ended = await run.ended;
      expect(ended, run.stderr()).toEqual({ code: null, signal });
      await expectNothingLeft(run);
    },
    90_000
  );

  it.each(["SIGINT", "SIGHUP"] as const)(
    "leaves them to a host that handles %s itself, and stops them when that process is then sent SIGTERM",
    async (signal) => {
      const run = await startCli(`own-${signal}`);
      run.cli.kill(signal);
      const base = created[created.length - 1]!;
      expect(await waitForText(path.join(base, "handled.txt"), 10_000)).toBe(signal);
      // The host's handler decides: the process goes on, and so do its services.
      await sleep(500);
      expect(run.cli.exitCode).toBeNull();
      expect(alive(run.servicePid)).toBe(true);
      expect(alive(run.childPid)).toBe(true);
      run.cli.kill("SIGTERM");
      const ended = await run.ended;
      expect(ended, run.stderr()).toEqual({ code: null, signal: "SIGTERM" });
      await expectNothingLeft(run);
    },
    90_000
  );

  it("holds its SIGINT, SIGTERM and SIGHUP listeners only while a service runs", async () => {
    const counts = (): readonly number[] => (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((signal) => process.listenerCount(signal));
    const before = counts();
    const baseDir = await mkdtemp(path.join(tmpdir(), "omega-svc-exit-listeners-"));
    created.push(baseDir);
    const provider = new LocalSandboxProvider({ baseDir });
    const workspace = await provider.createWorkspace({});
    const start = async (): Promise<void> => {
      const port = await freePort();
      const record = await provider.startService(workspace, {
        id: "listeners", command: process.execPath,
        argv: ["-e", `require('net').createServer(() => {}).listen(${port}, '127.0.0.1')`],
        ports: [{ containerPort: port }], readinessTimeoutMs: 10_000
      });
      if (record.pid !== undefined) startedServices.push(record.pid);
    };
    try {
      await start();
      expect(counts()).toEqual(before.map((count) => count + 1));
      await provider.stopService(workspace, "listeners");
      expect(counts()).toEqual(before);
      await start();
      expect(counts()).toEqual(before.map((count) => count + 1));
      await provider.destroyWorkspace(workspace);
      expect(counts()).toEqual(before);
    } finally {
      await provider.destroyWorkspace(workspace);
    }
  }, 60_000);
});
