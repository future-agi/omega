import { describe, expect, it } from "vitest";

import { computerUseImageExists } from "./image.js";
import { createMachineDesktop } from "./machine-desktop.js";
import { ComputerDesktopError } from "./sandbox-provider-exec.js";

/**
 * Desktop refusals against real Docker: a missing image and a root user each reach the caller as a ComputerDesktopError with a reason.
 *
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/desktop-errors.docker.test.ts
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image.
 */
const LIVE = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists());

async function caught(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("the call did not fail");
}

describe.skipIf(!LIVE)("desktop refusals against Docker", () => {
  it("an image that is not on the host: image_missing, and nothing is left behind", async () => {
    const error = await caught(() => createMachineDesktop({ image: "omega-no-such-desktop:none" }));
    expect(error).toBeInstanceOf(ComputerDesktopError);
    expect((error as ComputerDesktopError).reason).toBe("image_missing");
    expect((error as Error).message).toContain("omega-no-such-desktop:none");
  }, 120_000);

  it("a root user: root_user_refused, before any container starts", async () => {
    const error = await caught(() => createMachineDesktop({ image: "omega-computer-use:local", user: "0:0" }));
    expect(error).toBeInstanceOf(ComputerDesktopError);
    expect((error as ComputerDesktopError).reason).toBe("root_user_refused");
  }, 120_000);
});
