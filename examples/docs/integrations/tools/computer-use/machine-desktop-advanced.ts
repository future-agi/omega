// "Computer use": the machine desktop built from its parts: pool, driver, provider and desktop. createMachineDesktop (machine-desktop.ts) wraps these. Needs Docker and the desktop image: sh docker/computer-use/build.sh. If running the example fails, error.reason names the cause; the reason table in the docs section "A desktop over the machine-exec provider" (computer-use page) says what each one means.
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SandboxComputerDesktop, sandboxExecFromProvider } from "@omega/computer-use-provider";
import {
  createCommandMachineDriver, createMachineExecSandboxProvider,
  createMachineJsonlStore, createWarmMachinePool
} from "@omega/core";

const core = import.meta.resolve("@omega/core");
const provisioner = new URL("../provisioners/docker-machine.mjs", core);

export async function main(image = "omega-computer-use:local") {
  const nonce = `desktop-${randomBytes(4).toString("hex")}`;
  const dir = await mkdtemp(join(tmpdir(), "omega-desktop-"));
  const pool = createWarmMachinePool({
    driver: createCommandMachineDriver({
      command: process.execPath, args: [fileURLToPath(provisioner)], isolationClass: "container",
      env: { // (1)
        OMEGA_MACHINE_DOCKER_USER: "1000:1000", OMEGA_MACHINE_DOCKER_KEEP_IMAGE_COMMAND: "1"
      }
    }),
    store: createMachineJsonlStore({ filePath: join(dir, "machines.jsonl") }),
    ownershipNonce: nonce,
    policies: [{ templateId: image, region: "local", minWarm: 0, maxWarm: 1 }]
  });
  const machine = await pool.claim("me", { templateId: image, region: "local" }); // (2)
  try {
    const provider = createMachineExecSandboxProvider({ machine: machine.record }); // (3)
    const workspace = await provider.createWorkspace();
    try {
      for (let wait = 0; wait < 100; wait += 1) { // (4)
        const probe = { command: "test", args: ["-e", "/tmp/omega-desktop-ready"] };
        const ready = await provider.exec(workspace, probe);
        if (ready.exitCode === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const exec = sandboxExecFromProvider(provider, workspace); // (5)
      const desktop = new SandboxComputerDesktop({ exec });
      try {
        await desktop.start();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { started: false as const, error: message, nonce };
      }
      const png = await desktop.screenshot();
      await desktop.stop();
      return { started: true as const, screen: desktop.screen, screenshotBytes: png.length, nonce };
    } finally {
      await provider.destroyWorkspace(workspace); // (6)
    }
  } finally {
    await pool.release(machine.record.machineId); // (7)
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main());
