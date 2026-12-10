/**
 * The child-process host's isolation contract: paged IPC on the real launcher, fail-closed launcher selection, the
 * darwin refusal (fi-sec option b), the off switch before any spawn, the confined probe before the script is sent,
 * and paged-IPC violations from a fake child, all at `open()` level.
 *
 * Executable discovery and spawn are faked only here, through `vi.mock` of `node:child_process` (a recording
 * pass-through that can hide named launchers) and of the launcher module (a switch that hands the host an in-process
 * fake child). The platform is faked with `Object.defineProperty(process, "platform", ...)` and restored after.
 */
import { spawnSync as realSpawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { connect as tcpConnect } from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonValue } from "@omega/core";
import { FakeLaneLauncher, runTestScript } from "./orchestration-script.test-helper.js";

const state = vi.hoisted(() => ({
  calls: [] as { readonly api: string; readonly file: string; readonly args: readonly string[] }[],
  hide: new Set<string>(),
  fakeChild: undefined as undefined | (() => unknown),
  resolveCalls: 0,
  launchCalls: 0,
  commands: [] as { readonly file: string; readonly args: readonly string[] }[]
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const base = (value: unknown): string => String(value).split("/").pop() ?? "";
  const hidden = (file: unknown, args: readonly unknown[]): boolean =>
    state.hide.has(base(file)) || args.some((arg) => state.hide.has(base(arg))) ||
    String(file).split(/\s+/u).some((token) => state.hide.has(base(token)));
  const wrap = <F extends (...args: never[]) => unknown>(api: string, original: F, shell: boolean): F =>
    ((file: unknown, ...rest: unknown[]) => {
      const args = Array.isArray(rest[0]) ? (rest[0] as unknown[]) : [];
      state.calls.push({ api, file: String(file), args: args.map(String) });
      const target = hidden(file, args) ? (shell ? "/nonexistent/omega-hidden-launcher" : `/nonexistent/omega-hidden/${base(file)}`) : file;
      return (original as unknown as (...args: unknown[]) => unknown)(target, ...rest);
    }) as unknown as F;
  const wrapped = {
    ...actual,
    spawn: wrap("spawn", actual.spawn, false),
    spawnSync: wrap("spawnSync", actual.spawnSync, false),
    execFile: wrap("execFile", actual.execFile, false),
    execFileSync: wrap("execFileSync", actual.execFileSync, false),
    exec: wrap("exec", actual.exec, true),
    execSync: wrap("execSync", actual.execSync, true),
    fork: wrap("fork", actual.fork, false)
  };
  return { ...wrapped, default: wrapped };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, mkdtempSync: vi.fn(actual.mkdtempSync), rmSync: vi.fn(actual.rmSync) };
});

vi.mock("./orchestration-script-launcher.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./orchestration-script-launcher.js")>();
  const fakeLauncher = {
    kind: "bwrap" as const,
    enforcement: { cpuSeconds: "fake", addressSpaceBytes: "fake", openFiles: "fake", processes: "fake", memoryBytes: "fake" },
    command: () => ({ file: "/nonexistent/omega-fake-launcher", args: [], env: {} })
  };
  return {
    ...actual,
    resolveOrchestrationLauncher: async (...args: Parameters<typeof actual.resolveOrchestrationLauncher>) => {
      state.resolveCalls += 1;
      if (state.fakeChild !== undefined) return { ok: true, launcher: fakeLauncher, tried: ["fake child (test file only)"] };
      return await actual.resolveOrchestrationLauncher(...args);
    },
    spawnOrchestrationLaunch: (...args: Parameters<typeof actual.spawnOrchestrationLaunch>) => {
      state.launchCalls += 1;
      state.commands.push({ file: args[0].file, args: args[0].args });
      if (state.fakeChild !== undefined) return state.fakeChild() as ReturnType<typeof actual.spawnOrchestrationLaunch>;
      return actual.spawnOrchestrationLaunch(...args);
    }
  };
});

const PINNED_IMAGE = "node@sha256:752ea8a2f758c34002a0461bd9f1cee4f9a3c36d48494586f60ffce1fc708e0e";
const DARWIN_MESSAGE = "orchestration scripts need a runtime-proven macOS sandbox; not available in this build";
const SYSTEM_DIRS = ["/usr/bin", "/bin", "/usr/local/bin", "/usr/sbin", "/sbin"];
const findExecutable = (name: string): string | undefined => SYSTEM_DIRS.map((dir) => path.join(dir, name)).find((candidate) => existsSync(candidate));

/** Docker with the pinned image is usable here; checked without the module under test so a missing module fails. */
const DOCKER_READY = process.platform === "linux" && (() => {
  const docker = findExecutable("docker");
  return docker !== undefined && realSpawnSync(docker, ["image", "inspect", PINNED_IMAGE], { stdio: "ignore", timeout: 20_000 }).status === 0;
})();
const BWRAP_READY = process.platform === "linux" && (() => {
  const bwrap = findExecutable("bwrap");
  return bwrap !== undefined && realSpawnSync(bwrap, ["--unshare-all", "--die-with-parent", "--ro-bind", "/", "/", "/bin/true"], { stdio: "ignore", timeout: 20_000 }).status === 0;
})();
const LAUNCHER_READY = DOCKER_READY || BWRAP_READY;
if (!LAUNCHER_READY) console.info(`orchestration-script-host-isolation.test.ts: real-launcher tests skipped (${process.platform === "linux" ? "no docker with the pinned image and no usable bwrap" : `Linux only; ${process.platform} returns sandbox_unavailable`})`);
if (!DOCKER_READY) console.info("orchestration-script-host-isolation.test.ts: the bwrap-to-docker fallback test is skipped (no docker with the pinned image)");

const ENGINE_DENIED = { fsRead: false, fsWrite: false, childProcess: false, worker: false, addon: false, hostCodegen: false };
const PAGE_CHARS = 64 * 1024;

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
const argvBefore = [...process.argv];
const fakePlatform = (value: NodeJS.Platform): void => {
  Object.defineProperty(process, "platform", { ...platformDescriptor, value });
};

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

beforeEach(() => {
  state.calls.length = 0;
  state.hide.clear();
  state.fakeChild = undefined;
  state.resolveCalls = 0;
  state.launchCalls = 0;
  state.commands.length = 0;
  vi.stubEnv("OMEGA_ORCHESTRATION_SCRIPTS", undefined);
});

afterEach(() => {
  Object.defineProperty(process, "platform", platformDescriptor);
  process.argv.splice(0, process.argv.length, ...argvBefore);
  vi.unstubAllEnvs();
  state.fakeChild = undefined;
  state.hide.clear();
});

async function engineInput(script = "return 1;") {
  const { resolveOrchestrationScriptLimits } = await import("./orchestration-script-limits.js");
  return { script, args: null as JsonValue, limits: resolveOrchestrationScriptLimits({}), roster: [{ id: "researcher", allowed: true }] };
}

async function openError(): Promise<{ code: string; message: string }> {
  const { createChildProcessInterpreterHost, OrchestrationHostError } = await import("./orchestration-script-host.js");
  try {
    const session = await createChildProcessInterpreterHost().open(await engineInput());
    session.dispose();
  } catch (error) {
    expect(error).toBeInstanceOf(OrchestrationHostError);
    return { code: (error as { code: string }).code, message: (error as Error).message };
  }
  throw new Error("open() succeeded");
}

/** A spawn-family call whose executable is node itself, outside any launcher. */
const unconfinedNodeCalls = () =>
  state.calls.filter((call) => call.file === process.execPath || path.basename(call.file) === "node");

describe("orchestration host: paged IPC on the real launcher", () => {
  it.skipIf(!LAUNCHER_READY)("passes a script within the caps that writes 600 logs of 2 KiB each", async () => {
    const { createChildProcessInterpreterHost } = await import("./orchestration-script-host.js");
    const launches = new FakeLaneLauncher();
    const snapshot = await runTestScript({
      script: 'for (let i = 0; i < 600; i += 1) log(String(i).padStart(4, "0") + "x".repeat(2044)); return "ok";',
      launcher: launches,
      host: createChildProcessInterpreterHost()
    });
    expect(snapshot.error ?? "").toBe("");
    expect(snapshot.status).toBe("done");
    expect(snapshot.result).toBe("ok");
    expect(snapshot.logs).toHaveLength(600);
    expect(snapshot.logs.every((line, k) => line.length === 2048 && line.startsWith(String(k).padStart(4, "0")))).toBe(true);
    expect(state.launchCalls).toBe(1);
    expect(["docker", "prlimit", "bwrap"]).toContain(path.basename(state.commands[0]!.file));
    expect(unconfinedNodeCalls()).toEqual([]);
  }, 120_000);
});

describe("orchestration host: launcher selection fails closed", () => {
  it("opens with sandbox_unavailable and spawns nothing when bwrap and docker are hidden", async () => {
    fakePlatform("linux");
    for (const name of ["bwrap", "docker", "prlimit", "sandbox-exec"]) state.hide.add(name);
    const launches = new FakeLaneLauncher();
    const { createChildProcessInterpreterHost } = await import("./orchestration-script-host.js");
    const snapshot = await runTestScript({ script: "return await agent('x');", launcher: launches, host: createChildProcessInterpreterHost() });
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).toBe("sandbox_unavailable");
    expect(snapshot.error ?? "").toMatch(/docker/iu);
    expect(snapshot.error ?? "").toMatch(/bwrap|bubblewrap/iu);
    expect(state.launchCalls).toBe(0);
    expect(launches.launches).toHaveLength(0);
    expect(unconfinedNodeCalls()).toEqual([]);
  }, 60_000);

  it("reports sandbox_unavailable if the session directory cannot be created", async () => {
    state.fakeChild = () => { throw new Error("unexpected child spawn"); };
    const { createChildProcessInterpreterHost, OrchestrationHostError } = await import("./orchestration-script-host.js");
    const input = await engineInput();
    vi.mocked(mkdtempSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("no space for session directory"), { code: "ENOSPC" });
    });
    const failure = createChildProcessInterpreterHost().open(input);
    await expect(failure).rejects.toMatchObject({ code: "sandbox_unavailable", message: expect.stringContaining("no space for session directory") });
    await expect(failure).rejects.toBeInstanceOf(OrchestrationHostError);
    expect(state.resolveCalls).toBe(1);
    expect(state.launchCalls).toBe(0);
  });

  it("resolves no launcher with what to install named when both are hidden", async () => {
    fakePlatform("linux");
    for (const name of ["bwrap", "docker", "prlimit"]) state.hide.add(name);
    const { resolveOrchestrationLauncher } = await import("./orchestration-script-launcher.js");
    const choice = await resolveOrchestrationLauncher();
    expect(choice.ok).toBe(false);
    if (choice.ok) return;
    expect(choice.message).toMatch(/docker/iu);
    expect(choice.tried.length).toBeGreaterThan(0);
    expect(unconfinedNodeCalls()).toEqual([]);
  }, 60_000);

  it.skipIf(!DOCKER_READY)("falls from a failing bwrap probe to docker, and to nothing unconfined", async () => {
    state.hide.add("bwrap");
    const [{ resolveOrchestrationLauncher }, { ORCHESTRATION_CHILD_OS_LIMITS }] = await Promise.all([
      import("./orchestration-script-launcher.js"),
      import("./orchestration-script-limits.js")
    ]);
    const choice = await resolveOrchestrationLauncher();
    expect(choice.ok).toBe(true);
    if (!choice.ok) return;
    expect(choice.launcher.kind).toBe("docker");
    expect(choice.tried.join(" ")).toMatch(/bwrap/iu);
    const command = choice.launcher.command({ nodeArgs: [], bootstrapSource: "0", limits: ORCHESTRATION_CHILD_OS_LIMITS });
    try {
      expect(path.basename(command.file)).toBe("docker");
      expect(command.file).not.toBe(process.execPath);
    } finally {
      command.cleanup?.();
    }
    expect(unconfinedNodeCalls()).toEqual([]);
  }, 120_000);

  it.skipIf(!LAUNCHER_READY)("resolves only a confining launcher on this machine", async () => {
    const { resolveOrchestrationLauncher } = await import("./orchestration-script-launcher.js");
    const choice = await resolveOrchestrationLauncher();
    expect(choice.ok).toBe(true);
    if (choice.ok) expect(["bwrap", "docker"]).toContain(choice.launcher.kind);
  }, 120_000);

  it("refuses on darwin with sandbox_unavailable and spawns nothing (option b)", async () => {
    fakePlatform("darwin");
    const failure = await openError();
    expect(failure.code).toBe("sandbox_unavailable");
    expect(failure.message).toContain(DARWIN_MESSAGE);
    expect(state.launchCalls).toBe(0);
    expect(state.calls).toEqual([]);
    const { resolveOrchestrationLauncher } = await import("./orchestration-script-launcher.js");
    const choice = await resolveOrchestrationLauncher();
    expect(choice).toMatchObject({ ok: false, message: DARWIN_MESSAGE });
    expect(state.calls).toEqual([]);
  });

  it("refuses on win32 with sandbox_unavailable and spawns nothing", async () => {
    fakePlatform("win32");
    const failure = await openError();
    expect(failure.code).toBe("sandbox_unavailable");
    expect(state.launchCalls).toBe(0);
    expect(state.calls).toEqual([]);
  });
});

describe("orchestration host: off switch before any spawn", () => {
  for (const value of ["0", "false", "off", "no"]) {
    it(`refuses with scripts_disabled for OMEGA_ORCHESTRATION_SCRIPTS=${value}, spawn never called`, async () => {
      vi.stubEnv("OMEGA_ORCHESTRATION_SCRIPTS", value);
      const failure = await openError();
      expect(failure.code).toBe("scripts_disabled");
      expect(state.calls).toEqual([]);
      expect(state.resolveCalls).toBe(0);
      expect(state.launchCalls).toBe(0);
    });
  }

  it("refuses with scripts_disabled for --no-orchestration-scripts, spawn never called", async () => {
    process.argv.push("--no-orchestration-scripts");
    const failure = await openError();
    expect(failure.code).toBe("scripts_disabled");
    expect(state.calls).toEqual([]);
    expect(state.resolveCalls).toBe(0);
    expect(state.launchCalls).toBe(0);
  });

  it("refuses a whole run with orchestration_scripts_off and launches no lane", async () => {
    vi.stubEnv("OMEGA_ORCHESTRATION_SCRIPTS", "0");
    const { createChildProcessInterpreterHost } = await import("./orchestration-script-host.js");
    const launches = new FakeLaneLauncher();
    const snapshot = await runTestScript({ script: "return await agent('x');", launcher: launches, host: createChildProcessInterpreterHost() });
    expect(snapshot.status).toBe("refused");
    expect(snapshot.reason).toBe("orchestration_scripts_off");
    expect(launches.launches).toHaveLength(0);
    expect(state.calls).toEqual([]);
  });

  it("reads the switch from env and argv", async () => {
    const { orchestrationScriptsSwitchedOff } = await import("./orchestration-script-limits.js");
    for (const value of ["0", "false", "off", "no"]) expect(orchestrationScriptsSwitchedOff({ OMEGA_ORCHESTRATION_SCRIPTS: value }, []), value).toBe(true);
    for (const value of [undefined, "", "1", "true", "on", "yes"]) expect(orchestrationScriptsSwitchedOff({ OMEGA_ORCHESTRATION_SCRIPTS: value }, []), String(value)).toBe(false);
    expect(orchestrationScriptsSwitchedOff({}, ["node", "omega", "chat", "--no-orchestration-scripts"])).toBe(true);
    expect(orchestrationScriptsSwitchedOff({}, ["node", "omega", "chat"])).toBe(false);
  });

  it("sets the child OS limits", async () => {
    const { ORCHESTRATION_CHILD_OS_LIMITS } = await import("./orchestration-script-limits.js");
    expect(ORCHESTRATION_CHILD_OS_LIMITS).toMatchObject({ cpuSeconds: 60, addressSpaceBytes: 512 * 1024 * 1024, openFiles: 32, memoryBytes: 256 * 1024 * 1024 });
    expect(Number.isSafeInteger(ORCHESTRATION_CHILD_OS_LIMITS.processes) && ORCHESTRATION_CHILD_OS_LIMITS.processes > 0).toBe(true);
  });
});

type Behaviour = (child: FakeChild, message: Record<string, unknown>) => void;

/** An in-process stand-in for the launched child: reassembles the host's pages and writes whatever pages a test scripts. */
class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 4_206_649;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly kills: string[] = [];
  readonly received: Record<string, unknown>[] = [];
  stdinText = "";
  private nextId = 0;
  private readonly partial = new Map<number, string>();

  constructor(private readonly onStart: (child: FakeChild) => void, private readonly onMessage: Behaviour) {
    super();
    let buffer = "";
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      this.stdinText += chunk;
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        this.hostLine(line);
      }
    });
    setImmediate(() => this.onStart(this));
  }

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    this.kills.push(String(signal));
    if (this.exitCode !== null || this.signalCode !== null) return false;
    this.killed = true;
    this.signalCode = typeof signal === "string" ? signal : "SIGKILL";
    setImmediate(() => {
      this.stdout.end();
      this.stderr.end();
      this.emit("exit", null, this.signalCode);
      this.emit("close", null, this.signalCode);
    });
    return true;
  }

  line(text: string): void {
    if (this.killed || this.stdout.writableEnded) return;
    this.stdout.write(`${text}\n`);
  }

  page(id: number, seq: number, last: boolean, data: string, extra: Record<string, unknown> = {}): void {
    this.line(JSON.stringify({ op: "page", id, seq, last, data, ...extra }));
  }

  /** Sends one whole message as correct pages with the next id. */
  send(message: unknown): void {
    const text = JSON.stringify(message);
    const id = this.nextId;
    this.nextId += 1;
    const chunks = text.length === 0 ? [""] : Array.from({ length: Math.ceil(text.length / PAGE_CHARS) }, (_, k) => text.slice(k * PAGE_CHARS, (k + 1) * PAGE_CHARS));
    chunks.forEach((chunk, seq) => this.page(id, seq, seq === chunks.length - 1, chunk));
  }

  /** Reserves the next id without sending, for a test that writes its own pages. */
  takeId(): number {
    const id = this.nextId;
    this.nextId += 1;
    return id;
  }

  private hostLine(line: string): void {
    let page: unknown;
    try {
      page = JSON.parse(line) as unknown;
    } catch {
      return;
    }
    if (!isRecord(page) || page.op !== "page" || typeof page.id !== "number" || typeof page.data !== "string") return;
    const text = (this.partial.get(page.id) ?? "") + page.data;
    if (page.last !== true) {
      this.partial.set(page.id, text);
      return;
    }
    this.partial.delete(page.id);
    const message = JSON.parse(text) as Record<string, unknown>;
    this.received.push(message);
    this.onMessage(this, message);
  }
}

const readyMessage = async (): Promise<Record<string, unknown>> => {
  const { ORCHESTRATION_ENGINE_PROTOCOL, ORCHESTRATION_EXPECTED_REALM_REPORT } = await import("./orchestration-script-engine.js");
  return { op: "ready", v: ORCHESTRATION_ENGINE_PROTOCOL, node: process.versions.node, permission: ENGINE_DENIED, realm: { ...ORCHESTRATION_EXPECTED_REALM_REPORT } };
};

const BLOCKED = { op: "probe", tcp: "blocked", home: "blocked", unix: "blocked" };
const DONE_STATE = { op: "state", state: { status: "done", requests: [], logs: ["fake"], result: 7 } };

/** Installs a fake child for the next spawn and returns a handle to it. */
function installFakeChild(onStart: (child: FakeChild) => void, onMessage: Behaviour): { readonly child: () => FakeChild } {
  let made: FakeChild | undefined;
  state.fakeChild = () => {
    made = new FakeChild(onStart, onMessage);
    return made;
  };
  return {
    child: () => {
      if (made === undefined) throw new Error("the host spawned no child");
      return made;
    }
  };
}

/** A fake child that follows the protocol, except where `override` answers first. */
async function honestChild(override: { readonly onStart?: (child: FakeChild, ready: Record<string, unknown>) => void; readonly onMessage?: Behaviour } = {}) {
  const ready = await readyMessage();
  return installFakeChild(
    (child) => (override.onStart ?? ((c: FakeChild, r: Record<string, unknown>) => c.send(r)))(child, ready),
    (child, message) => {
      if (override.onMessage !== undefined) {
        override.onMessage(child, message);
        return;
      }
      if (message.op === "probe") child.send(BLOCKED);
      else if (message.op === "start") child.send(DONE_STATE);
    }
  );
}

async function runOnFake(script = "return 7;") {
  fakePlatform("linux");
  const { createChildProcessInterpreterHost } = await import("./orchestration-script-host.js");
  const launches = new FakeLaneLauncher();
  const snapshot = await runTestScript({ script, launcher: launches, host: createChildProcessInterpreterHost() });
  return { snapshot, launches };
}

async function ipcCaps(): Promise<{ readonly maxPages: number; readonly maxMessageChars: number }> {
  const ipc = await import("./orchestration-script-ipc.js") as Record<string, unknown>;
  const entries = Object.entries(ipc).sort(([a], [b]) => Number(/FROM_CHILD/u.test(b)) - Number(/FROM_CHILD/u.test(a)));
  for (const [, value] of entries) {
    if (isRecord(value) && typeof value.maxPages === "number" && typeof value.maxMessageChars === "number") return { maxPages: value.maxPages, maxMessageChars: value.maxMessageChars };
  }
  const numeric = (pattern: RegExp): number | undefined => {
    const found = Object.entries(ipc).find(([name, value]) => typeof value === "number" && pattern.test(name));
    return found?.[1] as number | undefined;
  };
  const maxPages = numeric(/PAGES/u);
  const maxMessageChars = numeric(/CHARS|BYTES/u);
  if (maxPages === undefined || maxMessageChars === undefined) throw new Error("orchestration-script-ipc.ts exports no page caps");
  return { maxPages, maxMessageChars };
}

describe("orchestration host: the confined probe runs before the script is sent (C4)", () => {
  it("runs a script on a fake child that follows the protocol (control)", async () => {
    const fake = await honestChild();
    const { snapshot } = await runOnFake();
    expect(snapshot.error ?? "").toBe("");
    expect(snapshot.status).toBe("done");
    expect(snapshot.result).toBe(7);
    const ops = fake.child().received.map((message) => message.op);
    expect(ops.indexOf("probe")).toBeGreaterThanOrEqual(0);
    expect(ops.indexOf("probe")).toBeLessThan(ops.indexOf("start"));
    const probe = fake.child().received.find((message) => message.op === "probe")!;
    expect(typeof probe.home).toBe("string");
    expect(Number.isSafeInteger(probe.port) && (probe.port as number) > 0).toBe(true);
    expect(state.calls).toEqual([]);
  });

  for (const [name, answer] of [
    ["a TCP connection", { ...BLOCKED, tcp: "connected" }],
    ["a $HOME read", { ...BLOCKED, home: "read" }],
    ["a unix-socket connection", { ...BLOCKED, unix: "connected" }]
  ] as const) {
    it(`refuses with sandbox_unavailable when the child reports ${name}, before the script is sent`, async () => {
      const fake = await honestChild({
        onMessage: (child, message) => {
          if (message.op === "probe") child.send(answer);
          else if (message.op === "start") child.send(DONE_STATE);
        }
      });
      const { snapshot, launches } = await runOnFake("return 'SCRIPT-BYTES-MARKER';");
      expect(snapshot.status).toBe("failed");
      expect(snapshot.reason).toBe("sandbox_unavailable");
      expect(fake.child().received.map((message) => message.op)).not.toContain("start");
      expect(fake.child().stdinText).not.toContain("SCRIPT-BYTES-MARKER");
      expect(fake.child().kills).toContain("SIGKILL");
      expect(launches.launches).toHaveLength(0);
    });
  }

  it("refuses with sandbox_unavailable when the host accepts a TCP connection the child denies", async () => {
    const fake = await honestChild({
      onMessage: (child, message) => {
        if (message.op === "probe") {
          const socket = tcpConnect(message.port as number, "127.0.0.1");
          socket.on("connect", () => setTimeout(() => { socket.destroy(); child.send(BLOCKED); }, 50));
          socket.on("error", () => child.send(BLOCKED));
        } else if (message.op === "start") {
          child.send(DONE_STATE);
        }
      }
    });
    const { snapshot } = await runOnFake("return 'SCRIPT-BYTES-MARKER';");
    expect(snapshot.reason).toBe("sandbox_unavailable");
    expect(fake.child().received.map((message) => message.op)).not.toContain("start");
    expect(fake.child().stdinText).not.toContain("SCRIPT-BYTES-MARKER");
  });

  it("refuses with sandbox_unavailable when the host accepts a unix-socket connection the child denies", async () => {
    const fake = await honestChild({
      onMessage: (child, message) => {
        if (message.op === "probe") {
          const socketPath = Object.entries(message).find(([key, value]) => key !== "home" && typeof value === "string" && path.isAbsolute(value))?.[1];
          if (typeof socketPath !== "string") throw new Error("the probe names no unix socket path");
          const socket = tcpConnect({ path: socketPath });
          socket.on("connect", () => setTimeout(() => { socket.destroy(); child.send(BLOCKED); }, 50));
          socket.on("error", () => child.send(BLOCKED));
        } else if (message.op === "start") {
          child.send(DONE_STATE);
        }
      }
    });
    const { snapshot } = await runOnFake("return 'SCRIPT-BYTES-MARKER';");
    expect(snapshot.reason).toBe("sandbox_unavailable");
    expect(fake.child().received.map((message) => message.op)).not.toContain("start");
  });

  it("refuses a malformed probe answer with sandbox_unavailable before the script is sent", async () => {
    const fake = await honestChild({
      onMessage: (child, message) => {
        if (message.op === "probe") child.send({ ...BLOCKED, extra: true });
        else if (message.op === "start") child.send(DONE_STATE);
      }
    });
    const { createChildProcessInterpreterHost } = await import("./orchestration-script-host.js");
    await expect(createChildProcessInterpreterHost().open(await engineInput())).rejects.toMatchObject({
      code: "sandbox_unavailable",
      message: expect.stringContaining("answered the probe with something other than a probe")
    });
    expect(fake.child().received.map((message) => message.op)).toEqual(["probe"]);
    expect(fake.child().kills).toContain("SIGKILL");
  }, 20_000);

  it.each([
    {
      reply: "malformed",
      answer: { ...BLOCKED, extra: true },
      firstRemovalError: "probe disposal failed",
      detail: "answered the probe with something other than a probe"
    },
    {
      reply: "blocked",
      answer: BLOCKED,
      firstRemovalError: "probe directory removal failed",
      detail: "probe directory removal failed"
    }
  ])("preserves the probe diagnostic if disposal fails after a $reply reply", async ({ answer, firstRemovalError, detail }) => {
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    let probeDir: string | undefined;
    let removals = 0;
    const fake = await honestChild({
      onMessage: (child, message) => {
        if (message.op !== "probe") return;
        probeDir = path.dirname(message.unixPath as string);
        child.send(answer);
      }
    });
    const { createChildProcessInterpreterHost, OrchestrationHostError } = await import("./orchestration-script-host.js");
    vi.mocked(rmSync).mockImplementation((target, options) => {
      if (target === probeDir) {
        throw Object.assign(new Error(removals++ === 0 ? firstRemovalError : "probe disposal failed"), { code: "EACCES" });
      }
      fs.rmSync(target, options);
    });
    try {
      const failure = createChildProcessInterpreterHost().open(await engineInput("return 'SCRIPT-BYTES-MARKER';"));
      await expect(failure).rejects.toMatchObject({ code: "sandbox_unavailable", message: expect.stringContaining(detail) });
      await expect(failure).rejects.toBeInstanceOf(OrchestrationHostError);
      expect(removals).toBeGreaterThan(0);
      expect(fake.child().received.map((message) => message.op)).toEqual(["probe"]);
      expect(fake.child().stdinText).not.toContain("SCRIPT-BYTES-MARKER");
      expect(fake.child().kills).toContain("SIGKILL");
    } finally {
      vi.mocked(rmSync).mockReset();
      if (probeDir !== undefined) fs.rmSync(probeDir, { recursive: true, force: true });
    }
  });

  it("keeps sandbox_unavailable when removing the launch directory fails after a malformed probe reply", async () => {
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    let probeDir: string | undefined;
    let launchRemovals = 0;
    const fake = await honestChild({
      onMessage: (child, message) => {
        if (message.op !== "probe") return;
        probeDir = path.dirname(message.unixPath as string);
        child.send({ ...BLOCKED, extra: true });
      }
    });
    const { createChildProcessInterpreterHost } = await import("./orchestration-script-host.js");
    vi.mocked(rmSync).mockImplementation((target, options) => {
      if (target !== probeDir && path.basename(String(target)).startsWith("omega-orchestration-")) {
        launchRemovals += 1;
        fs.rmSync(target, options);
        throw Object.assign(new Error("launch directory removal failed"), { code: "EACCES" });
      }
      fs.rmSync(target, options);
    });
    try {
      await expect(createChildProcessInterpreterHost().open(await engineInput())).rejects.toMatchObject({
        code: "sandbox_unavailable",
        message: expect.stringContaining("answered the probe with something other than a probe")
      });
      expect(launchRemovals).toBeGreaterThan(0);
      expect(fake.child().received.map((message) => message.op)).toEqual(["probe"]);
      expect(fake.child().kills).toContain("SIGKILL");
    } finally {
      vi.mocked(rmSync).mockReset();
      if (probeDir !== undefined) fs.rmSync(probeDir, { recursive: true, force: true });
    }
  });

  it("refuses a silent probe with sandbox_unavailable before the script is sent", async () => {
    const fake = await honestChild({ onMessage: () => {} });
    const { createChildProcessInterpreterHost } = await import("./orchestration-script-host.js");
    const host = createChildProcessInterpreterHost({ messageTimeoutMs: 30 });
    await expect(host.open(await engineInput())).rejects.toMatchObject({
      code: "sandbox_unavailable",
      message: expect.stringContaining("did not answer within 30 ms")
    });
    expect(fake.child().received.map((message) => message.op)).toEqual(["probe"]);
    expect(fake.child().kills).toContain("SIGKILL");
  });
});

describe("orchestration host: paged IPC violations kill the child (C7)", () => {
  const expectKilled = (snapshot: { status: string; reason?: string }, child: FakeChild, code = "sandbox_protocol_violation"): void => {
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).toBe(code);
    expect(child.kills).toContain("SIGKILL");
    expect(child.received.map((message) => message.op)).not.toContain("start");
  };

  const readyCases: readonly [string, (child: FakeChild, ready: Record<string, unknown>) => void][] = [
    ["an unpaged line", (child, ready) => child.line(JSON.stringify(ready))],
    ["a sequence gap", (child, ready) => {
      const text = JSON.stringify(ready);
      child.page(0, 0, false, text.slice(0, 10));
      child.page(0, 2, true, text.slice(10));
    }],
    ["a repeated page", (child, ready) => {
      const text = JSON.stringify(ready);
      child.page(0, 0, false, text.slice(0, 10));
      child.page(0, 0, false, text.slice(0, 10));
      child.page(0, 1, true, text.slice(10));
    }],
    ["a first page with seq 1", (child, ready) => child.page(0, 1, true, JSON.stringify(ready))],
    ["an interleaved message", (child, ready) => {
      const text = JSON.stringify(ready);
      child.page(0, 0, false, text.slice(0, 10));
      child.page(1, 0, true, JSON.stringify(BLOCKED));
      child.page(0, 1, true, text.slice(10));
    }],
    ["an unknown message id", (child, ready) => child.page(5, 0, true, JSON.stringify(ready))],
    ["a page with an unknown field", (child, ready) => child.page(0, 0, true, JSON.stringify(ready), { extra: 1 })],
    ["a page whose seq is not a number", (child, ready) => child.line(JSON.stringify({ op: "page", id: 0, seq: "0", last: true, data: JSON.stringify(ready) }))],
    ["a reassembled message that is not JSON", (child) => child.page(0, 0, true, '{"op":"ready",')],
    ["a reassembled ready with the wrong protocol", (child, ready) => child.send({ ...ready, v: "omega-orchestration-engine/forged" })]
  ];

  for (const [name, write] of readyCases) {
    it(`kills the child on ${name}`, async () => {
      const fake = await honestChild({ onStart: write });
      const { snapshot } = await runOnFake();
      expectKilled(snapshot, fake.child());
    });
  }

  it("kills the child on more pages than the page cap", async () => {
    const { maxPages } = await ipcCaps();
    const fake = await honestChild({
      onStart: (child) => {
        for (let seq = 0; seq <= maxPages && !child.killed; seq += 1) child.page(0, seq, false, " ");
      }
    });
    const { snapshot } = await runOnFake();
    expectKilled(snapshot, fake.child());
  }, 60_000);

  it("kills the child on a message longer than the reassembly cap", async () => {
    const { maxMessageChars } = await ipcCaps();
    const filler = " ".repeat(PAGE_CHARS);
    const pages = Math.floor(maxMessageChars / PAGE_CHARS) + 2;
    const fake = await honestChild({
      onStart: (child) => {
        for (let seq = 0; seq < pages && !child.killed; seq += 1) child.page(0, seq, false, filler);
      }
    });
    const { snapshot } = await runOnFake();
    expectKilled(snapshot, fake.child());
  }, 60_000);

  it("kills the child on a page for a finished message", async () => {
    const fake = await honestChild({
      onMessage: (child, message) => {
        if (message.op === "probe") child.page(0, 0, true, JSON.stringify(BLOCKED));
        else if (message.op === "start") child.send(DONE_STATE);
      }
    });
    const { snapshot } = await runOnFake();
    expectKilled(snapshot, fake.child(), "sandbox_unavailable");
  });

  it("kills the child on a skipped message id across requests", async () => {
    const fake = await honestChild({
      onMessage: (child, message) => {
        if (message.op === "probe") {
          child.takeId();
          child.send(BLOCKED);
        } else if (message.op === "start") {
          child.send(DONE_STATE);
        }
      }
    });
    const { snapshot } = await runOnFake();
    expectKilled(snapshot, fake.child(), "sandbox_unavailable");
  });

  it("kills the child on a state interleaved with an unfinished probe answer", async () => {
    const fake = await honestChild({
      onMessage: (child, message) => {
        if (message.op !== "probe") return;
        const id = child.takeId();
        const text = JSON.stringify(BLOCKED);
        child.page(id, 0, false, text.slice(0, 5));
        child.page(id + 1, 0, true, JSON.stringify(DONE_STATE));
        child.page(id, 1, true, text.slice(5));
      }
    });
    const { snapshot } = await runOnFake();
    expectKilled(snapshot, fake.child(), "sandbox_unavailable");
  });

  it("kills the child on an unsolicited nonfinal page with the next message id", async () => {
    const fake = await honestChild();
    const { createChildProcessInterpreterHost } = await import("./orchestration-script-host.js");
    const session = await createChildProcessInterpreterHost().open(await engineInput());
    try {
      expect(await session.start()).toMatchObject({ status: "done" });
      const child = fake.child();
      child.page(child.takeId(), 0, false, "{");
      expect(child.kills).toContain("SIGKILL");
      await expect(session.deliver(0, { ok: true, text: "ok" })).rejects.toMatchObject({ code: "sandbox_protocol_violation" });
      expect(child.received.map((message) => message.op)).toEqual(["probe", "start"]);
    } finally {
      session.dispose();
    }
  }, 20_000);

  it("fails the exchange when an unsolicited page follows a valid reply in the same chunk", async () => {
    const fake = await honestChild({
      onMessage: (child, message) => {
        if (message.op === "probe") child.send(BLOCKED);
        else if (message.op === "start") {
          const id = child.takeId();
          const reply = JSON.stringify({ op: "page", id, seq: 0, last: true, data: JSON.stringify(DONE_STATE) });
          const extra = JSON.stringify({ op: "page", id: id + 1, seq: 0, last: false, data: "{" });
          child.stdout.write(`${reply}\n${extra}\n`);
        }
      }
    });
    const { createChildProcessInterpreterHost } = await import("./orchestration-script-host.js");
    const session = await createChildProcessInterpreterHost().open(await engineInput());
    try {
      await expect(session.start()).rejects.toMatchObject({ code: "sandbox_protocol_violation" });
      expect(fake.child().kills).toContain("SIGKILL");
    } finally {
      session.dispose();
    }
  }, 20_000);

  it("schema-validates a reassembled state and kills the child on a bad one", async () => {
    const fake = await honestChild({
      onMessage: (child, message) => {
        if (message.op === "probe") child.send(BLOCKED);
        else if (message.op === "start") child.send({ op: "state", state: { status: "bogus", requests: [], logs: [] } });
      }
    });
    const { snapshot, launches } = await runOnFake();
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).toBe("sandbox_protocol_violation");
    expect(fake.child().kills).toContain("SIGKILL");
    expect(launches.launches).toHaveLength(0);
  });

  it("accepts a state split over many pages", async () => {
    const logs = Array.from({ length: 600 }, (_, k) => String(k).padStart(4, "0") + "y".repeat(2044));
    const fake = await honestChild({
      onMessage: (child, message) => {
        if (message.op === "probe") child.send(BLOCKED);
        else if (message.op === "start") child.send({ op: "state", state: { status: "done", requests: [], logs, result: 7 } });
      }
    });
    const { snapshot } = await runOnFake();
    expect(snapshot.error ?? "").toBe("");
    expect(snapshot.status).toBe("done");
    expect(snapshot.logs).toHaveLength(600);
    expect(fake.child().received.map((message) => message.op)).toEqual(["probe", "start"]);
  });
});

/**
 * Probe-bites (fi-sec ruling 11-30 ~06:2xZ item 3): the realm's `new Function("")` self-check must report codegen
 * true in a realm that allows string code generation, and the host must refuse that report on the real path
 * (orchestrationRealmReportProblem, then the ready check in open()). Real node:vm realm and real prelude; the
 * child is the in-process fake, so no bwrap or docker is needed.
 */
describe("orchestration host: a realm that allows code generation is refused (probe bites)", () => {
  /** Runs the real prelude the way ORCHESTRATION_ENGINE_FACTORY_SOURCE does, in a realm with the given strings flag. */
  async function realmReport(strings: boolean): Promise<Record<string, unknown>> {
    const { ORCHESTRATION_REALM_PRELUDE_SOURCE } = await import("./orchestration-script-engine.js");
    const context = vm.createContext(vm.constants.DONT_CONTEXTIFY, { name: "omega orchestration probe-bites", codeGeneration: { strings, wasm: false }, microtaskMode: "afterEvaluate" });
    const config = { maxAgents: 4, maxItems: 8, capMessages: { maxAgents: "too many agents", maxItems: "too many items" }, roster: [{ id: "researcher", allowed: true }], argsText: "null" };
    const source = ORCHESTRATION_REALM_PRELUDE_SOURCE + "(" + JSON.stringify("probe-bites-token") + "," + JSON.stringify(JSON.stringify(config)) + ")";
    const text = new vm.Script(source, { filename: "omega-orchestration-prelude.js" }).runInContext(context, { timeout: 5000, displayErrors: false });
    return JSON.parse(String(text)) as Record<string, unknown>;
  }

  it("reports codegen true from a realm created with strings:true, and codegen false with strings:false (control)", async () => {
    const { ORCHESTRATION_EXPECTED_REALM_REPORT } = await import("./orchestration-script-engine.js");
    const confined = await realmReport(false);
    expect(confined, "the strings:false realm must report exactly the expected realm report").toEqual({ ...ORCHESTRATION_EXPECTED_REALM_REPORT });
    expect(confined.codegen, "control: strings:false realm must report codegen false").toBe(false);
    const open = await realmReport(true);
    expect(open.codegen, "the probe must bite: a strings:true realm must report codegen true").toBe(true);
  });

  it("orchestrationRealmReportProblem names the codegen check for that report", async () => {
    const { orchestrationRealmReportProblem } = await import("./orchestration-script-host.js");
    expect(orchestrationRealmReportProblem(await realmReport(false)), "the honest report must be accepted").toBeUndefined();
    expect(orchestrationRealmReportProblem(await realmReport(true))).toBe("realm check codegen is true, expected false");
  });

  it("open() refuses with sandbox_unattested at the ready check, before any probe or start, and a run launches no lane", async () => {
    const ready = { ...(await readyMessage()), realm: await realmReport(true) };
    const fake = await honestChild({ onStart: (child) => child.send(ready) });
    fakePlatform("linux");
    const { createChildProcessInterpreterHost, OrchestrationHostError } = await import("./orchestration-script-host.js");
    const failure = createChildProcessInterpreterHost().open(await engineInput("return 'SCRIPT-BYTES-MARKER';"));
    await expect(failure, "a ready message with codegen true must be refused as sandbox_unattested").rejects.toMatchObject({
      code: "sandbox_unattested",
      message: expect.stringContaining("realm check codegen is true")
    });
    await expect(failure).rejects.toBeInstanceOf(OrchestrationHostError);
    expect(fake.child().received.map((message) => message.op), "no probe or start may be sent to a child that failed attestation").toEqual([]);
    expect(fake.child().stdinText).not.toContain("SCRIPT-BYTES-MARKER");
    expect(fake.child().kills).toContain("SIGKILL");

    // The same refusal through a whole run: the script fails as sandbox_unattested and no lane launches.
    await honestChild({ onStart: (child) => child.send(ready) });
    const { snapshot, launches } = await runOnFake("return await agent('x');");
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason, "a run on a realm with codegen on must fail as sandbox_unattested").toBe("sandbox_unattested");
    expect(snapshot.error ?? "").toContain("realm check codegen is true");
    expect(launches.launches, "no lane may launch").toHaveLength(0);
  });
});
