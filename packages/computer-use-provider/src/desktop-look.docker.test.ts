import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { computerUseImageExists } from "./image.js";
import { createMachineDesktop } from "./machine-desktop.js";
import { readPng } from "./screen-scale.test-support.js";

/**
 * How the machine desktop looks. The first frame is a finished empty desktop, not a flat field with a small label, and
 * the terminal is dark with type large enough to read, not a small white box.
 *
 *   sh docker/computer-use/build.sh
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/desktop-look.docker.test.ts
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image. OMEGA_COMPUTER_USE_IMAGE=<tag> picks another
 * image; OMEGA_LOOK_PNG_DIR=<dir> keeps the two screenshots.
 */
const IMAGE = process.env.OMEGA_COMPUTER_USE_IMAGE ?? "omega-computer-use:local";
const LIVE = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists({ tag: IMAGE }));
const TERMINAL_BACKGROUND = [0x1e, 0x22, 0x2a];

function keep(name: string, png: Uint8Array): void {
  if (process.env.OMEGA_LOOK_PNG_DIR) writeFileSync(`${process.env.OMEGA_LOOK_PNG_DIR}/${name}.png`, png);
}

describe.skipIf(!LIVE)("the machine desktop's look", () => {
  it("first frame: the empty desktop carries a wallpaper with a hint, not one flat colour", async () => {
    const { desktop, close } = await createMachineDesktop({ image: IMAGE });
    try {
      const first = await desktop.screenshot();
      keep("first-frame", first);
      const image = readPng(first);
      const seen = new Set<string>();
      let lit = 0;
      // The middle of the screen, clear of the task bar.
      for (let y = Math.floor(image.height * 0.25); y < Math.floor(image.height * 0.75); y += 1) {
        for (let x = Math.floor(image.width * 0.25); x < Math.floor(image.width * 0.75); x += 1) {
          const [r, g, b] = image.pixel(x, y);
          seen.add(`${r},${g},${b}`);
          if ((r ?? 0) > 200 && (g ?? 0) > 200 && (b ?? 0) > 200) lit += 1;
        }
      }
      console.log(`FIRST_FRAME_CENTRE_COLORS ${seen.size} LIGHT_PIXELS ${lit}`);
      expect(seen.size).toBeGreaterThan(24);
      expect(lit).toBeGreaterThan(200);
    } finally {
      await close();
    }
  }, 120_000);

  it("terminal: a dark window with type large enough that 100 columns are wider than 760 px", async () => {
    const { desktop, close } = await createMachineDesktop({ image: IMAGE });
    try {
      await desktop.perform({ type: "open_app", app: "terminal" });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await desktop.perform({ type: "type", text: "echo walk-ok" });
      await desktop.perform({ type: "key", keys: "Return" });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const shot = await desktop.screenshot();
      keep("terminal", shot);
      const image = readPng(shot);
      let minX = image.width, maxX = -1, minY = image.height, maxY = -1, white = 0, dark = 0;
      for (let y = 0; y < image.height - 40; y += 1) {
        for (let x = 0; x < image.width; x += 1) {
          const [r, g, b] = image.pixel(x, y);
          if (r === 255 && g === 255 && b === 255) white += 1;
          if (r === TERMINAL_BACKGROUND[0] && g === TERMINAL_BACKGROUND[1] && b === TERMINAL_BACKGROUND[2]) {
            dark += 1;
            minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
          }
        }
      }
      const width = maxX - minX + 1, height = maxY - minY + 1;
      console.log(`TERMINAL_BOX ${width}x${height} DARK_PIXELS ${dark} WHITE_PIXELS ${white}`);
      expect(dark).toBeGreaterThan(300_000);
      expect(width).toBeGreaterThanOrEqual(760);
      expect(height).toBeGreaterThanOrEqual(440);
      // No white box: the only white left is text and the title bar's letters.
      expect(white).toBeLessThan(8_000);
    } finally {
      await close();
    }
  }, 120_000);
});
