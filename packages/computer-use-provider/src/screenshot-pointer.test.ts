import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { MachineDriver, MachineHandle, SandboxProvider, SandboxWorkspace } from "@omega/core";

import type { CommandResult, CommandRunner } from "./command-runner.js";
import { DockerDesktop } from "./docker-desktop.js";
import { createMachineDesktop } from "./machine-desktop.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import { TEST_PNG } from "./test-desktop.test-support.js";

/**
 * Every screen capture draws the mouse pointer, as the frames stream does (ffmpeg `x11grab -draw_mouse 1`): a model that reads
 * a screenshot sees where the pointer is. Each capture is a `scrot` run, directly or inside a capture script; every one of them
 * carries `--pointer`. A script's own `scrot` call is found by running the script with stand-in commands on PATH that log their
 * arguments, so the check reads what the script runs, not its text.
 */

const STUBS = mkdtempSync(join(tmpdir(), "omega-scrot-pointer-"));
const LOG = join(STUBS, "scrot.log");
for (const name of ["scrot", "xdotool", "cat"]) {
  const body = name === "scrot" ? `printf '%s\\0' "$@" >> "${LOG}"; printf '\\n' >> "${LOG}"\n` : "exit 0\n";
  writeFileSync(join(STUBS, name), `#!/bin/sh\n${body}`);
  chmodSync(join(STUBS, name), 0o755);
}
afterAll(() => rmSync(STUBS, { recursive: true, force: true }));

/** The argument lists of every `scrot` that `sh -c <script> ...` runs, with stand-ins for scrot, xdotool and cat. */
function scrotRunsOfScript(args: readonly string[]): string[][] {
  writeFileSync(LOG, "");
  execFileSync("/bin/sh", [...args], { env: { PATH: `${STUBS}:/usr/bin:/bin` }, stdio: ["ignore", "ignore", "ignore"] });
  return readFileSync(LOG, "utf8").split("\n").filter((line) => line.length > 0).map((line) => line.split("\0").filter((arg) => arg.length > 0));
}

/** The `scrot` argument lists a recorded command runs: the command itself, or the ones its capture script runs. */
function scrotRuns(command: string, args: readonly string[]): string[][] {
  if (command === "scrot") return [[...args]];
  if (command === "sh" && args[0] === "-c" && (args[1] ?? "").includes("scrot")) return scrotRunsOfScript(args);
  return [];
}

function dockerStandIn() {
  const runs: string[][] = [];
  const runner: CommandRunner = async (argv) => {
    const at = argv.indexOf("scrot");
    if (argv[0] === "docker" && argv[1] === "exec" && at >= 0) runs.push(argv.slice(at + 1));
    const reply: CommandResult = { code: 0, stdout: at >= 0 ? TEST_PNG : new Uint8Array(), stderr: "", timedOut: false };
    return reply;
  };
  return { runs, desktop: new DockerDesktop({ name: "pointer", runner, readyPollMs: 1 }) };
}

function sandboxStandIn() {
  const runs: string[][] = [];
  const exec: SandboxExec = async (command, args) => {
    runs.push(...scrotRuns(command, args));
    if (command === "xdotool" && args[0] === "getdisplaygeometry") return { exitCode: 0, stdout: new TextEncoder().encode("1280 800\n"), stderr: "" };
    if (command === "xdotool" && args[0] === "getmouselocation") return { exitCode: 0, stdout: new TextEncoder().encode("X=640\nY=400\nSCREEN=0\nWINDOW=1\n"), stderr: "" };
    const frame = command === "cat" || command === "sh";
    return { exitCode: 0, stdout: frame ? TEST_PNG : new Uint8Array(), stderr: "" };
  };
  return { runs, desktop: new SandboxComputerDesktop({ exec }) };
}

/** A machine whose display is up and whose captures return a PNG, collecting the `scrot` runs of every command the desktop sends it. */
function machineStandIn() {
  const runs: string[][] = [];
  const driver: MachineDriver = {
    kind: "stand-in", isolationClass: "container",
    async provision(request) { return { machineId: request.machineId, providerRef: "ref-1", running: true } satisfies MachineHandle; },
    async probe() { return { running: true, exists: true }; },
    async terminate() { /* nothing to remove */ }
  };
  const workspace = { workspaceId: "w-1", rootDir: "/workspaces/w-1" } as unknown as SandboxWorkspace;
  const wrapped = (bytes: Uint8Array) => `${Buffer.from(bytes).toString("base64")}\n#${bytes.length} 0\n`;
  const reply = (stdout: string) => ({ exitCode: 0, stdout, stderr: "", timedOut: false, truncated: false });
  const provider = {
    kind: "machine-exec",
    async createWorkspace() { return workspace; },
    async exec(_workspace: unknown, input: { command: string; args?: readonly string[] }) {
      const args = input.args ?? [];
      if (args[2] === "omega-desktop-wait") return reply("1280 800\n");
      const [, , , , command, ...rest] = args as string[];
      if (command === undefined) return reply(wrapped(new Uint8Array()));
      runs.push(...scrotRuns(command, rest));
      if (command === "xdotool" && rest[0] === "getmouselocation") return reply(wrapped(new TextEncoder().encode("X=640\nY=400\nSCREEN=0\nWINDOW=1\n")));
      return reply(wrapped(command === "cat" || command === "sh" ? TEST_PNG : new Uint8Array()));
    },
    async collectArtifacts() { return []; },
    async destroyWorkspace() { /* nothing to remove */ }
  } as unknown as SandboxProvider;
  return { runs, open: () => createMachineDesktop({ image: "i", user: "1000:1000", driver, createProvider: () => provider, pollMs: 1 }) };
}

function expectEveryRunDrawsThePointer(runs: readonly string[][], count: number): void {
  expect(runs).toHaveLength(count);
  for (const run of runs) expect(run).toContain("--pointer");
}

describe("screen captures draw the mouse pointer", () => {
  it("DockerDesktop: screenshot and zoom run scrot with --pointer", async () => {
    const { runs, desktop } = dockerStandIn();
    await desktop.start();
    await desktop.screenshot();
    await desktop.zoom([4, 8, 16, 20]).catch(() => undefined); // the stand-in's PNG is not the region's size; the scrot run is what counts
    expectEveryRunDrawsThePointer(runs, 2);
  });

  it("SandboxComputerDesktop: screenshot and zoom run scrot with --pointer", async () => {
    const { runs, desktop } = sandboxStandIn();
    await desktop.start();
    await desktop.screenshot();
    await desktop.zoom([4, 8, 16, 20]).catch(() => undefined);
    expectEveryRunDrawsThePointer(runs, 2);
  });

  it("SandboxComputerDesktop: the capture after an input (performAndCapture) runs scrot with --pointer", async () => {
    const { runs, desktop } = sandboxStandIn();
    await desktop.start();
    await desktop.performAndCapture({ type: "move", x: 10, y: 20 });
    expectEveryRunDrawsThePointer(runs, 1);
  });

  it("machine desktop: screenshot, zoom and the capture after an input run scrot with --pointer", async () => {
    const stand = machineStandIn();
    const made = await stand.open();
    try {
      const desktop = made.desktop as SandboxComputerDesktop;
      await desktop.screenshot();
      await desktop.zoom([4, 8, 16, 20]).catch(() => undefined);
      await desktop.performAndCapture({ type: "move", x: 10, y: 20 });
      expectEveryRunDrawsThePointer(stand.runs, 3);
    } finally {
      await made.close();
    }
  });
});
