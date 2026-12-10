// Cloud Linux only: PYTHON names an already provisioned venv's absolute bin/python that has debugpy installed (the test-only
// requirement; it is in none of the fixture pins). No model calls. `omega dev --debug-port` / `--wait-for-client`.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startBridge, type BridgeStart } from "@omega/studio-adapter-bridge";
import { afterEach, describe, expect, it } from "vitest";
import { StudioWorkerHost } from "./host.js";

const ready = process.env["OMEGA_CLOUD_PROCESS_TESTS"] !== undefined && process.platform === "linux";
if (!ready) console.info("NOT_RUN: DEBUGPY integration requires OMEGA_CLOUD_PROCESS_TESTS and linux");

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const workerEntry = path.join(repo, "packages/studio/dist/worker/worker-main.js");
const launcher = path.join(repo, "packages/studio-adapter-bridge/dist/runtimes.js");
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
type Started = Extract<BridgeStart, { ok: true }>;

const prologue = `import os, sys
from pathlib import Path
Path(__file__).with_name("seen.txt").write_text(("debugpy" in sys.modules and "loaded" or "absent") + "|" + ",".join(sorted(k for k in os.environ if k.startswith("OMEGA_BRIDGE_DEBUG"))))
`;
const graph = prologue + `from typing import TypedDict
from langgraph.graph import StateGraph, START, END
class State(TypedDict):
    count: int
def step(state: State):
    return {"count": state["count"] + 1}
_builder = StateGraph(State)
_builder.add_node("step", step)
_builder.add_edge(START, "step")
_builder.add_edge("step", END)
agent = _builder.compile()
`;

const callable = prologue + `
def answer(request):
    return request["input"]
`;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => resolve(port));
    });
  });
}

/** A debugpy adapter answers a DAP `initialize` request on its listening port. */
function dapInitialize(port: number): Promise<{ success: boolean }> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("no DAP response")); }, 10_000);
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
    socket.on("connect", () => {
      const body = JSON.stringify({ seq: 1, type: "request", command: "initialize", arguments: { adapterID: "omega-test", clientID: "omega-test" } });
      socket.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    });
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const text = buffer.toString("latin1");
        const head = /Content-Length: (\d+)\r\n\r\n/.exec(text);
        if (head === null) return;
        const start = head.index + head[0].length;
        const length = Number(head[1]);
        if (buffer.length < start + length) return;
        const message = JSON.parse(buffer.subarray(start, start + length).toString()) as { type: string; command?: string; success?: boolean };
        buffer = buffer.subarray(start + length);
        if (message.type !== "response" || message.command !== "initialize") continue;
        clearTimeout(timer);
        socket.destroy();
        resolve({ success: message.success === true });
        return;
      }
    });
  });
}

// debugpy serves one client at a time, so "is it listening" is read from the kernel's table, never by a probe connect.
async function connects(port: number): Promise<boolean> { return listenAddresses(port).length > 0; }

async function until(done: () => boolean | Promise<boolean>, ms = 15_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await done()) return true; await sleep(100); }
  return done();
}

/** Listening TCP sockets of this machine's debugpy ports: every bound address of `port`. */
function listenAddresses(port: number): string[] {
  const hex = port.toString(16).toUpperCase().padStart(4, "0");
  const rows = [...readFileSync("/proc/net/tcp", "utf8").split("\n").slice(1), ...(existsSync("/proc/net/tcp6") ? readFileSync("/proc/net/tcp6", "utf8").split("\n").slice(1) : [])];
  return rows.map((row) => row.trim().split(/\s+/)).filter((c) => c[3] === "0A" && c[1]?.endsWith(`:${hex}`)).map((c) => c[1]!.split(":")[0]!);
}

function debugpyProcesses(root: string): number[] {
  // Any process whose environment or command line names this fixture's root (adapter children inherit the cwd).
  const out: number[] = [];
  for (const pid of execFileSync("ls", ["/proc"], { encoding: "utf8" }).split("\n").filter((n) => /^\d+$/.test(n))) {
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (cmd.includes("debugpy") && readFileSync(`/proc/${pid}/environ`, "utf8").includes(root)) out.push(Number(pid));
    } catch { /* gone or not readable */ }
  }
  return out;
}

function fixture(venvOverride?: string) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-python-debug-")));
  const interpreter = process.env["PYTHON"];
  if (interpreter === undefined || !path.isAbsolute(interpreter) || !existsSync(path.join(path.dirname(path.dirname(interpreter)), "pyvenv.cfg"))) {
    rmSync(root, { recursive: true, force: true });
    throw new Error("SETUP_ERROR: PYTHON must name an existing provisioned venv's absolute bin/python (with debugpy)");
  }
  const venv = venvOverride ?? path.dirname(path.dirname(interpreter));
  symlinkSync(venv, path.join(root, ".venv"), "dir");
  const environment: Record<string, string> = {
    PATH: [path.dirname(process.execPath), path.join(venv, "bin"), "/usr/bin", "/bin"].join(path.delimiter),
    HOME: root, TMPDIR: root, LANG: "C.UTF-8",
    LANGSMITH_TRACING: "false", LANGSMITH_TRACING_V2: "false", LANGCHAIN_TRACING: "false", LANGCHAIN_TRACING_V2: "false"
  };
  writeFileSync(path.join(root, "agent.py"), callable);
  return { root, environment };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

async function bridge(f: ReturnType<typeof fixture>, options: { debug?: { port: number; wait: boolean }; timeoutMs?: number }): Promise<{ result: BridgeStart; stderr: () => string }> {
  let stderr = "";
  const result = await startBridge({
    source: { id: "bridge", module: "./omega.studio.json#bridge", argv: [process.execPath, launcher, "agent:answer"], cwd: f.root, env: [] },
    root: f.root, dataRoot: path.join(f.root, ".omega/bridge"), environment: f.environment, timeoutMs: options.timeoutMs ?? 30_000,
    ...(options.debug === undefined ? {} : { debug: options.debug }),
    output: (text) => { stderr = (stderr + text).slice(-4000); }
  });
  if (result.ok) cleanups.push(async () => { result.process.stop(); await Promise.race([result.process.exited, sleep(5_000)]); });
  cleanups.push(() => rmSync(f.root, { recursive: true, force: true }));
  return { result, stderr: () => stderr };
}

describe.skipIf(!ready)("omega dev --debug-port (real Python)", () => {
  it("DBG-INT-1 listens on loopback only, answers DAP initialize, and the graph still serves", async () => {
    const f = fixture();
    const port = await freePort();
    const { result, stderr } = await bridge(f, { debug: { port, wait: false } });
    expect(result.ok, stderr()).toBe(true);
    const started = result as Started;
    expect(started.description.entries[0]?.loadError).toBeUndefined();
    expect(stderr()).toContain(`Python debugger listening on 127.0.0.1:${port}`);
    expect(await connects(port)).toBe(true);
    const addresses = listenAddresses(port);
    expect(addresses.length).toBeGreaterThan(0);
    expect(addresses.every((a) => a === "0100007F")).toBe(true); // 127.0.0.1 only
    expect((await dapInitialize(port)).success).toBe(true);
    // The child scrubs the control variables after reading them.
    expect(readFileSync(path.join(f.root, "seen.txt"), "utf8")).toBe("loaded|");
  }, 90_000);

  it("DBG-INT-2 --wait-for-client: no health until a client attaches, survives the start timeout, serves after attach", async () => {
    const f = fixture();
    const port = await freePort();
    let settled = false;
    const pending = bridge(f, { debug: { port, wait: true }, timeoutMs: 1_500 }).then((r) => { settled = true; return r; });
    expect(await until(() => connects(port), 30_000)).toBe(true);
    await sleep(3_500); // well past the injected 1.5 s start deadline
    expect(settled).toBe(false);
    expect(existsSync(path.join(f.root, "seen.txt"))).toBe(false); // the project has not been imported yet
    const attach = createConnection({ host: "127.0.0.1", port });
    cleanups.push(() => { attach.destroy(); });
    attach.once("connect", () => {
      // initialize, attach, configurationDone: the sequence a real client (VS Code) sends, which releases wait_for_client().
      ["initialize", "attach", "configurationDone"].forEach((command, index) => {
        const body = JSON.stringify({ seq: index + 1, type: "request", command, arguments: command === "initialize" ? { adapterID: "omega-test" } : command === "attach" ? { name: "omega-test", request: "attach", type: "python" } : {} });
        attach.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
      });
    });
    const { result, stderr } = await pending;
    expect(result.ok, stderr()).toBe(true);
    expect(stderr()).toContain("waits for a debugger");
    expect(stderr()).toContain("waiting for a client to attach");
  }, 120_000);

  it("DBG-INT-3 without the flag nothing listens and debugpy is never imported", async () => {
    const f = fixture();
    const { result, stderr } = await bridge(f, {});
    expect(result.ok, stderr()).toBe(true);
    expect(readFileSync(path.join(f.root, "seen.txt"), "utf8")).toBe("absent|");
    expect(debugpyProcesses(f.root)).toEqual([]);
  }, 90_000);

  it("DBG-INT-4 debugpy missing: one line, a load error, no hang", async () => {
    const bare = path.join(realpathSync(mkdtempSync(path.join(tmpdir(), "omega-bare-venv-"))), "venv");
    execFileSync(process.env["PYTHON"]!, ["-m", "venv", bare]);
    cleanups.push(() => rmSync(path.dirname(bare), { recursive: true, force: true }));
    const f = fixture(bare);
    const port = await freePort();
    const began = Date.now();
    const { result, stderr } = await bridge(f, { debug: { port, wait: true }, timeoutMs: 20_000 });
    expect(result.ok).toBe(false);
    const message = result.ok ? "" : result.loadError.message;
    expect(message).toContain("--debug-port needs debugpy in the project's Python environment (pip install debugpy)");
    expect(stderr().trim().split("\n").filter((line) => line.includes("debugpy")).length).toBeGreaterThanOrEqual(1);
    expect(stderr()).not.toContain("Traceback");
    expect(Date.now() - began).toBeLessThan(20_000);
  }, 60_000);

  it("DBG-INT-5 a port already in use is one line and a load error, not a crash loop", async () => {
    const f = fixture();
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => { taken.close(); });
    const port = (taken.address() as { port: number }).port;
    const { result, stderr } = await bridge(f, { debug: { port, wait: false }, timeoutMs: 20_000 });
    expect(result.ok).toBe(false);
    expect(stderr()).toContain(`could not listen on 127.0.0.1:${port}`);
  }, 60_000);

  it("DBG-INT-6 through the worker: listens, a reload restarts the child on the same port, close frees the port and leaves no adapter", async () => {
    const f = fixture();
    const port = await freePort();
    writeFileSync(path.join(f.root, "graph.py"), graph);
    rmSync(path.join(f.root, "agent.py"));
    cleanups.push(() => rmSync(f.root, { recursive: true, force: true }));
    const host = await StudioWorkerHost.start({
      target: { kind: "project", path: f.root }, root: f.root, workerEntry, env: f.environment, execArgv: [], typescript: { loader: "none", execArgv: [] },
      pythonDebug: { port, wait: false }
    });
    let closed = false;
    cleanups.push(async () => { if (!closed) await host.close().catch(() => undefined); });
    const entry = host.project.entries.find((item) => item.id === "graph.agent");
    expect(entry?.loadError, JSON.stringify(host.project.entries.map((e) => e.loadError))).toBeUndefined();
    expect(entry?.kind).toBe("bridge");
    // Discovery starts a probe, then the serving child: exactly one listener, and it is the serving child.
    expect(listenAddresses(port).length).toBeGreaterThan(0);
    expect(listenAddresses(port).every((a) => a === "0100007F")).toBe(true);
    expect((await dapInitialize(port)).success).toBe(true);
    await host.reload(["graph.py"]);
    expect(await until(async () => (await connects(port)) && host.info().state === "ready")).toBe(true);
    expect((await dapInitialize(port)).success).toBe(true);
    await host.close();
    closed = true;
    expect(await until(async () => !(await connects(port)), 15_000)).toBe(true);
    expect(await until(() => debugpyProcesses(f.root).length === 0, 10_000), `orphans: ${JSON.stringify(debugpyProcesses(f.root))}`).toBe(true);
  }, 180_000);

  it("DBG-INT-7 a run with --debug-port writes the same state tree as without it", async () => {
    const tree = async (debug: boolean): Promise<string[]> => {
      const f = fixture();
      const port = await freePort();
      const { result, stderr } = await bridge(f, debug ? { debug: { port, wait: false } } : {});
      expect(result.ok, stderr()).toBe(true);
      const files = execFileSync("find", [path.join(f.root, ".omega/bridge"), "-type", "f"], { encoding: "utf8" })
        .split("\n").filter(Boolean).map((file) => path.relative(f.root, file)).sort();
      return files;
    };
    expect(await tree(true)).toEqual(await tree(false));
  }, 120_000);
});
