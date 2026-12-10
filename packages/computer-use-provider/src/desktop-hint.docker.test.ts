import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { computerUseImageExists } from "./image.js";
import { createMachineDesktop } from "./machine-desktop.js";
import { readPng } from "./screen-scale.test-support.js";

/**
 * Desktop UX round 9 item 1: the wallpaper's "Desktop ready…" hint shows on the empty desktop and is gone once an app window is
 * open. The hint sits in a band above the task bar; the test compares that band with the no-hint wallpaper (the same gradient).
 *
 *   sh docker/computer-use/build.sh
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/desktop-hint.docker.test.ts
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image. OMEGA_LOOK_PNG_DIR=<dir> keeps the screenshots.
 */
const IMAGE = process.env.OMEGA_COMPUTER_USE_IMAGE ?? "omega-computer-use:local";
const LIVE = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists({ tag: IMAGE }));

const WIDTH = 1280, HEIGHT = 800;
const TOP_LEFT = [0x2e, 0x34, 0x40], BOTTOM_RIGHT = [0x4c, 0x56, 0x6a];
/** The band the hint is drawn in: above the task bar (28 px), below a centred terminal (which ends at y 700). */
const BAND = { x0: 160, x1: 1120, y0: 712, y1: 764 };

/** The no-hint wallpaper's pixel, as wallpaper.py draws its gradient. */
const gradient = (x: number, y: number): number[] => TOP_LEFT.map((a, i) => Math.round(a + ((BOTTOM_RIGHT[i] ?? 0) - a) * ((x + y) / (WIDTH + HEIGHT - 2))));

function bandMismatches(png: Uint8Array): number {
  const image = readPng(png);
  let off = 0;
  for (let y = BAND.y0; y <= BAND.y1; y += 1) {
    for (let x = BAND.x0; x <= BAND.x1; x += 1) {
      const got = image.pixel(x, y);
      const want = gradient(x, y);
      if (want.some((value, i) => Math.abs((got[i] ?? 0) - value) > 1)) off += 1;
    }
  }
  return off;
}

function keep(name: string, png: Uint8Array): void {
  if (process.env.OMEGA_LOOK_PNG_DIR) writeFileSync(`${process.env.OMEGA_LOOK_PNG_DIR}/${name}.png`, png);
}

describe.skipIf(!LIVE)("the hint on a machine desktop", () => {
  it("shows on the empty desktop, is gone while a terminal is open, and is back after it closes", async () => {
    const { desktop, close } = await createMachineDesktop({ image: IMAGE });
    try {
      const empty = await desktop.screenshot();
      keep("hint-empty", empty);
      const hintPixels = bandMismatches(empty);
      console.log(`HINT_EMPTY_PIXELS ${hintPixels}`);
      expect(hintPixels).toBeGreaterThan(500);

      await desktop.perform({ type: "open_app", app: "terminal" });
      await desktop.waitForWindow("Terminal", { timeoutMs: 10_000 });
      await desktop.waitForStill({ timeoutMs: 5000, stableMs: 400 });
      const open = await desktop.screenshot();
      keep("hint-terminal-open", open);
      const left = bandMismatches(open);
      console.log(`HINT_TERMINAL_PIXELS ${left}`);
      expect(left).toBe(0);

      await desktop.perform({ type: "type", text: "exit" });
      await desktop.perform({ type: "key", keys: "Return" });
      await desktop.waitForStill({ timeoutMs: 5000, stableMs: 400 });
      const closed = await desktop.screenshot();
      keep("hint-terminal-closed", closed);
      const back = bandMismatches(closed);
      console.log(`HINT_AFTER_CLOSE_PIXELS ${back}`);
      expect(back).toBeGreaterThan(500);
    } finally {
      await close();
    }
  }, 180_000);
});
