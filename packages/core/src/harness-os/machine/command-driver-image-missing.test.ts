import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { createCommandMachineDriver, MachineError } from "../../harness-os-machine.js";

const dir = mkdtempSync(join(tmpdir(), "omega-image-missing-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function provisionerThatRefuses(code: string, message: string): string {
  const script = join(dir, `refuse-${code}.mjs`);
  writeFileSync(script, `process.stdin.resume();process.stdin.on("end",()=>{process.stdout.write(JSON.stringify({protocol:"omega-machine-provisioner/v1",ok:false,error:{code:${JSON.stringify(code)},message:${JSON.stringify(message)}}})+"\\n");process.exit(1)});`);
  return script;
}

async function failure(script: string): Promise<MachineError> {
  const driver = createCommandMachineDriver({ command: process.execPath, args: [script], isolationClass: "container" });
  try {
    await driver.provision({ machineId: "m-1", spec: { templateId: "omega-computer-use:local", region: "local" }, ownershipNonce: "n" });
  } catch (error) {
    return error as MachineError;
  }
  throw new Error("provision did not fail");
}

describe("a provisioner that reports a missing image", () => {
  const message = "Machine image omega-computer-use:local is not available here. Build it with: docker build -t omega-computer-use:local docker/computer-use";

  it("reaches the caller as provision_failed with the build command and no host path", async () => {
    const error = await failure(provisionerThatRefuses("image_missing", message));
    expect(error).toBeInstanceOf(MachineError);
    expect(error.code).toBe("provision_failed");
    expect(error.message).toContain("docker build -t omega-computer-use:local docker/computer-use");
    expect(error.message).not.toContain(dir);
    expect(error.message).not.toContain(process.execPath);
  });

  it("keeps the provisioner path in other refusals", async () => {
    const error = await failure(provisionerThatRefuses("driver_error", "boom"));
    expect(error.message).toContain("boom");
    expect(error.message).toContain(process.execPath);
  });
});
