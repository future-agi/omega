import { describe, expect, it } from "vitest";

import { createCommandMachineDriver, MachineError } from "../../harness-os-machine.js";

const text = "Zürich 咖啡 🏢";

/** A provisioner that writes `bytes` one at a time, so every character of several bytes arrives in pieces. */
async function failure(
  stream: "stdout" | "stderr",
  bytes: Buffer,
  exitCode: number,
): Promise<MachineError> {
  const script = `const bytes=Buffer.from("${bytes.toString("hex")}","hex");let i=0;const timer=setInterval(()=>{if(i<bytes.length)process.${stream}.write(bytes.subarray(i,++i));else{clearInterval(timer);process.exitCode=${exitCode}}},5);`;
  const driver = createCommandMachineDriver({
    command: process.execPath,
    args: ["-e", script],
    isolationClass: "container",
  });
  try {
    await driver.provision({
      machineId: "m-1",
      spec: { templateId: "omega-computer-use:local", region: "local" },
      ownershipNonce: "n",
    });
  } catch (error) {
    return error as MachineError;
  }
  throw new Error("provision did not fail");
}

describe("a provisioner whose output arrives in pieces", () => {
  it("keeps the characters of its answer whole", async () => {
    const answer = {
      protocol: "omega-machine-provisioner/v1",
      ok: false,
      error: { code: "root_user_refused", message: text },
    };
    const error = await failure("stdout", Buffer.from(JSON.stringify(answer)), 1);
    expect(error).toBeInstanceOf(MachineError);
    expect(error.message).toBe(text);
  });

  it("keeps the characters of its error output whole, and shows that the last one was cut", async () => {
    const error = await failure(
      "stderr",
      Buffer.concat([Buffer.from(text), Buffer.from([0xe5])]),
      1,
    );
    expect(`${error.message} ${error.detail ?? ""}`).toContain(`${text}\uFFFD`);
  });
});
