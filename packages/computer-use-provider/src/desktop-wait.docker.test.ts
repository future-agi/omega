import { describe, expect, it } from "vitest";

import { computerUseImageExists } from "./image.js";
import { createMachineDesktop } from "./machine-desktop.js";
import { readPng } from "./screen-scale.test-support.js";

/**
 * A desktop waits for what the screen shows. In a real terminal, `echo walk-ok` and Return, then `waitForStill` resolves
 * within 2 s and the screenshot after it shows the output: the typed line and the line it printed (hundreds of pixels differ from before), and the same frame again a moment later.
 * Three runs, each with its own command.
 *
 *   sh docker/computer-use/build.sh
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/desktop-wait.docker.test.ts
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image. OMEGA_COMPUTER_USE_IMAGE=<tag> picks another image.
 */
const IMAGE = process.env.OMEGA_COMPUTER_USE_IMAGE ?? "omega-computer-use:local";
const LIVE = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists({ tag: IMAGE }));

/** How many pixels differ between two screenshots of the same size. */
function changedPixels(first: Uint8Array, second: Uint8Array): number {
  const a = readPng(first);
  const b = readPng(second);
  let count = 0;
  for (let y = 0; y < a.height; y += 1) {
    for (let x = 0; x < a.width; x += 1) {
      const left = a.pixel(x, y);
      const right = b.pixel(x, y);
      if (left[0] !== right[0] || left[1] !== right[1] || left[2] !== right[2]) count += 1;
    }
  }
  return count;
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((value, index) => value === b[index]);

describe.skipIf(!LIVE)("waitForStill on a real desktop", () => {
  it("settles within 2 s after a command in the terminal, and the screenshot after it shows the output, 3 runs", async () => {
    const { desktop, close } = await createMachineDesktop({ image: IMAGE });
    try {
      await desktop.perform({ type: "open_app", app: "terminal" });
      await desktop.waitForWindow("Terminal", { timeoutMs: 10_000 });
      await desktop.waitForStill({ timeoutMs: 10_000, stableMs: 300 });
      const times: number[] = [];
      for (let run = 1; run <= 3; run += 1) {
        const before = await desktop.screenshot();
        await desktop.perform({ type: "type", text: `echo walk-ok-${run}` });
        await desktop.perform({ type: "key", keys: "Return" });
        const started = performance.now();
        const outcome = await desktop.waitForStill({ timeoutMs: 2000, stableMs: 300 });
        const elapsed = performance.now() - started;
        times.push(Math.round(elapsed));
        const after = await desktop.screenshot();
        const later = (await new Promise((resolve) => setTimeout(resolve, 600)), await desktop.screenshot());
        console.log(`WAIT_RUN ${run} elapsed ${Math.round(elapsed)} ms, ${outcome.screenshots} screenshots, ${changedPixels(before, after)} pixels changed`);
        expect(elapsed).toBeLessThan(2000);
        expect(changedPixels(before, after)).toBeGreaterThan(300);
        expect(sameBytes(after, later)).toBe(true);
      }
      console.log(`WAIT_TIMES ${times.join(" ")}`);
    } finally {
      const closed = await close();
      expect(closed).toEqual({ closed: true, removed: { desktop: true, workspace: true, machine: true }, machine: expect.stringMatching(/^omega-machine-desktop-[0-9a-f]{32}$/u) });
    }
  }, 120_000);
});
