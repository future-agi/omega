import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// The Python side of EMPTY-EQUALS-UNSET: in bootstrap.py and _asgi_launch.py an OMEGA_BRIDGE_* name set to "" takes the
// path an absent name takes. An empty debug port starts no debugger, and an empty connection name fails as a missing one.
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const BRIDGE = path.join(ROOT, "sdks/python/omega_bridge");
const BOOTSTRAP = path.join(BRIDGE, "bootstrap.py");
const ASGI_LAUNCH = path.join(BRIDGE, "_asgi_launch.py");
const PROTOCOL = "omega-bridge/1";
const TOKEN = "bootstrap-empty-env-token-0123456789";
const scratch: string[] = [];

afterEach(() => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-bridge-empty-env-"));
  scratch.push(dir);
  return dir;
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0));
    });
  });
}

function childEnvironment(dir: string, port: number): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8", HOME: dir, TMPDIR: dir,
    OMEGA_BRIDGE_PORT: String(port), OMEGA_BRIDGE_TOKEN: TOKEN, OMEGA_BRIDGE_DATA: path.join(dir, "data"), OMEGA_BRIDGE_PROTOCOL: PROTOCOL,
    // The host sets the serde restriction flag on every bridge child (process.ts bridgeEnvironment); the child refuses to start without it.
    OMEGA_BRIDGE_SERDE_RESTRICTED: "1"
  };
}

/** Exit status, signal and the last stderr line: what a caller can tell apart between two starts that fail. */
function outcome(script: string, args: readonly string[], environment: Record<string, string>, cwd: string): string {
  const run = spawnSync("python3", ["-I", "-B", script, ...args], { cwd, env: environment, encoding: "utf8", timeout: 15_000 });
  const lines = `${run.stderr ?? ""}`.split("\n").map((line) => line.trim()).filter(Boolean);
  return `status=${run.status} signal=${run.signal} error=${run.error ? "spawn" : "none"} last=${lines.at(-1) ?? ""}`;
}

function withName(environment: Record<string, string>, name: string, value: string | undefined): Record<string, string> {
  const copy = { ...environment };
  delete copy[name];
  return value === undefined ? copy : { ...copy, [name]: value };
}

/** TCP ports the process listens on: /proc on Linux, lsof elsewhere; undefined where neither can say (no lsof). */
function listeningPorts(pid: number): number[] | undefined {
  if (process.platform !== "linux") {
    const listed = spawnSync("lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], { encoding: "utf8" });
    if (listed.error !== undefined || listed.stdout === "") return undefined;
    return [...new Set(listed.stdout.split("\n").filter((line) => line.startsWith("n")).map((line) => Number.parseInt(line.slice(line.lastIndexOf(":") + 1), 10)))].sort((a, b) => a - b);
  }
  const inodes = new Set<string>();
  for (const fd of readdirSync(`/proc/${pid}/fd`)) {
    try {
      const match = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`));
      if (match) inodes.add(match[1]!);
    } catch { /* The descriptor closed while it was read. */ }
  }
  const ports = new Set<number>();
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text = "";
    try { text = readFileSync(table, "utf8"); } catch { continue; }
    for (const line of text.split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields.length > 9 && fields[3] === "0A" && inodes.has(fields[9]!)) ports.add(Number.parseInt(fields[1]!.split(":")[1]!, 16));
    }
  }
  return [...ports].sort((a, b) => a - b);
}

async function health(port: number): Promise<number | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/omega-bridge/v1/health`, { headers: { authorization: `Bearer ${TOKEN}` } });
    await response.arrayBuffer();
    return response.status;
  } catch { return undefined; }
}

describe("BOOTSTRAP-EMPTY-DEBUG-PORT: OMEGA_BRIDGE_DEBUG_PORT=\"\" is an absent debug port", () => {
  it("BOOTSTRAP-EMPTY-DEBUG-PORT: the child starts no debugger, listens only on its own port and serves (the socket check reads /proc on Linux and lsof elsewhere)", async () => {
    const dir = scratchDir(), port = await freePort();
    const child = spawn("python3", ["-I", "-B", BOOTSTRAP], {
      cwd: dir, env: { ...childEnvironment(dir, port), OMEGA_BRIDGE_DEBUG_PORT: "" }, stdio: ["ignore", "ignore", "pipe"]
    });
    let stderr = "", exited: number | null | undefined;
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("exit", (code) => { exited = code; });
    try {
      let status: number | undefined;
      for (let attempt = 0; attempt < 150 && exited === undefined && status !== 200; attempt += 1) {
        status = await health(port);
        if (status !== 200) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect({ exited, status }).toEqual({ exited: undefined, status: 200 });
      expect(stderr).not.toMatch(/debug-port|debugger|debugpy/iu);
      const ports = listeningPorts(child.pid!);
      // Linux always answers; elsewhere a host without lsof cannot, and the health check above is then the only evidence.
      if (process.platform === "linux") expect(ports).toEqual([port]);
      else if (ports !== undefined) expect(ports).toEqual([port]);
    } finally {
      child.kill("SIGKILL");
    }
  }, 30_000);

  it("a debug port that is set still reaches the debugger start (refused here: not a port)", async () => {
    const dir = scratchDir(), port = await freePort();
    const result = outcome(BOOTSTRAP, [], { ...childEnvironment(dir, port), OMEGA_BRIDGE_DEBUG_PORT: "not-a-port" }, dir);
    expect(result).toBe("status=1 signal=null error=none last=--debug-port takes a port from 1 to 65535");
  }, 30_000);
});

describe("BOOTSTRAP-EMPTY-PORT-CLASS: an empty connection name fails exactly as an absent one", () => {
  it.each(["OMEGA_BRIDGE_PORT", "OMEGA_BRIDGE_TOKEN", "OMEGA_BRIDGE_DATA", "OMEGA_BRIDGE_PROTOCOL"])(
    "BOOTSTRAP-EMPTY-PORT-CLASS: bootstrap.py with %s=\"\" has the absent name's outcome", async (name) => {
      const dir = scratchDir(), environment = childEnvironment(dir, await freePort());
      const absent = outcome(BOOTSTRAP, [], withName(environment, name, undefined), dir);
      const empty = outcome(BOOTSTRAP, [], withName(environment, name, ""), dir);
      expect(absent).toBe(`status=1 signal=null error=none last=KeyError: '${name}'`);
      expect(empty).toBe(absent);
    }, 40_000);

  it.each(["OMEGA_BRIDGE_PORT", "OMEGA_BRIDGE_TOKEN"])(
    "BOOTSTRAP-EMPTY-PORT-CLASS: _asgi_launch.py with %s=\"\" has the absent name's outcome", async (name) => {
      const dir = scratchDir();
      const environment = { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8", HOME: dir, OMEGA_BRIDGE_PORT: String(await freePort()), OMEGA_BRIDGE_TOKEN: TOKEN };
      const absent = outcome(ASGI_LAUNCH, ["app:app"], withName(environment, name, undefined), dir);
      const empty = outcome(ASGI_LAUNCH, ["app:app"], withName(environment, name, ""), dir);
      expect(absent).toBe(`status=1 signal=null error=none last=KeyError: '${name}'`);
      expect(empty).toBe(absent);
    }, 40_000);

  it("normal values still start the child", async () => {
    const dir = scratchDir(), port = await freePort();
    const child = spawn("python3", ["-I", "-B", BOOTSTRAP], { cwd: dir, env: childEnvironment(dir, port), stdio: "ignore" });
    try {
      let status: number | undefined;
      for (let attempt = 0; attempt < 150 && status !== 200; attempt += 1) {
        status = await health(port);
        if (status !== 200) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(status).toBe(200);
    } finally {
      child.kill("SIGKILL");
    }
  }, 30_000);
});
