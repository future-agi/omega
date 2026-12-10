import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import { DockerDesktop } from "./docker-desktop.js";
import { computerUseImageExists } from "./image.js";
import { readPng } from "./screen-scale.test-support.js";

/**
 * The pointer in a real screenshot: the desktop moves the pointer to a known point, and the pixels there change when the pointer
 * is there and differ again where it is moved next, so the screenshot shows the pointer where it was moved.
 *
 *   docker build -t omega-computer-use:local docker/computer-use
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/screenshot-pointer.docker.test.ts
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
  console.warn(`skipping the computer-use Docker pointer test: ${message}`);
}
const LIVE = ENABLED && IMAGE_PRESENT;

/** Two points in the middle of the screen, clear of the task bar and of each other. */
const HERE = { x: 400, y: 300 };
const THERE = { x: 900, y: 500 };
/** The box below and right of a point, where a pointer whose hot spot is that point draws. */
const BOX = 16;

/** How many pixels of the box at `point` differ between two screenshots. */
function changedPixels(a: Uint8Array, b: Uint8Array, point: { x: number; y: number }): number {
  const first = readPng(a), second = readPng(b);
  let changed = 0;
  for (let y = point.y; y < point.y + BOX; y += 1) {
    for (let x = point.x; x < point.x + BOX; x += 1) {
      if (first.pixel(x, y).join(",") !== second.pixel(x, y).join(",")) changed += 1;
    }
  }
  return changed;
}

describe.skipIf(!LIVE)("a real screenshot shows the pointer", () => {
  it("draws the pointer at the point it was moved to, and not at the point it left", async () => {
    const desktop = new DockerDesktop({ name: `${PREFIX}-pointer-${randomBytes(3).toString("hex")}` });
    try {
      await desktop.start();
      await desktop.perform({ type: "move", ...HERE });
      const atHere = await desktop.screenshot();
      await desktop.perform({ type: "move", ...THERE });
      const atThere = await desktop.screenshot();
      // An arrow pointer covers dozens of pixels of its box; a screen without the pointer drawn differs in none.
      expect(changedPixels(atHere, atThere, HERE)).toBeGreaterThan(20);
      expect(changedPixels(atHere, atThere, THERE)).toBeGreaterThan(20);
    } finally {
      await desktop.stop();
    }
  }, 60_000);
});
