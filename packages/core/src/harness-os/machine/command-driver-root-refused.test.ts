import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { createCommandMachineDriver, MachineError } from "../../harness-os-machine.js";

const dir = mkdtempSync(join(tmpdir(), "omega-root-refused-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const provisioner = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "provisioners", "docker-machine.mjs");

async function failure(command: string, args: readonly string[], env: Record<string, string>): Promise<MachineError> {
  const driver = createCommandMachineDriver({ command, args, isolationClass: "container", env });
  try {
    await driver.provision({ machineId: "m-1", spec: { templateId: "omega-computer-use:local", region: "local" }, ownershipNonce: "n" });
  } catch (error) {
    return error as MachineError;
  }
  throw new Error("provision did not fail");
}

describe("a provisioner that refuses a root user", () => {
  it("reaches the caller from Core's own provisioner as provision_failed with detail root_user_refused and no host path", async () => {
    const error = await failure(process.execPath, [provisioner], { OMEGA_MACHINE_DOCKER_KEEP_IMAGE_COMMAND: "1", OMEGA_MACHINE_DOCKER_USER: "root" });
    expect(error).toBeInstanceOf(MachineError);
    expect(error.code).toBe("provision_failed");
    expect(error.detail).toBe("root_user_refused");
    expect(error.message).toContain("non-root user");
    expect(error.message).not.toContain(provisioner);
    expect(error.message).not.toContain(process.execPath);
  });

  it("maps the protocol code the same way for any provisioner that reports it", async () => {
    const script = join(dir, "refuse.mjs");
    writeFileSync(script, `process.stdin.resume();process.stdin.on("end",()=>{process.stdout.write(JSON.stringify({protocol:"omega-machine-provisioner/v1",ok:false,error:{code:"root_user_refused",message:"a non-root user is required"}})+"\\n");process.exit(1)});`);
    const error = await failure(process.execPath, [script], {});
    expect(error.code).toBe("provision_failed");
    expect(error.detail).toBe("root_user_refused");
    expect(error.message).toBe("a non-root user is required");
  });
});
