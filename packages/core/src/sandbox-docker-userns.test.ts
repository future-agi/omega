// Fake Docker CLI only: the executable is a stand-in and LocalSandbox.run plays the daemon.
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DockerSandbox, LocalSandbox, type SandboxCommandResult, type SandboxRunCommand } from "./index.js";
import * as preflight from "./sandbox-docker-preflight.js";

const originalRun = LocalSandbox.prototype.run;
const scratch: string[] = [];
const ID = "a".repeat(64);
const IMAGE = "unused:userns";
const INFO = ["info", "--format", "{{json .SecurityOptions}}"];
const INSPECT = ["container", "inspect", "--format", "[{{json .Id}},{{json .Config.Labels}},{{json .State}}]", ID];
const USER_COMMAND = { command: "sh", args: ["-c", "echo user-command"] };
const ok = (stdout = ""): SandboxCommandResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false, timeoutMs: 5_000 });
const refusal = (root: string) => `DockerSandbox root ${root} is not usable on this Docker daemon: it runs with ` +
  "user-namespace remapping (userns-remap), so a container running as your user is a different user on the host " +
  "and cannot read or write the folder. Set userNamespace: \"host\" in the sandbox policy to run its containers in " +
  "the host's user namespace as your user, or use a Docker daemon without userns-remap.";

afterEach(async () => {
  LocalSandbox.prototype.run = originalRun;
  vi.restoreAllMocks();
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
});

type DockerResponse = (command: SandboxRunCommand) => Promise<SandboxCommandResult>;

async function fixture(info: SandboxCommandResult | DockerResponse = ok('["name=userns"]'), probe: number | DockerResponse = 0) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-docker-userns-")));
  scratch.push(dir);
  const root = path.join(dir, "root");
  await mkdir(root, { mode: 0o700 });
  const docker = path.join(dir, "docker");
  await writeFile(docker, "#!/bin/sh\nexit 99\n");
  await chmod(docker, 0o755);
  const daemon = { calls: [] as SandboxRunCommand[], present: false, probes: new Set<string>(), probeNames: [] as string[], failProbeRemove: false };
  let labels: Record<string, string> = {};
  let inspections = 0;
  let started!: () => void;
  let finishStart: ((result: SandboxCommandResult) => void) | undefined;
  let startEntered: Promise<void>;
  LocalSandbox.prototype.run = async function (this: LocalSandbox, command: SandboxRunCommand) {
    if (command.command !== docker) return originalRun.call(this, command);
    const args = [...(command.args ?? [])];
    // Hold the attach until its running-state inspection, making the BASE sequence deterministic.
    if (args[0] === "container" && daemon.present && ++inspections > 1) await startEntered;
    daemon.calls.push(command);
    if (args[0] === "create") {
      daemon.present = true;
      inspections = 0;
      labels = {};
      startEntered = new Promise<void>((resolve) => { started = resolve; });
      args.forEach((arg, index) => {
        if (arg !== "--label") return;
        const [key, ...value] = args[index + 1]!.split("=");
        labels[key!] = value.join("=");
      });
      return ok(`${ID}\n`);
    }
    if (args[0] === "container" && args[1] === "inspect") {
      if (!daemon.present) return { ...ok(), exitCode: 1, stderr: "Error: No such container: fixture" };
      if (inspections > 1) finishStart?.(ok("user-command\n"));
      return ok(JSON.stringify([ID, labels, { Running: inspections > 1, Paused: false }]));
    }
    if (args[0] === "cp") {
      expect(existsSync(path.join(root, path.posix.basename(args[1]!)))).toBe(true);
      return ok("probe.tar");
    }
    if (args[0] === "info") return typeof info === "function" ? info(command) : info;
    if (args[0] === "run") {
      const name = args.includes("--name") ? args[args.indexOf("--name") + 1]! : "anonymous-probe";
      daemon.probeNames.push(name);
      daemon.probes.add(name);
      const result = typeof probe === "number" ? { ...ok(), exitCode: probe } : await probe(command);
      // A stopped CLI leaves its daemon container behind; a completed --rm probe is already gone.
      if (!result.timedOut && result.cancelled !== true) daemon.probes.delete(name);
      return result;
    }
    if (args[0] === "start") {
      return new Promise<SandboxCommandResult>((resolve) => { finishStart = resolve; started(); });
    }
    if (args[0] === "rm") {
      const target = args[args.length - 1]!;
      if (target === ID) { daemon.present = false; return ok(); }
      if (daemon.failProbeRemove && daemon.probes.has(target)) return { ...ok(), exitCode: 1, stderr: "Error response from daemon: removal stuck" };
      if (daemon.probes.delete(target)) return ok();
      return { ...ok(), exitCode: 1, stderr: `Error: No such container: ${target}` };
    }
    throw new Error(`Unexpected fake Docker call: ${JSON.stringify(args)}`);
  };
  const sandbox = new DockerSandbox({ mode: "docker", image: IMAGE, root, network: "none", inheritEnv: false,
    containerWorkspaceRoot: "/src", dockerExecutable: docker, timeoutMs: 10_000 });
  return { root, docker, daemon, sandbox };
}

function calls(daemon: { calls: SandboxRunCommand[] }): string[][] {
  return daemon.calls.map((command) => [...(command.args ?? [])]);
}

function normalized(daemon: { calls: SandboxRunCommand[] }): string[][] {
  return calls(daemon).map((args) => args.map((arg) => arg
    .replace(/^omega-docker-sandbox-[a-f0-9]{32}$/, "omega-docker-sandbox-<run>")
    .replace(/^omega-userns-probe-[a-f0-9]{32}$/, "omega-userns-probe-<id>")
    .replace(/^(com\.futureagi\.omega\.docker-sandbox(?:-run)?=)[a-f0-9]{32}$/, "$1<id>")
    .replace(/\.omega-mount-probe-[a-f0-9]{16}$/, ".omega-mount-probe-<id>")));
}

// Literal argv sequence on BASE 073ab85f24a7462a9434286a5bcdb5a4f6de74cc; only random identities are normalized.
function baseCalls(root: string, visibility = true): string[][] {
  return [
    ["create", "--name", "omega-docker-sandbox-<run>",
      "--label", "com.futureagi.omega.docker-sandbox=<id>", "--label", "com.futureagi.omega.docker-sandbox-run=<id>",
      "--init", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "256",
      "--tmpfs", "/tmp:rw,nosuid,nodev,size=256m", "--network", "none", "--user", `${process.getuid!()}:${process.getgid!()}`,
      "--env", "HOME=/tmp", "-v", `${root}:/src`, "-w", "/src", IMAGE, "sh", "-c", "echo user-command"],
    INSPECT,
    ...(visibility ? [["cp", `${ID}:/src/.omega-mount-probe-<id>`, "-"]] : []),
    ["start", "--attach", ID], INSPECT, ["rm", "-f", "-v", ID], INSPECT
  ];
}

function accessArgs(root: string): string[] {
  return ["run", "--rm", "--name", "omega-userns-probe-<id>", "--user", `${process.getuid!()}:${process.getgid!()}`, "--network", "none", "--read-only",
    "-v", `${root}:/src`, "--entrypoint", "sh", IMAGE, "-c", 'test -r "$1" && test -w "$1" && test -x "$1"', "probe", "/src"];
}

function expectProbeCleanup(daemon: Awaited<ReturnType<typeof fixture>>["daemon"], id: string): void {
  expect(daemon.probeNames, `${id}: one reserved probe`).toHaveLength(1);
  const name = daemon.probeNames[0]!;
  expect(name, `${id}: unique reserved name`).toMatch(/^omega-userns-probe-[a-f0-9]{32}$/);
  expect(calls(daemon).filter((args) => args[0] === "rm"), `${id}: remove probe separately from command`).toEqual([
    ["rm", "-f", name], ["rm", "-f", "-v", ID]
  ]);
  const removal = daemon.calls.find((command) => command.args?.[0] === "rm" && command.args.includes(name))!;
  expect(removal.timeoutMs, `${id}: bounded cleanup`).toBeGreaterThan(0);
  expect(removal.timeoutMs).toBeLessThanOrEqual(5_000);
  expect(removal.signal, `${id}: cleanup survives cancellation`).toBeUndefined();
  expect(daemon.probes.size, `${id}: no probe remains`).toBe(0);
  expect(daemon.present, `${id}: no command container remains`).toBe(false);
  expect(calls(daemon).some((args) => args[0] === "start"), `${id}: command never starts`).toBe(false);
}

describe.skipIf(process.platform === "win32")("DockerSandbox userns preflight", () => {
  it.each([
    "[]",
    '["name=apparmor","name=seccomp,profile=builtin","name=cgroupns"]',
    '["name=userns-other","other=name=userns","name=usernsx",null,7]'
  ])("PDK-NO-REMAP-UNCHANGED: %s", async (securityOptions) => {
    const { root, docker, daemon, sandbox } = await fixture(ok(securityOptions), 1);
    await expect(sandbox.run(USER_COMMAND)).resolves.toMatchObject({ exitCode: 0, stdout: "user-command\n" });
    const expected = baseCalls(root);
    expected.unshift(INFO); // asked before the first create, to choose --user
    expect(normalized(daemon), "PDK-NO-REMAP-UNCHANGED: BASE argv plus exactly one info").toEqual(expected);
    await expect(sandbox.run(USER_COMMAND)).resolves.toMatchObject({ exitCode: 0 });
    expect(normalized(daemon)).toEqual([...expected, INFO, ...baseCalls(root, false)]); // the daemon mode is read at every start
    expect(daemon.calls.every((command) => command.command === docker)).toBe(true);
    const info = daemon.calls.find((command) => command.args?.[0] === "info")!;
    expect(info.timeoutMs).toBeGreaterThan(0);
    expect(info.timeoutMs).toBeLessThanOrEqual(5_000);
    expect(await readdir(root)).toEqual([]);
  });

  it.each(["name=userns", "name=userns,mode=private"])("PDK-REMAP-PROBE-DENIED-REFUSES: %s", async (option) => {
    const { root, daemon, sandbox } = await fixture(ok(JSON.stringify([option])), 1);
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const error: unknown = await sandbox.run(USER_COMMAND).then(() => undefined, (caught: unknown) => caught);
      expect(error, "PDK-REMAP-PROBE-DENIED-REFUSES: refuses before start").toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(AggregateError);
      expect((error as Error).message).toBe(refusal(root));
      expect(daemon.present).toBe(false);
    }
    const message = (preflight as unknown as Record<string, unknown>)["remappedDockerRootMessage"];
    expect(message, "PDK-REMAP-PROBE-DENIED-REFUSES: exported message").toBeTypeOf("function");
    expect((message as (root: string) => string)(root)).toBe(refusal(root));
    expect(calls(daemon).filter((args) => args[0] === "info"), "asked at every start").toEqual([INFO, INFO]);
    expect(normalized(daemon).filter((args) => args[0] === "run")).toEqual([accessArgs(root), accessArgs(root)]);
    expect(new Set(daemon.probeNames).size).toBe(2);
    expect(daemon.probes.size).toBe(0);
    expect(calls(daemon).filter((args) => args[0] === "start")).toEqual([]);
    expect(calls(daemon).filter((args) => args[0] === "rm")).toEqual([["rm", "-f", "-v", ID], ["rm", "-f", "-v", ID]]);
    expect(await readdir(root)).toEqual([]);
  });

  it("PDK-REMAP-PROBE-OK-RUNS: access beats mode bits and is cached", async () => {
    const { root, daemon, sandbox } = await fixture();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(sandbox.run(USER_COMMAND)).resolves.toMatchObject({ exitCode: 0, stdout: "user-command\n" });
    }
    expect(normalized(daemon).filter((args) => args[0] === "run"), "PDK-REMAP-PROBE-OK-RUNS: one access probe").toEqual([accessArgs(root)]);
    expect(calls(daemon).filter((args) => args[0] === "info"), "asked at every start").toEqual([INFO, INFO]);
    const expected = baseCalls(root);
    expected.splice(3, 0, accessArgs(root));
    expected.unshift(INFO); // asked before the first create, to choose --user
    expect(normalized(daemon)).toEqual([...expected, INFO, ...baseCalls(root, false)]); // the daemon mode is read at every start
    expect(daemon.present).toBe(false);
    expect(await readdir(root)).toEqual([]);
  });

  it.each([0o700, 0o706, 0o705, 0o703, 0o777])("PDK-REMAP-NO-SH-FALLBACK: mode %i", async (mode) => {
    const { root, daemon, sandbox } = await fixture(ok('["name=userns"]'), 127);
    await chmod(root, mode);
    const settled = await sandbox.run(USER_COMMAND).then((result) => ({ result, error: undefined }),
      (error: unknown) => ({ result: undefined, error }));
    if ((mode & 0o007) !== 0o007) {
      expect(settled.error, "PDK-REMAP-NO-SH-FALLBACK: private root refuses").toBeInstanceOf(Error);
      expect((settled.error as Error).message).toBe(refusal(root));
      expect(calls(daemon).some((args) => args[0] === "start")).toBe(false);
    } else {
      expect(settled.error).toBeUndefined();
      expect(settled.result).toMatchObject({ exitCode: 0, stdout: "user-command\n" });
    }
    expect(normalized(daemon).filter((args) => args[0] === "run"), "PDK-REMAP-NO-SH-FALLBACK: attempted access probe").toEqual([accessArgs(root)]);
    // Exit 127 is ambiguous, but --rm already removed this fixture's probe: accept "No such container".
    expect(normalized(daemon).filter((args) => args[0] === "rm")).toEqual([
      ["rm", "-f", "omega-userns-probe-<id>"], ["rm", "-f", "-v", ID]
    ]);
    expect(daemon.probes.size).toBe(0);
    expect(daemon.present).toBe(false);
    expect(await readdir(root)).toEqual([]);
  });

  it.each([
    { label: "nonzero", result: { ...ok('["name=userns"]'), exitCode: 1 } },
    { label: "unparsable", result: ok("not JSON") },
    { label: "not an array", result: ok('{"option":"name=userns"}') },
    { label: "null", result: ok("null") }
  ])("PDK-INFO-FAILS-UNCHANGED: $label", async ({ result }) => {
    const { root, daemon, sandbox } = await fixture(result, 1);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(sandbox.run(USER_COMMAND)).resolves.toMatchObject({ exitCode: 0 });
    }
    const expected = baseCalls(root);
    expected.unshift(INFO); // asked before the first create, to choose --user
    expect(normalized(daemon), "PDK-INFO-FAILS-UNCHANGED: detection failure is asked again at the next start, without extra probes").toEqual([
      ...expected, INFO, ...baseCalls(root, false)
    ]);
  });

  it("PDK-INFO-TIMEOUT-FAILS-OPEN: detection cap leaves budget and a timeout is not remembered", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { root, daemon, sandbox } = await fixture(async (command) => {
      expect(command.timeoutMs, "PDK-INFO-TIMEOUT-FAILS-OPEN: detection has its own cap").toBe(5_000);
      // Model a slow info call past its own cap, not the 10-second lifecycle deadline.
      now += command.timeoutMs! + 1;
      return { ...ok('["name=userns"]'), exitCode: 124, timedOut: true, timeoutMs: command.timeoutMs! };
    }, 1);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(sandbox.run(USER_COMMAND), "PDK-INFO-TIMEOUT-FAILS-OPEN: command still runs").resolves.toMatchObject({
        exitCode: 0, stdout: "user-command\n", timedOut: false
      });
    }
    const expected = baseCalls(root);
    expected.unshift(INFO); // asked before the first create, to choose --user
    expect(normalized(daemon), "PDK-INFO-TIMEOUT-FAILS-OPEN: BASE calls plus one detection per start").toEqual([
      ...expected, INFO, ...baseCalls(root, false)
    ]);
    expect(daemon.probes.size).toBe(0);
    expect(await readdir(root)).toEqual([]);
  });

  it("PDK-PROBE-CLEANUP-TIMEOUT: removes the probe after the lifecycle deadline", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { root, daemon, sandbox } = await fixture(ok('["name=userns"]'), async (command) => {
      now += command.timeoutMs! + 1;
      return { ...ok(), exitCode: 124, timedOut: true };
    });
    await expect(sandbox.run({ ...USER_COMMAND, timeoutMs: 2_000 }), "PDK-PROBE-CLEANUP-TIMEOUT: stopped result").resolves.toMatchObject({
      exitCode: 124, timedOut: true, timeoutMs: 2_000
    });
    expectProbeCleanup(daemon, "PDK-PROBE-CLEANUP-TIMEOUT");
    expect(await readdir(root)).toEqual([]);
  });

  it("PDK-PROBE-CLEANUP-ABORT: removes the probe without the cancelled signal", async () => {
    const controller = new AbortController();
    const { root, daemon, sandbox } = await fixture(ok('["name=userns"]'), async (command) => {
      expect(command.signal).toBe(controller.signal);
      controller.abort();
      return { ...ok(), exitCode: 130, cancelled: true };
    });
    await expect(sandbox.run({ ...USER_COMMAND, timeoutMs: 2_000, signal: controller.signal }),
      "PDK-PROBE-CLEANUP-ABORT: stopped result").resolves.toMatchObject({
      exitCode: 130, timedOut: false, cancelled: true, timeoutMs: 2_000
    });
    expectProbeCleanup(daemon, "PDK-PROBE-CLEANUP-ABORT");
    expect(await readdir(root)).toEqual([]);
  });

  it("PDK-PROBE-CLEANUP-FAILURE-REPORTED: abort: a failed probe removal is reported, not turned into cancellation", async () => {
    const controller = new AbortController();
    const { daemon, sandbox } = await fixture(ok('["name=userns"]'), async () => {
      controller.abort();
      return { ...ok(), exitCode: 130, cancelled: true };
    });
    daemon.failProbeRemove = true;
    await expect(sandbox.run({ ...USER_COMMAND, timeoutMs: 2_000, signal: controller.signal }),
      "PDK-PROBE-CLEANUP-FAILURE-REPORTED: abort").rejects.toThrow(/Could not remove DockerSandbox userns probe omega-userns-probe-[a-f0-9]{32}/);
  });

  it("PDK-PROBE-CLEANUP-FAILURE-REPORTED: deadline: a failed probe removal is reported, not turned into a timeout", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { daemon, sandbox } = await fixture(ok('["name=userns"]'), async (command) => {
      now += command.timeoutMs! + 1;
      return { ...ok(), exitCode: 124, timedOut: true };
    });
    daemon.failProbeRemove = true;
    await expect(sandbox.run({ ...USER_COMMAND, timeoutMs: 2_000 }),
      "PDK-PROBE-CLEANUP-FAILURE-REPORTED: deadline").rejects.toThrow(/Could not remove DockerSandbox userns probe omega-userns-probe-[a-f0-9]{32}/);
  });

  it.each(["timeout", "abort"] as const)("PDK-PROBE-BOUNDED: %s", async (stop) => {
    const controller = new AbortController();
    const { root, daemon, sandbox } = await fixture(ok('["name=userns"]'), async (command) => {
      expect(command.timeoutMs).toBeGreaterThan(0);
      expect(command.timeoutMs).toBeLessThanOrEqual(2_000);
      expect(command.signal).toBe(controller.signal);
      if (stop === "timeout") return { ...ok(), exitCode: 124, timedOut: true };
      return new Promise<SandboxCommandResult>((resolve, reject) => {
        const guard = setTimeout(() => reject(new Error("PDK-PROBE-BOUNDED: abort was not forwarded")), 1_000);
        command.signal!.addEventListener("abort", () => {
          clearTimeout(guard);
          resolve({ ...ok(), exitCode: 130, cancelled: true });
        }, { once: true });
        controller.abort();
      });
    });
    const result = await sandbox.run({ ...USER_COMMAND, timeoutMs: 2_000, signal: controller.signal });
    expect(result, "PDK-PROBE-BOUNDED: stopped result, not user command").toMatchObject(stop === "timeout"
      ? { exitCode: 124, timedOut: true, timeoutMs: 2_000 }
      : { exitCode: 130, timedOut: false, cancelled: true, timeoutMs: 2_000 });
    expect(normalized(daemon).filter((args) => args[0] === "run")).toEqual([accessArgs(root)]);
    expect(calls(daemon).some((args) => args[0] === "start")).toBe(false);
    expect(daemon.present).toBe(false);
    expect(await readdir(root)).toEqual([]);
  });
});
