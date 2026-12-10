import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

import { computerUseImageExists } from "./image.js";
import { createMachineDesktop } from "./machine-desktop.js";

/**
 * The terminal app of a machine desktop keeps its window title after the shell prints a prompt.
 *
 *   docker build -t omega-computer-use:local docker/computer-use
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/machine-desktop-title.docker.test.ts
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image.
 */
const IMAGE = "omega-computer-use:local";
const LIVE = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists());

describe.skipIf(!LIVE)("the machine desktop's terminal title", () => {
  it("stays Terminal after the shell prints its prompt and a command's output", async () => {
    const { desktop, nonce, close } = await createMachineDesktop({ image: IMAGE });
    try {
      await desktop.perform({ type: "open_app", app: "terminal" });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await desktop.perform({ type: "type", text: "echo walk-ok" });
      await desktop.perform({ type: "key", keys: "Return" });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(await desktop.activeWindowTitle()).toBe("Terminal");
      expect((await desktop.windowTitles()).filter((title) => title.includes("omega@"))).toEqual([]);
    } finally {
      await close();
    }
    expect(execFileSync("docker", ["ps", "-aq", "--filter", `label=omega.machine.nonce=${nonce}`], { encoding: "utf8" }).trim()).toBe("");
  }, 120_000);
});
