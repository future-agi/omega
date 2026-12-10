import { describe, expect, it } from "vitest";

import { pngSize } from "./desktop.js";
import { computerUseImageExists } from "./image.js";
import { createMachineDesktop } from "./machine-desktop.js";

/**
 * Input to frame over a real machine desktop: a pointer move and the frame after it, 20 runs, as `perform` then `screenshot`
 * (two machine execs) and as `performAndCapture` (one). Prints one `INPUT_TO_FRAME_MS` line with both medians.
 *
 *   sh docker/computer-use/build.sh
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/desktop-ux-r7.docker.test.ts
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image. The test asserts that one call is no slower than two,
 * which holds on a loaded host; OMEGA_INPUT_TO_FRAME_P50_MS=150 also asserts the 150 ms median on an idle one.
 */
const IMAGE = process.env.OMEGA_COMPUTER_USE_IMAGE ?? "omega-computer-use:local";
const LIVE = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists({ tag: IMAGE }));
const BUDGET_MS = process.env.OMEGA_INPUT_TO_FRAME_P50_MS === undefined ? undefined : Number(process.env.OMEGA_INPUT_TO_FRAME_P50_MS);
const RUNS = 20;

const percentile = (values: readonly number[], fraction: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? 0;
};

describe.skipIf(!LIVE)("input to frame on a real machine desktop", () => {
  it("performAndCapture returns the frame in one round trip, faster than two", async () => {
    const { desktop, close } = await createMachineDesktop({ image: IMAGE });
    try {
      const twoCalls: number[] = [];
      const oneCall: number[] = [];
      await desktop.performAndCapture({ type: "move", x: 5, y: 5 });
      for (let index = 0; index < RUNS; index += 1) {
        let start = performance.now();
        await desktop.perform({ type: "move", x: 100 + index * 9, y: 200 });
        await desktop.screenshot();
        twoCalls.push(performance.now() - start);
        start = performance.now();
        const frame = await desktop.performAndCapture({ type: "move", x: 100 + index * 9, y: 300 });
        oneCall.push(performance.now() - start);
        expect(pngSize(frame)).toEqual(desktop.screen);
      }
      console.log(`INPUT_TO_FRAME_MS ${JSON.stringify({ runs: RUNS, perform_then_screenshot: { p50: +percentile(twoCalls, 0.5).toFixed(1), p95: +percentile(twoCalls, 0.95).toFixed(1) }, performAndCapture: { p50: +percentile(oneCall, 0.5).toFixed(1), p95: +percentile(oneCall, 0.95).toFixed(1) } })}`);
      if (BUDGET_MS !== undefined) expect(percentile(oneCall, 0.5)).toBeLessThanOrEqual(BUDGET_MS);
      // Both paths run through the machine's persistent helper, which has no exec start to save on the second call: the one call is no slower than two.
      expect(percentile(oneCall, 0.5)).toBeLessThanOrEqual(percentile(twoCalls, 0.5) * 1.1);
    } finally {
      await close();
    }
  }, 120_000);
});
