import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createCommandMachineDriver, type MachineDriver, type MachineProvisionRequest } from "@omega/core";

import { computerUseImageExists } from "./image.js";
import { createMachineDesktop } from "./machine-desktop.js";

/**
 * A machine desktop that cannot be made says why with a typed error and leaves no container: the image is absent or the
 * user is root. (A display that never comes up is covered with stand-ins in machine-desktop.test.ts.)
 *
 *   sh docker/computer-use/build.sh
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/machine-desktop-failures.docker.test.ts
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image; OMEGA_COMPUTER_USE_IMAGE names another tag, for a host whose `omega-computer-use:local` is built from a different checkout.
 */
const IMAGE = process.env.OMEGA_COMPUTER_USE_IMAGE ?? "omega-computer-use:local";
const LIVE = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists({ tag: IMAGE }));
const PROVISIONER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "node_modules", "@omega", "core", "provisioners", "docker-machine.mjs");

/** The reference Docker driver, as the helper builds it, that notes the ownership nonce of the machine it is asked for. */
function watchedDriver(user: string): { readonly driver: MachineDriver; readonly nonces: string[] } {
  const inner = createCommandMachineDriver({
    command: process.execPath,
    args: [PROVISIONER],
    isolationClass: "container",
    env: { OMEGA_MACHINE_DOCKER_USER: user, OMEGA_MACHINE_DOCKER_KEEP_IMAGE_COMMAND: "1" }
  });
  const nonces: string[] = [];
  const driver: MachineDriver = {
    kind: inner.kind,
    isolationClass: inner.isolationClass,
    provision: (request: MachineProvisionRequest) => { nonces.push(request.ownershipNonce); return inner.provision(request); },
    probe: (handle) => inner.probe(handle),
    terminate: (handle) => inner.terminate(handle)
  };
  return { driver, nonces };
}

function containersOf(nonce: string): string[] {
  return execFileSync("docker", ["ps", "-aq", "--filter", `label=omega.machine.nonce=${nonce}`], { encoding: "utf8" }).split(/\s+/u).filter((id) => id.length > 0);
}

describe.skipIf(!LIVE)("createMachineDesktop failures", () => {
  it("names a missing image, with its build command, and leaves no container", async () => {
    const { driver, nonces } = watchedDriver("1000:1000");
    const failure = await createMachineDesktop({ image: "omega-computer-use:not-built-here", driver }).then(() => undefined, (error: unknown) => error);
    expect(String((failure as Error | undefined)?.message)).toMatch(/not-built-here is not available on this host\. Build it with: sh docker\/computer-use\/build\.sh/u);
    expect(nonces).toHaveLength(1);
    expect(containersOf(nonces[0]!)).toEqual([]);
  }, 120_000);

  it("refuses root before it starts any container", async () => {
    const { driver, nonces } = watchedDriver("0:0");
    await expect(createMachineDesktop({ image: IMAGE, driver, user: "0:0" })).rejects.toThrow(/non-root/u);
    expect(nonces).toEqual([]);
  }, 30_000);
});
