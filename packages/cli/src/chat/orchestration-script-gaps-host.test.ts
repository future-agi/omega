import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ORCHESTRATION_IPC_FROM_CHILD_CAPS } from "./orchestration-script-ipc.js";
import {
  bwrapOrchestrationLauncher, ORCHESTRATION_SECCOMP_AUDIT_ARCH, orchestrationBwrapSeccompProgram, probeOrchestrationLauncher
} from "./orchestration-script-launcher.js";
import {
  dockerOrchestrationArgs, ORCHESTRATION_DOCKER_DEADLINE_LABEL, probeDockerOrchestrationLauncher
} from "./orchestration-script-launcher-docker.js";
import { ORCHESTRATION_CHILD_OS_LIMITS } from "./orchestration-script-limits.js";

interface Container {
  readonly id: string;
  readonly name: string;
  readonly deadline: string;
}

const fake = vi.hoisted(() => ({
  home: "/",
  accessibleInSandbox: ["/"],
  probeTargets: [] as { path: string; onHost: boolean }[],
  containers: [] as Container[],
  dockerCalls: [] as string[][]
}));

vi.mock("node:os", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:os")>(), homedir: () => fake.home
}));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    statSync: (file: import("node:fs").PathLike) => path.basename(String(file)) === "docker"
      ? { isFile: () => true, mode: 0o755, uid: 0 }
      : fs.statSync(file),
    accessSync: (file: import("node:fs").PathLike, mode?: number) => {
      if (path.basename(String(file)) !== "docker") fs.accessSync(file, mode);
    }
  };
});

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: (file: string, args: string[]) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdin, stdout, stderr, stdio: [stdin, stdout, stderr, new PassThrough()], exitCode: null as number | null, signalCode: null,
      kill: () => true
    });
    let input = "";
    stdin.on("data", (chunk: Buffer) => { input += chunk.toString("utf8"); });
    stdin.on("end", () => {
      if (path.basename(file) === "bwrap") {
        const { home } = JSON.parse(input) as { home: string };
        fake.probeTargets.push({ path: home, onHost: existsSync(home) });
        const membership = fake.accessibleInSandbox.includes(home) ? "read" : "blocked";
        stdout.write(`${JSON.stringify({ probe: "omega-orchestration-launcher", env: 0, home: membership })}\n`);
      } else if (path.basename(file) === "docker") {
        fake.dockerCalls.push([...args]);
        if (args[0] === "ps") {
          const format = args[args.indexOf("--format") + 1] ?? "";
          const nameFilter = args.find((arg) => arg.startsWith("name="))?.slice("name=".length);
          const selected = nameFilter === undefined ? fake.containers : fake.containers.filter((row) => new RegExp(nameFilter, "u").test(`/${row.name}`));
          stdout.write(selected.map(({ id, name, deadline }) => format
            .replace("{{.ID}}", id).replace("{{.Names}}", name)
            .replace(`{{.Label "${ORCHESTRATION_DOCKER_DEADLINE_LABEL}"}}`, deadline)).join("\n") + "\n");
        } else if (args[0] === "image") {
          // Stop after the sweep; the test has no interest in starting a Docker probe container.
          stderr.write("fixture stops after sweep\n");
          child.exitCode = 1;
        }
      } else {
        stderr.write(`unexpected fixture command: ${file}\n`);
        child.exitCode = 1;
      }
      child.exitCode ??= 0;
      stdout.end();
      stderr.end();
      child.emit("close", child.exitCode, null);
    });
    return child;
  }
}));

beforeEach(() => {
  fake.home = "/";
  fake.accessibleInSandbox = ["/"];
  fake.probeTargets.length = 0;
  fake.containers.length = 0;
  fake.dockerCalls.length = 0;
});

afterEach(() => vi.restoreAllMocks());

// Minimal classic-BPF evaluator for the no-argument syscall checks, over the actual program sent to bwrap.
function syscallResult(arch: "x64" | "arm64", nr: number): number {
  const bytes = orchestrationBwrapSeccompProgram(arch);
  let acc = 0;
  for (let pc = 0; pc * 8 < bytes.length; pc += 1) {
    const offset = pc * 8;
    const k = bytes.readUInt32LE(offset + 4);
    switch (bytes.readUInt16LE(offset)) {
      case 0x20: acc = k === 4 ? ORCHESTRATION_SECCOMP_AUDIT_ARCH[arch] : k === 0 ? nr : 0; break;
      case 0x15: pc += bytes.readUInt8(offset + (acc === k ? 2 : 3)); break;
      case 0x35: pc += bytes.readUInt8(offset + (acc >= k ? 2 : 3)); break;
      case 0x54: acc = (acc & k) >>> 0; break;
      case 0x06: return k;
      default: throw new Error(`unexpected bwrap BPF opcode at instruction ${pc}`);
    }
  }
  throw new Error("bwrap BPF program did not return a decision");
}

it.each([
  {
    arch: "x64" as const,
    calls: { shmget: 29, shmat: 30, shmctl: 31, shmdt: 67, semget: 64, semop: 65, semctl: 66, semtimedop: 220, msgget: 68, msgsnd: 69, msgrcv: 70, msgctl: 71 }
  },
  {
    arch: "arm64" as const,
    calls: { shmget: 194, shmat: 196, shmctl: 195, shmdt: 197, semget: 190, semop: 193, semctl: 191, semtimedop: 192, msgget: 186, msgsnd: 189, msgrcv: 188, msgctl: 187 }
  }
])("HOST-a denies SysV IPC in the $arch bwrap program", ({ arch, calls }) => {
  const decisions = Object.fromEntries(Object.entries(calls).map(([name, nr]) => [name, syscallResult(arch, nr)]));
  expect(decisions).toEqual(Object.fromEntries(Object.keys(calls).map((name) => [name, 0x0005_0001])));
});

const bwrap = () => bwrapOrchestrationLauncher({ bwrap: "/usr/bin/bwrap", node: "/opt/node", prlimit: "/usr/bin/prlimit", binds: [] }, "x64");

it("HOST-b accepts a confined bwrap root when the real home is /", async () => {
  fake.home = "/";
  expect(await probeOrchestrationLauncher(bwrap())).toEqual({ ok: true });
  expect(fake.probeTargets).toHaveLength(1);
  expect(fake.probeTargets[0]?.path).not.toBe("/");
  expect(fake.probeTargets[0]?.onHost).toBe(true);
});

it("HOST-b still tests the actual home and refuses a launcher that leaks it", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "omega-probe-home-"));
  try {
    fake.home = home;
    fake.accessibleInSandbox.push(realpathSync(home));
    expect(await probeOrchestrationLauncher(bwrap())).toMatchObject({ ok: false, message: expect.stringContaining('"home":"read"') });
    expect(fake.probeTargets).toEqual([{ path: realpathSync(home), onHost: true }]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const OWN_ID = "a".repeat(64);
const FOREIGN_ID = "b".repeat(64);
const ownName = `omega-orchestration-${"a".repeat(24)}`;
const removals = () => fake.dockerCalls.filter((args) => args[0] === "rm");

async function runSweep(): Promise<void> {
  expect(await probeDockerOrchestrationLauncher()).toMatchObject({ ok: false, message: expect.stringContaining("fixture stops after sweep") });
  expect(fake.dockerCalls.some((args) => args[0] === "ps")).toBe(true);
}

it("HOST-c removes only expired Omega-prefixed containers, even if a foreign container has the same labels", async () => {
  fake.containers.push(
    { id: OWN_ID, name: ownName, deadline: "1" },
    { id: FOREIGN_ID, name: `other-${ownName}`, deadline: "1" }
  );
  await runSweep();
  expect(removals()).toEqual([["rm", "--force", "--", OWN_ID]]);
});

it("HOST-c does not expire a fresh Omega container when the wall clock jumps forward", async () => {
  const initial = Date.now();
  const wall = vi.spyOn(Date, "now").mockReturnValue(initial);
  const args = dockerOrchestrationArgs({ nodeArgs: [], bootstrapSource: "", limits: ORCHESTRATION_CHILD_OS_LIMITS }, "/fixture/seccomp", ownName);
  const deadline = args.find((arg) => arg.startsWith(`${ORCHESTRATION_DOCKER_DEADLINE_LABEL}=`))?.split("=")[1];
  if (deadline === undefined) throw new Error("Docker launch did not label its deadline");
  fake.containers.push({ id: OWN_ID, name: ownName, deadline });
  wall.mockReturnValue(initial + 24 * 60 * 60 * 1000);
  await runSweep();
  expect(removals()).toEqual([]);
});

it("HOST-d documents the exact child-to-host byte cap in the IPC TSDoc and the public IPC section", () => {
  const source = readFileSync(new URL("./orchestration-script-ipc.ts", import.meta.url), "utf8");
  const publicDoc = readFileSync(new URL("../../../../docs/public-docs/reference/orchestration-script-sandbox.md", import.meta.url), "utf8");
  const tsDoc = source.match(/Caps on a message from the child to the host:([^\n]+)/u)?.[1];
  const ipcSection = publicDoc.split("## Messages between the chat and the child")[1]?.split("\n## ")[0];
  const publicCap = ipcSection?.match(/messages from the child[^.]*?(?=, messages to the child|\.)/iu)?.[0];
  const declaredLimit = (text: string | undefined): number | undefined => {
    const match = text?.match(/(\d+)\s*(MiB|KiB|bytes)\b/u);
    return match === undefined || match === null ? undefined : Number(match[1]) * (match[2] === "MiB" ? 2 ** 20 : match[2] === "KiB" ? 2 ** 10 : 1);
  };
  expect.soft(declaredLimit(tsDoc), "IPC TSDoc byte cap").toBe(ORCHESTRATION_IPC_FROM_CHILD_CAPS.maxMessageBytes);
  expect(declaredLimit(publicCap), "public IPC section byte cap").toBe(ORCHESTRATION_IPC_FROM_CHILD_CAPS.maxMessageBytes);
});
