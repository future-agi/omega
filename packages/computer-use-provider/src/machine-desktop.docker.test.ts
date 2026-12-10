import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  createCommandMachineDriver,
  createMachineExecSandboxProvider,
  createMachineJsonlStore,
  createWarmMachinePool,
  type SandboxProvider,
  type SandboxWorkspace
} from "@omega/core";

import { pngSize } from "./desktop.js";
import { computerUseImageExists } from "./image.js";
import { ComputerFileTransferError } from "./file-transfer.js";
import { SandboxComputerDesktop } from "./sandbox-desktop.js";
import { sandboxExecFromProvider } from "./sandbox-provider-exec.js";

/**
 * A desktop over Core's machine-exec provider: ONE long-lived machine container of the `docker/computer-use` image,
 * started by Core's reference provisioner with the image's own command kept, so Xvfb and the window manager are up.
 * Every desktop command is a `docker exec` into that container.
 *
 *   docker build -t omega-computer-use:local docker/computer-use
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/machine-desktop.docker.test.ts
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image, with the reason printed;
 * OMEGA_REQUIRE_LIVE_CONTAINER_TESTS=1 turns a skip into a failure. No model is called. Each call's wall time is
 * printed as one `MACHINE_DESKTOP_MS` line.
 */

const IMAGE = "omega-computer-use:local";
const ENABLED = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1";
const REQUIRED = process.env.OMEGA_REQUIRE_LIVE_CONTAINER_TESTS === "1";
const IMAGE_PRESENT = ENABLED ? await computerUseImageExists() : false;
if (ENABLED && !IMAGE_PRESENT) {
  const message = `${IMAGE} is not built; run: docker build -t ${IMAGE} docker/computer-use`;
  if (REQUIRED) throw new Error(message);
  console.warn(`skipping the machine desktop test: ${message}`);
}
const LIVE = ENABLED && IMAGE_PRESENT;

const NONCE = `walk-${randomBytes(4).toString("hex")}`;
const PROVISIONER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "node_modules", "@omega", "core", "provisioners", "docker-machine.mjs");
const stateDir = mkdtempSync(path.join(tmpdir(), "omega-machine-desktop-"));
const timings: Record<string, number> = {};

async function timed<T>(name: string, run: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    return await run();
  } finally {
    timings[name] = Math.round(performance.now() - started);
  }
}

function containersOfThisRun(): string[] {
  return execFileSync("docker", ["ps", "-aq", "--filter", `label=omega.machine.nonce=${NONCE}`], { encoding: "utf8" }).split(/\s+/u).filter((id) => id.length > 0);
}

const KEEP_IMAGE_COMMAND = { OMEGA_MACHINE_DOCKER_USER: "1000:1000", OMEGA_MACHINE_DOCKER_KEEP_IMAGE_COMMAND: "1" };

function machinePool(env: Record<string, string>) {
  const driver = createCommandMachineDriver({
    command: process.execPath,
    args: [PROVISIONER],
    isolationClass: "container",
    // The desktop image runs as uid 1000 and keeps its own command (Xvfb and the window manager).
    env,
    timeoutMs: 180_000
  });
  return createWarmMachinePool({
    driver,
    store: createMachineJsonlStore({ filePath: path.join(stateDir, `machines-${randomBytes(3).toString("hex")}.jsonl`) }),
    ownershipNonce: NONCE,
    policies: [{ templateId: IMAGE, region: "local", minWarm: 0, maxWarm: 1 }]
  });
}

afterAll(() => {
  const ids = containersOfThisRun();
  if (ids.length > 0) execFileSync("docker", ["rm", "-f", ...ids], { stdio: "ignore" });
  rmSync(stateDir, { recursive: true, force: true });
  console.log(`MACHINE_DESKTOP_MS ${JSON.stringify(timings)}`);
});

describe.skipIf(!LIVE)("the computer-use desktop over the machine-exec provider", () => {
  it("starts, takes screenshots, types into a terminal, moves a file both ways, refuses a missing file and leaves no container", async () => {
    const pool = machinePool(KEEP_IMAGE_COMMAND);
    let machineId: string | undefined;
    let provider: SandboxProvider | undefined;
    let workspace: SandboxWorkspace | undefined;
    let desktop: SandboxComputerDesktop | undefined;
    try {
      const claim = await timed("claim_machine", () => pool.claim("walk", { templateId: IMAGE, region: "local" }));
      machineId = claim.record.machineId;
      provider = createMachineExecSandboxProvider({ machine: claim.record });
      expect(provider.kind).toBe("machine-exec");
      const machine = provider;
      workspace = await timed("create_workspace", () => machine.createWorkspace());
      const room = workspace;
      // The image's entrypoint starts the display a moment after the container does.
      await timed("display_ready", async () => {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const probe = await machine.exec(room, { command: "test", args: ["-e", "/tmp/omega-desktop-ready"] });
          if (probe.exitCode === 0) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error("the desktop display did not come up");
      });
      desktop = new SandboxComputerDesktop({ exec: sandboxExecFromProvider(machine, room), fileRoot: "/tmp/omega-files" });
      const live = desktop;
      await timed("start", () => live.start());

      const first = await timed("screenshot", () => live.screenshot());
      expect(pngSize(first)).toEqual(live.screen);
      expect(live.screen).toEqual({ width: 1280, height: 800 });

      await timed("open_terminal", () => live.perform({ type: "open_app", app: "terminal" }));
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await timed("type", () => live.perform({ type: "type", text: "echo walk-ok" }));
      await timed("key_return", () => live.perform({ type: "key", keys: "Return" }));
      await new Promise((resolve) => setTimeout(resolve, 500));
      const second = await live.screenshot();
      expect(pngSize(second)).toEqual({ width: 1280, height: 800 });
      // The terminal drew the window and the typed line, so the screen is not the opening one.
      expect(Buffer.from(second).equals(Buffer.from(first))).toBe(false);
      // Proof from inside the machine, not from the picture: the terminal's shell ran what was typed.
      await live.perform({ type: "type", text: "echo walk-ok > /tmp/walk-proof" });
      await live.perform({ type: "key", keys: "Return" });
      await new Promise((resolve) => setTimeout(resolve, 500));
      const proof = await machine.exec(room, { command: "cat", args: ["/tmp/walk-proof"] });
      expect(proof.stdout.trim()).toBe("walk-ok");

      const bytes = randomBytes(1024);
      const sent = await timed("upload_1kib", () => live.uploadFile("walk.bin", bytes));
      expect(sent.size).toBe(1024);
      const got = await timed("download_1kib", () => live.downloadFile("walk.bin"));
      expect(createHash("sha256").update(got.data).digest("hex")).toBe(createHash("sha256").update(bytes).digest("hex"));
      const missing = await live.downloadFile("not-there.bin").then(() => undefined, (cause: unknown) => cause);
      expect(missing).toBeInstanceOf(ComputerFileTransferError);
      expect((missing as ComputerFileTransferError).reason).toBe("not_found");

      await timed("stop", () => live.stop());
      desktop = undefined;
      await timed("destroy_workspace", () => machine.destroyWorkspace(room));
      workspace = undefined;
    } finally {
      if (desktop !== undefined) await desktop.stop().catch(() => undefined);
      if (provider !== undefined && workspace !== undefined) await provider.destroyWorkspace(workspace).catch(() => undefined);
      if (machineId !== undefined) await timed("release_machine", () => pool.release(machineId!));
    }
    expect(containersOfThisRun()).toEqual([]);
  }, 300_000);
  it("a machine started without the option cannot make a workspace, says why, and the teardown still leaves no container", async () => {
    // Without the option the provisioner runs `sleep infinity` in place of the image's command and mounts no /workspaces.
    const pool = machinePool({ OMEGA_MACHINE_DOCKER_USER: "1000:1000" });
    const claim = await pool.claim("walk", { templateId: IMAGE, region: "local" });
    try {
      const provider = createMachineExecSandboxProvider({ machine: claim.record });
      await expect(provider.createWorkspace()).rejects.toThrow(/could not create workspace/u);
    } finally {
      await pool.release(claim.record.machineId);
    }
    expect(containersOfThisRun()).toEqual([]);
  }, 120_000);
});
