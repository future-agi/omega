import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

import { computerUseImageExists } from "./image.js";
import { createMachineDesktop } from "./machine-desktop.js";

/**
 * The terminal prompt of a machine desktop shows no workspace id and no container id.
 *
 *   sh docker/computer-use/build.sh
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/desktop-ux-r4.docker.test.ts
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image.
 */
const IMAGE = "omega-computer-use:local";
const LIVE = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists());

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" });

describe.skipIf(!LIVE)("the machine desktop's terminal prompt", () => {
  it("expands to a prompt with no workspace id and no container id", async () => {
    const { desktop, nonce, close } = await createMachineDesktop({ image: IMAGE });
    try {
      await desktop.perform({ type: "open_app", app: "terminal" });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      // The terminal's own shell writes what its prompt expands to, and the folder it started in, where a probe can read them.
      await desktop.perform({ type: "type", text: 'echo "[${PS1@P}]" > /tmp/prompt-probe; pwd > /tmp/cwd-probe; echo walk-ok' });
      await desktop.perform({ type: "key", keys: "Return" });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const container = docker("ps", "-q", "--filter", `label=omega.machine.nonce=${nonce}`).trim();
      expect(container).toMatch(/^[a-f0-9]{12}$/u);
      const fullId = docker("inspect", "--format", "{{.Id}}", container).trim();
      const prompt = docker("exec", container, "cat", "/tmp/prompt-probe");
      const cwd = docker("exec", container, "cat", "/tmp/cwd-probe").trim();
      expect(cwd).toMatch(/omega-sbx-ws_/u); // the shell does start in the workspace, so the folder name was available to leak
      expect(prompt).not.toContain("omega-sbx-ws_");
      expect(prompt).not.toContain(container);
      expect(prompt).not.toContain(fullId.slice(0, 12));
      expect(prompt).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/u);
      expect(prompt.trim()).toMatch(/^\[\$ \]$/u);
    } finally {
      await close();
    }
  }, 120_000);
});
