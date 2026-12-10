import { cpus, loadavg } from "node:os";
import { describe, expect, it } from "vitest";

import { pngSize } from "./desktop.js";
import { computerUseImageExists } from "./image.js";
import { createMachineDesktop } from "./machine-desktop.js";

/**
 * The input-to-frame budget on a real machine desktop: 20 pointer moves, each timed from the call to the frame that shows it, for
 * (a) `performAndCapture` (the move and its frame in one call) and (b) the first CHANGED pushed frame after a `perform` move, with
 * `frames()` running at its default rate. Each asserts a p50 of at most 100 ms and prints one `INPUT_TO_FRAME_BUDGET_MS` line.
 *
 *   sh docker/computer-use/build.sh
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/input-to-frame-budget.docker.test.ts
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image, and skipped with a message when the host is busy (its one-minute
 * load average is above its core count), since a busy host reads high. OMEGA_INPUT_TO_FRAME_BUDGET_MS sets another p50 budget for a slower host.
 */
const IMAGE = process.env.OMEGA_COMPUTER_USE_IMAGE ?? "omega-computer-use:local";
const LIVE = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists({ tag: IMAGE }));
const BUDGET_MS = Number(process.env.OMEGA_INPUT_TO_FRAME_BUDGET_MS ?? "100");
const RUNS = 20;
const BUSY = loadavg()[0]! > cpus().length;
if (LIVE && BUSY) console.log(`input-to-frame budget skipped: load average ${loadavg()[0]!.toFixed(1)} is above ${cpus().length} cores; run it on an idle host`);

const percentile = (values: readonly number[], fraction: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? 0;
};
const summary = (values: readonly number[]) => ({ p50: +percentile(values, 0.5).toFixed(1), p95: +percentile(values, 0.95).toFixed(1) });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!LIVE || BUSY)("input to frame budget on a real machine desktop", () => {
  it(`performAndCapture (move and frame) has a p50 of at most ${BUDGET_MS} ms over ${RUNS} runs`, async () => {
    const { desktop, close } = await createMachineDesktop({ image: IMAGE });
    try {
      await desktop.performAndCapture({ type: "move", x: 5, y: 5 });
      const times: number[] = [];
      for (let index = 0; index < RUNS; index += 1) {
        const start = performance.now();
        const frame = await desktop.performAndCapture({ type: "move", x: 100 + index * 31, y: 200 + index * 7 });
        times.push(performance.now() - start);
        expect(pngSize(frame)).toEqual(desktop.screen);
      }
      console.log(`INPUT_TO_FRAME_BUDGET_MS ${JSON.stringify({ measure: "performAndCapture", runs: RUNS, ...summary(times) })}`);
      expect(percentile(times, 0.5)).toBeLessThanOrEqual(BUDGET_MS);
    } finally {
      await close();
    }
  }, 120_000);

  it(`the first changed pushed frame after a move has a p50 of at most ${BUDGET_MS} ms over ${RUNS} runs`, async () => {
    const { desktop, close } = await createMachineDesktop({ image: IMAGE });
    const stop = new AbortController();
    try {
      const frames = desktop.frames!({ signal: stop.signal, format: "jpeg" })[Symbol.asyncIterator]();
      await frames.next();
      await frames.next();
      let previous = Buffer.from((await frames.next()).value!.bytes);
      const times: number[] = [];
      for (let index = 0; index < RUNS; index += 1) {
        await pause(300);
        const start = performance.now();
        await desktop.perform({ type: "move", x: 100 + index * 31, y: 200 + index * 7 });
        for (;;) {
          const next = await frames.next();
          if (next.done === true) throw new Error("the frames ended before a frame changed");
          const bytes = Buffer.from(next.value.bytes);
          if (!bytes.equals(previous)) {
            times.push(performance.now() - start);
            previous = bytes;
            break;
          }
        }
      }
      console.log(`INPUT_TO_FRAME_BUDGET_MS ${JSON.stringify({ measure: "first changed pushed frame", runs: RUNS, ...summary(times) })}`);
      expect(percentile(times, 0.5)).toBeLessThanOrEqual(BUDGET_MS);
    } finally {
      stop.abort();
      await close();
    }
  }, 120_000);
});
