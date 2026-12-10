import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { spawnCommandRunner } from "./command-runner.js";
import { DockerDesktop } from "./docker-desktop.js";
import { computerUseImageExists } from "./image.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";

/**
 * A sandbox desktop attached to a REAL display whose pointer is away from the screen's centre: a click at the point the pointer is at
 * returns in under 1 s. `xdotool mousemove --sync X Y` to the current point waits out xdotool's own sync timeout (about 15 s), so the
 * desktop reads the pointer at its first pointer action instead of assuming the centre. The display is a desktop container's, with the
 * pointer put elsewhere first; the sandbox desktop reaches it by `docker exec`. The time prints as an `ATTACH-POINT {json}` line.
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image, with the reason printed;
 * OMEGA_REQUIRE_LIVE_CONTAINER_TESTS=1 turns a skip into a failure. No model is called.
 */
const ENABLED = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1";
const REQUIRED = process.env.OMEGA_REQUIRE_LIVE_CONTAINER_TESTS === "1";
const PREFIX = process.env.OMEGA_COMPUTER_USE_CONTAINER_PREFIX ?? "omega-computer-use-test";
const IMAGE_PRESENT = ENABLED ? await computerUseImageExists() : false;
if (ENABLED && !IMAGE_PRESENT) {
  const message = "omega-computer-use:local is not built; run: docker build -t omega-computer-use:local docker/computer-use";
  if (REQUIRED) throw new Error(message);
  console.warn(`skipping the pointer-at-attach Docker test: ${message}`);
}
const LIVE = ENABLED && IMAGE_PRESENT;

describe.skipIf(!LIVE)("a sandbox desktop attached with the pointer away from the centre, on a real display", () => {
  let host: DockerDesktop;
  beforeAll(async () => {
    host = new DockerDesktop({ name: `${PREFIX}-attach-point-${randomBytes(3).toString("hex")}` });
    await host.start();
  }, 120_000);
  afterAll(async () => { await host.stop(); }, 60_000);

  it("clicks at the point the pointer is at in under 1 s", async () => {
    await host.perform({ type: "move", x: 300, y: 200 });
    expect(await host.cursorPosition()).toEqual({ x: 300, y: 200 });
    const exec: SandboxExec = async (command, args, options) => {
      const env = Object.entries(options?.env ?? {}).flatMap(([name, value]) => ["--env", `${name}=${value}`]);
      const result = await spawnCommandRunner(["docker", "exec", ...env, host.name, command, ...args], { timeoutMs: options?.timeoutMs ?? 20_000 });
      return { exitCode: result.code ?? -1, stdout: result.stdout, stderr: result.stderr };
    };
    const desktop = new SandboxComputerDesktop({ exec });
    await desktop.start();
    try {
      const start = performance.now();
      await desktop.perform({ type: "click", x: 300, y: 200, button: "left", clicks: 1 });
      const click = Math.round(performance.now() - start);
      console.log(`ATTACH-POINT ${JSON.stringify({ click })}`);
      expect(await desktop.cursorPosition()).toEqual({ x: 300, y: 200 });
      expect(click).toBeLessThan(1000);
    } finally {
      await desktop.stop();
    }
  }, 120_000);
});
