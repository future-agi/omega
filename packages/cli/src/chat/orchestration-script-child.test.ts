/**
 * The production host: the engine in a child process confined by this platform's OS launcher (bwrap or Docker on
 * Linux), with an empty env and an empty 0700 cwd. The real-launcher tests are skipped only when this machine has
 * neither a usable bwrap nor Docker with the pinned image; the host itself refuses with sandbox_unavailable there.
 *
 * Every seam is in this file: `vi.mock` of the launcher module appends node flags or swaps the bootstrap inside the
 * real launcher's command, records each spawn, and for the probe and wall-clock tests hands the host a plain-node
 * launcher, which shows that a child able to reach the host is refused before any script is sent.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonValue } from "@omega/core";
import { nodeHasStablePermissionModel } from "./forged-tools.js";
import type { OrchestrationLaunchCommand, OrchestrationLaunchSpec, OrchestrationLauncher } from "./orchestration-script-launcher.js";
import { FakeLaneLauncher, hasRealOrchestrationLauncher, runTestScript, startTestRealm, waitUntil } from "./orchestration-script.test-helper.js";

const seam = vi.hoisted(() => ({
  extraNodeArgs: [] as string[],
  bootstrapSource: undefined as string | undefined,
  plainNode: false,
  refuse: undefined as string | undefined,
  missingFile: false,
  resolves: 0,
  cleanups: 0,
  spawned: [] as { readonly command: { readonly file: string; readonly args: readonly string[] }; readonly cwd: string; readonly cwdMode: number; readonly cwdEntries: number; child: unknown }[]
}));

vi.mock("./orchestration-script-launcher.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./orchestration-script-launcher.js")>();
  const fs = await import("node:fs");
  const tweakSpec = (spec: OrchestrationLaunchSpec): OrchestrationLaunchSpec => ({
    ...spec,
    nodeArgs: [...spec.nodeArgs, ...seam.extraNodeArgs],
    bootstrapSource: seam.bootstrapSource ?? spec.bootstrapSource
  });
  const tracked = (command: OrchestrationLaunchCommand): OrchestrationLaunchCommand => ({
    ...command,
    ...(seam.missingFile ? { file: "/nonexistent/omega-orchestration-launcher" } : {}),
    cleanup: () => {
      seam.cleanups += 1;
      command.cleanup?.();
    }
  });
  const plainNodeLauncher: OrchestrationLauncher = {
    kind: "bwrap",
    enforcement: { cpuSeconds: "none (test)", addressSpaceBytes: "none (test)", openFiles: "none (test)", processes: "none (test)", memoryBytes: "none (test)" },
    command: (spec) => {
      const tweaked = tweakSpec(spec);
      return tracked({ file: process.execPath, args: [...tweaked.nodeArgs, "-e", tweaked.bootstrapSource], env: {} });
    }
  };
  return {
    ...actual,
    resolveOrchestrationLauncher: async (...args: Parameters<typeof actual.resolveOrchestrationLauncher>) => {
      seam.resolves += 1;
      if (seam.refuse !== undefined) return { ok: false, message: seam.refuse, tried: ["test"] };
      if (seam.plainNode) return { ok: true, launcher: plainNodeLauncher, tried: ["plain node (test file only)"] };
      const choice = await actual.resolveOrchestrationLauncher(...args);
      if (!choice.ok) return choice;
      const real = choice.launcher;
      const launcher: OrchestrationLauncher = { kind: real.kind, enforcement: real.enforcement, command: (spec) => tracked(real.command(tweakSpec(spec))) };
      return { ...choice, launcher };
    },
    spawnOrchestrationLaunch: (...args: Parameters<typeof actual.spawnOrchestrationLaunch>) => {
      const [command, cwd] = args;
      const entry = { command: { file: command.file, args: [...command.args] }, cwd, cwdMode: fs.statSync(cwd).mode & 0o777, cwdEntries: fs.readdirSync(cwd).length, child: undefined as unknown };
      seam.spawned.push(entry);
      entry.child = actual.spawnOrchestrationLaunch(...args);
      return entry.child as ReturnType<typeof actual.spawnOrchestrationLaunch>;
    }
  };
});

const LAUNCHER_READY = hasRealOrchestrationLauncher();
if (!LAUNCHER_READY) console.info(`orchestration-script-child.test.ts: real-launcher tests skipped (${process.platform === "linux" ? "no usable bwrap and no docker with the pinned image" : `${process.platform} has no launcher`})`);
const UNIX_SOCKETS = process.platform !== "win32" && nodeHasStablePermissionModel();

const loadHost = () => import("./orchestration-script-host.js");

beforeEach(() => {
  seam.extraNodeArgs = [];
  seam.bootstrapSource = undefined;
  seam.plainNode = false;
  seam.refuse = undefined;
  seam.missingFile = false;
  seam.resolves = 0;
  seam.cleanups = 0;
  seam.spawned.length = 0;
  vi.stubEnv("OMEGA_ORCHESTRATION_SCRIPTS", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const READY = {
  op: "ready",
  v: "omega-orchestration-engine/v0",
  permission: { fsRead: false, fsWrite: false, childProcess: false, worker: false, addon: false, hostCodegen: false },
  realm: { codegen: false, wasm: false, clock: false, random: false, intl: false, weakref: false, frozen: true, stackTrace: "locked" }
};
const BLOCKED = { op: "probe", tcp: "blocked", home: "blocked", unix: "blocked" };

/**
 * A forged child program: it pages `ready` (with `ready` overriding fields), then answers the n-th host message with
 * `replies[n]`. A reply "exit:<code>" exits, "connect" connects to the probe's TCP port and unix path first and then
 * reports both blocked, "silent" answers nothing, "flood" writes to stderr without end and answers nothing, and
 * `{ raw, fill, times, tail }` pages `raw + fill.repeat(times) + tail` as the message's JSON text (argv cannot carry a
 * long message).
 */
function forgedChild(ready: Record<string, unknown>, replies: readonly unknown[]): string {
  return `"use strict";
const net = require("node:net");
let out = 0;
const pageText = (text) => {
  let offset = 0, seq = 0;
  do {
    const data = text.slice(offset, offset + 65536);
    offset += data.length;
    process.stdout.write(JSON.stringify({ op: "page", id: out, seq, last: offset >= text.length, data }) + "\\n");
    seq += 1;
  } while (offset < text.length);
  out += 1;
};
const page = (message) => pageText(JSON.stringify(message));
page(Object.assign({ node: process.versions.node }, ${JSON.stringify({ ...READY, ...ready })}));
const replies = ${JSON.stringify(replies)};
let seen = 0, buffer = "";
const answer = async (message) => {
  const reply = replies[seen];
  seen += 1;
  if (typeof reply === "string" && reply.startsWith("exit:")) process.exit(Number(reply.slice(5)));
  if (reply === "silent" || reply === undefined) return;
  if (reply === "flood") {
    const chunk = Buffer.alloc(65536, 101);
    const flood = () => { if (process.stderr.write(chunk)) setImmediate(flood); else process.stderr.once("drain", flood); };
    flood();
    return;
  }
  if (reply !== null && typeof reply === "object" && typeof reply.raw === "string") return pageText(reply.raw + (reply.fill ?? "").repeat(reply.times ?? 0) + (reply.tail ?? ""));
  if (reply === "connect") {
    const reach = (target) => new Promise((resolve) => { const socket = net.connect(target); socket.on("connect", () => { socket.destroy(); resolve(); }); socket.on("error", () => resolve()); });
    await reach({ host: "127.0.0.1", port: message.port });
    if (message.unixPath !== undefined) await reach({ path: message.unixPath });
    page(${JSON.stringify(BLOCKED)});
    return;
  }
  page(reply);
};
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    answer(JSON.parse(JSON.parse(line).data));
  }
});
setTimeout(() => {}, 60000);
`;
}

describe.skipIf(!LAUNCHER_READY)("orchestration child-process host on the real launcher", () => {
  // The first import of the host module compiles the engine and the launcher, which can take longer than a test's own
  // 5 s budget on a busy machine. Paying that cost here keeps it out of the first test, whose timeout would otherwise
  // leave a spawned child behind to be counted by the next test.
  beforeAll(async () => {
    await loadHost();
  }, 120_000);

  it("keeps the confined child alive when a script leaves a promise rejection unhandled", async () => {
    const { createChildProcessInterpreterHost } = await loadHost();
    const snapshot = await runTestScript({
      script: `Promise.reject(new Error("y".repeat(100000))); return 1;`,
      launcher: new FakeLaneLauncher(),
      host: createChildProcessInterpreterHost()
    });
    expect(snapshot.error ?? "").toBe("");
    expect(snapshot.status).toBe("done");
    expect(snapshot.result).toBe(1);
  });

  it("runs a small script in the confined child with a fake lane launcher", async () => {
    const { createChildProcessInterpreterHost } = await loadHost();
    const launcher = new FakeLaneLauncher();
    const marker = "omega-marker-in-script-only";
    const snapshot = await runTestScript({
      script: `const notes = await parallel(['a', 'b'], (p) => agent('read ' + p)); log('n', notes.length); return { notes, n: args.n, m: '${marker}'.length };`,
      args: { n: 2 },
      launcher,
      host: createChildProcessInterpreterHost()
    });
    expect(snapshot.error ?? "").toBe("");
    expect(snapshot.status).toBe("done");
    expect(snapshot.sandbox).toBe("child-process");
    expect(snapshot.result).toEqual({ notes: ["answer:read a", "answer:read b"], n: 2, m: marker.length });
    expect(snapshot.logs).toEqual(["n 2"]);
    expect(launcher.launches).toHaveLength(2);
    expect(seam.spawned).toHaveLength(1);
    const [spawned] = seam.spawned;
    expect(spawned!.command.file).not.toBe(process.execPath);
    expect(["docker", "prlimit", "bwrap"]).toContain(path.basename(spawned!.command.file));
    expect(spawned!.command.args.join("\n")).not.toContain(marker);
    expect(spawned!.cwdMode).toBe(0o700);
    expect(spawned!.cwdEntries).toBe(0);
    expect(existsSync(spawned!.cwd)).toBe(false);
    expect(seam.cleanups).toBe(1);
  }, 120_000);

  it("passes a script that writes 600 logs of 2 KiB each over the paged channel", async () => {
    const { createChildProcessInterpreterHost } = await loadHost();
    const snapshot = await runTestScript({
      script: 'for (let i = 0; i < 600; i += 1) log(String(i).padStart(4, "0") + "x".repeat(2044)); return "ok";',
      launcher: new FakeLaneLauncher(),
      host: createChildProcessInterpreterHost()
    });
    expect(snapshot.error ?? "").toBe("");
    expect(snapshot.status).toBe("done");
    expect(snapshot.logs).toHaveLength(600);
    expect(snapshot.logs.every((line) => line.length === 2048)).toBe(true);
  }, 120_000);

  it("passes a final value of exactly the realm's final-value bound through the confined child", async () => {
    const { createChildProcessInterpreterHost } = await loadHost();
    const { ORCHESTRATION_SCRIPT_BOUNDS } = await import("./orchestration-script-limits.js");
    const snapshot = await runTestScript({
      script: `return "\\u0001".repeat(10) + "x".repeat(${ORCHESTRATION_SCRIPT_BOUNDS.finalValueBytes - 62});`,
      launcher: new FakeLaneLauncher(),
      host: createChildProcessInterpreterHost()
    });
    expect(snapshot.error ?? "").toBe("");
    expect(snapshot.status).toBe("done");
    expect(JSON.stringify(snapshot.result).length).toBe(ORCHESTRATION_SCRIPT_BOUNDS.finalValueBytes);
  }, 120_000);

  it("keeps the escape probes inside the realm (scan bypassed)", async () => {
    const { createChildProcessInterpreterHost } = await loadHost();
    const snapshot = await runTestScript({
      script:
        "const out = {};" +
        "try { out.ctor = typeof this.constructor.constructor('return process')(); } catch (error) { out.ctor = error.name; }" +
        "const imported = import('node:fs').then(() => 'loaded', (error) => {" +
        "  let escape; try { escape = typeof error.constructor.constructor('return process')(); } catch (inner) { escape = inner.name; }" +
        "  return (error instanceof TypeError ? 'realm ' : 'host ') + error.name + ' ' + escape; });" +
        "await agent('tick');" +
        "out.imp = await imported;" +
        "out.globals = [typeof process, typeof require, typeof fetch];" +
        "return out;",
      launcher: new FakeLaneLauncher(),
      host: createChildProcessInterpreterHost(),
      skipScan: true
    });
    expect(snapshot.status).toBe("done");
    expect(snapshot.result).toEqual({ ctor: "EvalError", imp: "realm TypeError EvalError", globals: ["undefined", "undefined", "undefined"] });
  }, 120_000);

  it("ends a runaway script as failed while the test process survives", async () => {
    const { createChildProcessInterpreterHost } = await loadHost();
    const loop = await runTestScript({ script: "while (true) {}", launcher: new FakeLaneLauncher(), host: createChildProcessInterpreterHost(), skipScan: true, limits: { stepTimeoutMs: 300 } });
    expect(loop.status).toBe("failed");
    expect(loop.reason).toBe("step_timeout");
    const memory = await runTestScript({
      script: "const keep = []; for (;;) keep.push(new Array(1e6).fill(keep.length));",
      launcher: new FakeLaneLauncher(),
      host: createChildProcessInterpreterHost(),
      skipScan: true,
      limits: { stepTimeoutMs: 5000 }
    });
    expect(memory.status).toBe("failed");
    expect(["sandbox_crashed", "step_timeout"]).toContain(memory.reason);
  }, 120_000);

  it("refuses a child whose attestation shows a granted permission", async () => {
    const { createChildProcessInterpreterHost } = await loadHost();
    seam.extraNodeArgs = ["--allow-fs-read=*"];
    const launcher = new FakeLaneLauncher();
    const snapshot = await runTestScript({ script: "return await agent('x');", launcher, host: createChildProcessInterpreterHost() });
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).toBe("sandbox_unattested");
    expect(launcher.launches).toHaveLength(0);
    expect(seam.cleanups).toBe(1);
  }, 120_000);

  it("checks every field of the attestation the child sends", async () => {
    const { createChildProcessInterpreterHost } = await loadHost();
    seam.bootstrapSource = forgedChild({ permission: { fsRead: true, fsWrite: false, childProcess: false, worker: false, addon: false, hostCodegen: false } }, []);
    const snapshot = await runTestScript({ script: "return 1;", launcher: new FakeLaneLauncher(), host: createChildProcessInterpreterHost() });
    expect(snapshot.reason).toBe("sandbox_unattested");
    seam.bootstrapSource = forgedChild({ node: "20.11.0" }, []);
    const old = await runTestScript({ script: "return 1;", launcher: new FakeLaneLauncher(), host: createChildProcessInterpreterHost() });
    expect(old.reason).toBe("sandbox_unattested");
    expect(old.error ?? "").toMatch(/20\.11\.0/u);
  }, 120_000);

  it("kills a child that breaks the protocol", async () => {
    const { createChildProcessInterpreterHost } = await loadHost();
    seam.bootstrapSource = 'process.stdout.write("not json\\n"); setTimeout(() => {}, 60000);';
    const garbage = await runTestScript({ script: "return 1;", launcher: new FakeLaneLauncher(), host: createChildProcessInterpreterHost() });
    expect(garbage.status).toBe("failed");
    expect(garbage.reason).toBe("sandbox_protocol_violation");
    seam.bootstrapSource = `process.stdout.write(${JSON.stringify(JSON.stringify({ op: "ready" }))} + "\\n"); setTimeout(() => {}, 60000);`;
    const unpaged = await runTestScript({ script: "return 1;", launcher: new FakeLaneLauncher(), host: createChildProcessInterpreterHost() });
    expect(unpaged.reason).toBe("sandbox_protocol_violation");
    expect(unpaged.error ?? "").toMatch(/page/u);
  }, 120_000);

  it("refuses with sandbox_unavailable when the confined child reports a probe success, before the script is sent", async () => {
    const { createChildProcessInterpreterHost } = await loadHost();
    seam.bootstrapSource = forgedChild({}, [{ ...BLOCKED, tcp: "connected" }, "exit:9"]);
    const launcher = new FakeLaneLauncher();
    const snapshot = await runTestScript({ script: "return await agent('x');", launcher, host: createChildProcessInterpreterHost() });
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).toBe("sandbox_unavailable");
    expect(snapshot.error ?? "").toMatch(/tcp connected/u);
    expect(launcher.launches).toHaveLength(0);
    seam.bootstrapSource = forgedChild({}, [{ ...BLOCKED, home: "maybe" }]);
    const malformed = await runTestScript({ script: "return 1;", launcher: new FakeLaneLauncher(), host: createChildProcessInterpreterHost() });
    expect(malformed.reason).toBe("sandbox_unavailable");
    expect(malformed.error).toContain('probe reports home as "maybe"');
  }, 120_000);

  it("fails the run as sandbox_crashed when the child dies mid-run", async () => {
    const { createChildProcessInterpreterHost } = await loadHost();
    seam.bootstrapSource = forgedChild({}, [BLOCKED, "exit:7"]);
    const snapshot = await runTestScript({ script: "return 1;", launcher: new FakeLaneLauncher(), host: createChildProcessInterpreterHost() });
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).toBe("sandbox_crashed");
  }, 120_000);
});

describe("orchestration child-process host refusals before any spawn", () => {
  async function engineInput() {
    const { resolveOrchestrationScriptLimits } = await import("./orchestration-script-limits.js");
    return { script: "return 1;", args: null as JsonValue, limits: resolveOrchestrationScriptLimits({}), roster: [{ id: "researcher", allowed: true }] };
  }
  async function openFailure(options: Parameters<Awaited<ReturnType<typeof loadHost>>["createChildProcessInterpreterHost"]>[0] = {}): Promise<{ code: string; message: string }> {
    const { createChildProcessInterpreterHost, OrchestrationHostError } = await loadHost();
    try {
      (await createChildProcessInterpreterHost(options).open(await engineInput())).dispose();
    } catch (error) {
      expect(error).toBeInstanceOf(OrchestrationHostError);
      return { code: (error as { code: string }).code, message: (error as Error).message };
    }
    throw new Error("open() succeeded");
  }

  it("refuses with scripts_disabled for the off switch, before a launcher is resolved", async () => {
    for (const value of ["0", "false", "OFF", " no "]) {
      vi.stubEnv("OMEGA_ORCHESTRATION_SCRIPTS", value);
      expect((await openFailure()).code).toBe("scripts_disabled");
    }
    vi.stubEnv("OMEGA_ORCHESTRATION_SCRIPTS", undefined);
    const argv = [...process.argv];
    process.argv.push("--no-orchestration-scripts");
    try {
      expect((await openFailure()).code).toBe("scripts_disabled");
    } finally {
      process.argv.splice(0, process.argv.length, ...argv);
    }
    expect(seam.resolves).toBe(0);
    expect(seam.spawned).toHaveLength(0);
  });

  it("refuses to run unconfined on a Node without the stable permission model", async () => {
    const { createChildProcessInterpreterHost } = await loadHost();
    const launcher = new FakeLaneLauncher();
    const snapshot = await runTestScript({ script: "return await agent('x');", launcher, host: createChildProcessInterpreterHost({ nodeVersion: "20.11.0" }) });
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).toBe("sandbox_unavailable");
    expect(launcher.launches).toHaveLength(0);
    expect(seam.resolves).toBe(0);
    expect(seam.spawned).toHaveLength(0);
  });

  it("refuses with sandbox_unavailable and the launcher's message when no launcher is available", async () => {
    seam.refuse = "install bubblewrap and util-linux, or docker with the pinned node image";
    const failure = await openFailure();
    expect(failure).toEqual({ code: "sandbox_unavailable", message: seam.refuse });
    expect(seam.resolves).toBe(1);
    expect(seam.spawned).toHaveLength(0);
  });
});

describe.skipIf(!UNIX_SOCKETS)("orchestration child-process host with a child that can reach the host (plain-node launcher, test file only)", () => {
  it("refuses a launcher that does not start, with no retry", async () => {
    seam.plainNode = true;
    seam.missingFile = true;
    const failure = await (async () => {
      const { createChildProcessInterpreterHost } = await loadHost();
      return await runTestScript({ script: "return 1;", launcher: new FakeLaneLauncher(), host: createChildProcessInterpreterHost() });
    })();
    expect(failure.reason).toBe("sandbox_unavailable");
    expect(failure.error ?? "").toMatch(/did not start/u);
    expect(seam.resolves).toBe(1);
    expect(seam.spawned).toHaveLength(1);
    expect(seam.cleanups).toBe(1);
  }, 30_000);

  it("refuses the real engine outside an OS sandbox: its probe reaches the host's TCP listener", async () => {
    seam.plainNode = true;
    const { createChildProcessInterpreterHost } = await loadHost();
    const launcher = new FakeLaneLauncher();
    const snapshot = await runTestScript({ script: "return await agent('x');", launcher, host: createChildProcessInterpreterHost() });
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).toBe("sandbox_unavailable");
    expect(snapshot.error ?? "").toMatch(/not confined/u);
    expect(launcher.launches).toHaveLength(0);
  }, 30_000);

  it("refuses a child that connects to the host and reports the probe blocked", async () => {
    seam.plainNode = true;
    seam.bootstrapSource = forgedChild({}, ["connect", "silent"]);
    const { createChildProcessInterpreterHost } = await loadHost();
    const launcher = new FakeLaneLauncher();
    const snapshot = await runTestScript({ script: "return await agent('x');", launcher, host: createChildProcessInterpreterHost() });
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).toBe("sandbox_unavailable");
    expect(snapshot.error ?? "").toMatch(/accepted 2 probe connection/u);
    expect(launcher.launches).toHaveLength(0);
  }, 30_000);

  it("kills a child whose done state carries a result over the final-value bound, or a failed state an oversize error", async () => {
    seam.plainNode = true;
    const { createChildProcessInterpreterHost } = await loadHost();
    const { ORCHESTRATION_SCRIPT_BOUNDS } = await import("./orchestration-script-limits.js");
    seam.bootstrapSource = forgedChild({}, [BLOCKED, { raw: '{"op":"state","state":{"status":"done","requests":[],"logs":[],"result":"', fill: "x", times: ORCHESTRATION_SCRIPT_BOUNDS.finalValueBytes - 1, tail: '"}}' }]);
    const result = await runTestScript({ script: "return 1;", launcher: new FakeLaneLauncher(), host: createChildProcessInterpreterHost() });
    expect(result.status).toBe("failed");
    expect(result.reason).toBe("sandbox_protocol_violation");
    expect(result.error ?? "").toMatch(/final value/u);
    expect(result.result).toBeUndefined();
    seam.bootstrapSource = forgedChild({}, [BLOCKED, { raw: '{"op":"state","state":{"status":"failed","requests":[],"logs":[],"reason":"script_error","error":{"name":"Error","message":"', fill: "m", times: 1024 * 1024, tail: '"}}}' }]);
    const error = await runTestScript({ script: "return 1;", launcher: new FakeLaneLauncher(), host: createChildProcessInterpreterHost() });
    expect(error.reason).toBe("sandbox_protocol_violation");
    expect(error.error ?? "").toMatch(/error message/u);
  }, 30_000);

  it("kills a child that writes more than 16 KiB to stderr, without waiting for its answer", async () => {
    seam.plainNode = true;
    seam.bootstrapSource = forgedChild({}, [BLOCKED, "flood"]);
    const { createChildProcessInterpreterHost } = await loadHost();
    const started = Date.now();
    const snapshot = await runTestScript({ script: "return 1;", launcher: new FakeLaneLauncher(), host: createChildProcessInterpreterHost({ messageTimeoutMs: 8_000 }) });
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).toBe("sandbox_protocol_violation");
    expect(snapshot.error ?? "").toMatch(/more than 16 KiB to stderr/u);
    expect(Date.now() - started).toBeLessThan(6_000);
    const child = seam.spawned[0]!.child as ChildProcessWithoutNullStreams;
    await waitUntil(() => child.signalCode !== null || child.exitCode !== null, 5_000);
    expect(child.signalCode).toBe("SIGKILL");
  }, 30_000);

  it("kills a child whose message is nested past the reader's depth cap, before parsing it", async () => {
    seam.plainNode = true;
    seam.bootstrapSource = forgedChild({}, [BLOCKED, { raw: "", fill: "[", times: 200_000, tail: "]".repeat(16) }]);
    const { createChildProcessInterpreterHost } = await loadHost();
    const snapshot = await runTestScript({ script: "return 1;", launcher: new FakeLaneLauncher(), host: createChildProcessInterpreterHost() });
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).toBe("sandbox_protocol_violation");
    expect(snapshot.error ?? "").toMatch(/message_too_complex/u);
  }, 30_000);

  it("kills the child with SIGKILL at the run's wall-clock bound", async () => {
    seam.plainNode = true;
    seam.bootstrapSource = forgedChild({}, [BLOCKED, "silent"]);
    const { createChildProcessInterpreterHost } = await loadHost();
    const started = Date.now();
    const snapshot = await runTestScript({
      script: "return 1;",
      launcher: new FakeLaneLauncher(),
      host: createChildProcessInterpreterHost({ wallClockMs: 1_500, messageTimeoutMs: 20_000 })
    });
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).toBe("sandbox_timeout");
    expect(snapshot.error ?? "").toMatch(/wall-clock bound of 1500 ms/u);
    expect(Date.now() - started).toBeLessThan(15_000);
    const child = seam.spawned[0]!.child as ChildProcessWithoutNullStreams;
    await waitUntil(() => child.signalCode !== null || child.exitCode !== null, 5_000);
    expect(child.signalCode).toBe("SIGKILL");
  }, 30_000);
});

/**
 * Collects host-context errors: formatting `.stack` near the stack limit overflows inside Node's stack-trace callback,
 * which throws a RangeError created in the child's main context. `host` is the first caught value that is not a realm Error.
 */
const LEAK_HOST_ERROR =
  "const found = []; let tries = 0;\n" +
  "const rec = () => { try { rec(); } catch (e) { if (tries < 5000) { tries += 1; try { new TypeError('x').stack; } catch (inner) { found.push(inner); } } throw e; } };\n" +
  "try { rec(); } catch {}\n" +
  "const host = found.find((e) => e !== null && typeof e === 'object' && !(e instanceof Error));\n";

const LEAK_CODEGEN_SCRIPT =
  LEAK_HOST_ERROR +
  "if (host === undefined) return 'no host error';\n" +
  "try { return 'reached ' + String(host.constructor.constructor('return typeof process')()); } catch (error) { return error.name; }";

/** Runs the production bootstrap with the production flags (no launcher) and returns its first, paged, message. */
async function readChildReady(): Promise<Record<string, unknown>> {
  const { orchestrationChildNodeArgs } = await loadHost();
  const { ORCHESTRATION_ENGINE_CHILD_SOURCE } = await import("./orchestration-script-engine.js");
  const cwd = mkdtempSync(path.join(tmpdir(), "omega-orchestration-test-"));
  const child = spawn(process.execPath, [...orchestrationChildNodeArgs(), "-e", ORCHESTRATION_ENGINE_CHILD_SOURCE], { env: {}, cwd, stdio: ["pipe", "pipe", "pipe"] });
  try {
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      let buffer = "";
      const timer = setTimeout(() => reject(new Error("the child sent no ready line")), 10_000);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        clearTimeout(timer);
        const page = JSON.parse(buffer.slice(0, newline)) as { op: string; id: number; seq: number; last: boolean; data: string };
        expect(page).toMatchObject({ op: "page", id: 0, seq: 0, last: true });
        resolve(JSON.parse(page.data) as Record<string, unknown>);
      });
      child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`the child exited (${String(code)}) before ready`)); });
    });
  } finally {
    child.kill("SIGKILL");
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe.skipIf(!LAUNCHER_READY)("orchestration child-process host hardening (lens sandbox findings)", () => {
  it("keeps a host error leaked by stack overflow from generating code, and refuses a child whose host context can", async () => {
    const { createChildProcessInterpreterHost } = await loadHost();
    const confined = await runTestScript({ script: LEAK_CODEGEN_SCRIPT, launcher: new FakeLaneLauncher(), host: createChildProcessInterpreterHost(), skipScan: true });
    expect(confined.error ?? "").toBe("");
    expect(confined.status).toBe("done");
    expect(confined.result).not.toMatch(/^reached/u);
    if (confined.result !== "no host error") expect(confined.result).toBe("EvalError");

    seam.extraNodeArgs = ["--no-disallow-code-generation-from-strings"];
    const launcher = new FakeLaneLauncher();
    const open = await runTestScript({ script: LEAK_CODEGEN_SCRIPT, launcher, host: createChildProcessInterpreterHost(), skipScan: true });
    expect(open.result).toBeUndefined();
    expect(open.status).toBe("failed");
    expect(open.reason).toBe("sandbox_unattested");
    expect(launcher.launches).toHaveLength(0);
  }, 120_000);

  it("does not run a thrown host error's getters outside the vm timeout", async () => {
    const { createChildProcessInterpreterHost } = await loadHost();
    const script = "}), 0);\n" + LEAK_HOST_ERROR + 'Object.defineProperty(host, "name", { get() { for (;;) {} } });\nthrow host;\n((async () => {';
    // A run refuses this script at the shape gate (skipScan does not skip it); the child on its own is what this covers.
    const gated = await runTestScript({ script, launcher: new FakeLaneLauncher(), skipScan: true });
    expect(gated).toMatchObject({ status: "refused", reason: "script_refused" });
    const snapshot = await startTestRealm({
      script,
      host: createChildProcessInterpreterHost({ messageTimeoutMs: 3_000 }),
      limits: { stepTimeoutMs: 1_000 }
    });
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).not.toBe("sandbox_timeout");
    expect(["script_error", "script_syntax_error"]).toContain(snapshot.reason);
  }, 120_000);
});

describe.skipIf(!nodeHasStablePermissionModel())("orchestration child bootstrap attestation", () => {
  it("attests hostCodegen false in the paged ready message, computed in the child's main context", async () => {
    const ready = await readChildReady();
    expect(ready.op).toBe("ready");
    expect(ready.permission).toMatchObject({ fsRead: false, fsWrite: false, childProcess: false, worker: false, addon: false, hostCodegen: false });
  }, 20_000);
});

describe("orchestration engine state bounds on the final value and the error (verify-exhaustion F1)", () => {
  const cursor = () => ({ nextIndex: 0, logLines: 0 });
  const done = (result: unknown) => ({ status: "done", requests: [], logs: [], result });
  const failed = (name: string, message: string) => ({ status: "failed", requests: [], logs: [], error: { name, message }, reason: "engine_error" });
  /** `make(pad)` padded so its JSON text is exactly `chars` long. */
  const sized = (chars: number, make: (pad: string) => unknown): unknown => make("x".repeat(chars - JSON.stringify(make("")).length));

  it("accepts a done state whose result's JSON text is exactly the final-value bound and refuses one character more", async () => {
    const { validateOrchestrationEngineState, OrchestrationHostError } = await loadHost();
    const { ORCHESTRATION_SCRIPT_BOUNDS } = await import("./orchestration-script-limits.js");
    const bound = ORCHESTRATION_SCRIPT_BOUNDS.finalValueBytes;
    let nested: unknown = 0;
    for (let k = 0; k < 2000; k += 1) nested = [nested];
    const shapes: ((pad: string) => unknown)[] = [
      (pad) => pad,
      (pad) => "\u0001\u2028\ud800\"\\\n\u4e00".repeat(1000) + pad,
      (pad) => ({ pad, numbers: [1e21, -0, 0.1, -1.5e-7, 123456789012345680000, 5e-324], flags: [true, false, null], "\u0000key": {}, "7": [] }),
      (pad) => [nested, { pad }]
    ];
    for (const shape of shapes) {
      const at = sized(bound, shape);
      expect(JSON.stringify(at).length).toBe(bound);
      expect(validateOrchestrationEngineState(done(at), cursor()).result).toEqual(at);
      const over = sized(bound + 1, shape);
      expect(() => validateOrchestrationEngineState(done(over), cursor())).toThrow(OrchestrationHostError);
      expect(() => validateOrchestrationEngineState(done(over), cursor())).toThrow(/final value/u);
    }
    expect(validateOrchestrationEngineState(done(null), cursor()).result).toBeNull();
  });

  it("bounds a failed state's error name and message above the longest the engine composes", async () => {
    const { validateOrchestrationEngineState, ORCHESTRATION_ENGINE_ERROR_CHARS } = await loadHost();
    const { name, message } = ORCHESTRATION_ENGINE_ERROR_CHARS;
    expect(validateOrchestrationEngineState(failed("n".repeat(name), "m".repeat(message)), cursor()).error).toEqual({ name: "n".repeat(name), message: "m".repeat(message) });
    expect(() => validateOrchestrationEngineState(failed("n".repeat(name + 1), "m"), cursor())).toThrow(/error name/u);
    expect(() => validateOrchestrationEngineState(failed("n", "m".repeat(message + 1)), cursor())).toThrow(/error message/u);
  });

  it("keeps the engine's error names and messages inside the error bounds", async () => {
    const { ORCHESTRATION_ENGINE_ERROR_CHARS } = await loadHost();
    const { ORCHESTRATION_ENGINE_CHILD_SOURCE } = await import("./orchestration-script-engine.js");
    const cuts = [...ORCHESTRATION_ENGINE_CHILD_SOURCE.matchAll(/(?:stringSlice, [^,]+, \[0, |\.slice\(0, )(\d+)[\])]/gu)].map((match) => Number(match[1]));
    expect(cuts.length).toBeGreaterThanOrEqual(5);
    const longestCut = Math.max(...cuts.filter((cut) => cut <= 4096));
    expect(longestCut).toBe(2000);
    expect("the script's result is not JSON: ".length + longestCut).toBeLessThanOrEqual(ORCHESTRATION_ENGINE_ERROR_CHARS.message);
    expect(longestCut).toBeLessThanOrEqual(ORCHESTRATION_ENGINE_ERROR_CHARS.name);
    const snapshot = await runTestScript({
      script: 'const value = { toJSON() { throw new RangeError("m".repeat(5000)); } }; return value;',
      launcher: new FakeLaneLauncher(),
      skipScan: true
    });
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).toBe("result_not_json");
    expect(snapshot.error ?? "").toContain("m".repeat(2000));
  });
});

describe("orchestration child attestation and flags (lens sandbox findings)", () => {
  const denied = { fsRead: false, fsWrite: false, childProcess: false, worker: false, addon: false };

  it("refuses a permission attestation whose hostCodegen is missing or true", async () => {
    const { orchestrationPermissionProblem } = await loadHost();
    expect(orchestrationPermissionProblem(denied) ?? "").toMatch(/hostCodegen/u);
    expect(orchestrationPermissionProblem({ ...denied, hostCodegen: true }) ?? "").toMatch(/hostCodegen/u);
    expect(orchestrationPermissionProblem({ ...denied, hostCodegen: "false" }) ?? "").toMatch(/hostCodegen/u);
    expect(orchestrationPermissionProblem({ ...denied, hostCodegen: false })).toBeUndefined();
  });

  it("runs the child with --jitless and no --allow-* grant", async () => {
    const { orchestrationChildNodeArgs } = await loadHost();
    expect(orchestrationChildNodeArgs()).toContain("--jitless");
    expect(orchestrationChildNodeArgs(64)).toContain("--jitless");
    expect(orchestrationChildNodeArgs().some((flag) => flag.startsWith("--allow-"))).toBe(false);
  });

  it("offers no host option that selects a launcher, a node binary or a child program", async () => {
    const source = readFileSync(new URL("./orchestration-script-host.ts", import.meta.url), "utf8");
    const options = source.slice(source.indexOf("export interface ChildProcessInterpreterHostOptions"), source.indexOf("/** The node flags of the child"));
    expect(options).not.toMatch(/execPath|ForTests|launcher\??:|bootstrap|source\??:/u);
  });
});

