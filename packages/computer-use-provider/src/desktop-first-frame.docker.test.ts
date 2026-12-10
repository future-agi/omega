import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { computerUseImageExists } from "./image.js";
import { createMachineDesktop } from "./machine-desktop.js";
import { readPng } from "./screen-scale.test-support.js";

/**
 * The first screenshot of a fresh machine desktop reads as a started desktop: more than the two flat colours of
 * an empty background and an empty task bar. A bare desktop has three (background, task bar, the bar's border
 * line); a label adds the anti-aliased shades of its text, so the bar is set above a handful.
 *
 *   sh docker/computer-use/build.sh
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/desktop-first-frame.docker.test.ts
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image. OMEGA_FIRST_FRAME_PNG=<path> keeps the
 * screenshot.
 */
const IMAGE = "omega-computer-use:local";
const LIVE = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists());

function distinctColors(png: Uint8Array): number {
  const image = readPng(png);
  const seen = new Set<string>();
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) seen.add(image.pixel(x, y).slice(0, 3).join(","));
  }
  return seen.size;
}

describe.skipIf(!LIVE)("the machine desktop's first frame", () => {
  it("is not a flat colour: the task bar carries a visible label", async () => {
    const { desktop, close } = await createMachineDesktop({ image: IMAGE });
    try {
      const first = await desktop.screenshot();
      if (process.env.OMEGA_FIRST_FRAME_PNG) writeFileSync(process.env.OMEGA_FIRST_FRAME_PNG, first);
      const colors = distinctColors(first);
      console.log(`FIRST_FRAME_COLORS ${colors}`);
      expect(colors).toBeGreaterThan(8);
    } finally {
      await close();
    }
  }, 120_000);
});
