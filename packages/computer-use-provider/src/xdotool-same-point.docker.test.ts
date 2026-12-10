import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { spawnCommandRunner } from "./command-runner.js";
import { DockerDesktop } from "./docker-desktop.js";
import { computerUseImageExists } from "./image.js";
import { XDOTOOL_PATH } from "./input-session.js";

/**
 * A pointer action at the point the pointer is already on, against a REAL desktop container. `xdotool mousemove --sync`
 * waits for the pointer to move, so a move to its own point stalls for xdotool's own timeout (about 15 s); the desktop
 * must send that move without `--sync`. Each case prints a `SAMEPOINT {json}` line with its wall time.
 *
 *   docker build -t omega-computer-use:local docker/computer-use
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/xdotool-same-point.docker.test.ts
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
  console.warn(`skipping the computer-use same-point Docker tests: ${message}`);
}
const LIVE = ENABLED && IMAGE_PRESENT;

const containerName = (service: string) => `${PREFIX}-${service}-${randomBytes(3).toString("hex")}`;

const timed = async (name: string, work: () => Promise<void>, extra: Record<string, unknown> = {}): Promise<number> => {
  const start = performance.now();
  await work();
  const ms = +(performance.now() - start).toFixed(1);
  console.log(`SAMEPOINT ${JSON.stringify({ name, ms, ...extra })}`);
  return ms;
};

describe.skipIf(!LIVE)("pointer actions at the pointer's own point in a real container", () => {
  let desktop: DockerDesktop;
  let elsewhere: DockerDesktop;
  beforeAll(async () => {
    desktop = new DockerDesktop({ name: containerName("samepoint") });
    elsewhere = new DockerDesktop({ name: containerName("samepoint-moved") });
    await Promise.all([desktop.start(), elsewhere.start()]);
  }, 120_000);
  afterAll(async () => {
    await Promise.allSettled([desktop?.stop(), elsewhere?.stop()]);
  }, 60_000);

  const centre = () => ({ x: Math.floor(desktop.screen.width / 2), y: Math.floor(desktop.screen.height / 2) });

  it("a first move to the centre finishes in under 1 s", async () => {
    // Reading the pointer here does not tell the desktop where it is: its first action still starts from "unknown".
    const before = await desktop.cursorPosition();
    const { x, y } = centre();
    const ms = await timed("first move to centre", () => desktop.perform({ type: "move", x, y }), { pointerBefore: before });
    expect(await desktop.cursorPosition()).toEqual({ x, y });
    expect(ms).toBeLessThan(1000);
  }, 40_000);

  it("a second move to the same point finishes in under 1 s", async () => {
    const { x, y } = centre();
    const ms = await timed("second move to the same point", () => desktop.perform({ type: "move", x, y }));
    expect(await desktop.cursorPosition()).toEqual({ x, y });
    expect(ms).toBeLessThan(1000);
  }, 40_000);

  it("a click at the current point finishes in under 1 s", async () => {
    const { x, y } = centre();
    const ms = await timed("click at the current point", () => desktop.perform({ type: "click", x, y, button: "left", clicks: 1 }));
    expect(await desktop.cursorPosition()).toEqual({ x, y });
    expect(ms).toBeLessThan(1000);
  }, 40_000);

  it("a click after the pointer was moved elsewhere at attach finishes in under 1 s", async () => {
    // Moved behind the desktop's back (the image sets DISPLAY=:99 for every exec), before its first action.
    const moved = await spawnCommandRunner(["docker", "exec", elsewhere.name, XDOTOOL_PATH, "mousemove", "50", "60"], { timeoutMs: 20_000 });
    expect(moved.code).toBe(0);
    expect(await elsewhere.cursorPosition()).toEqual({ x: 50, y: 60 });
    const ms = await timed("click where the pointer was moved at attach", () => elsewhere.perform({ type: "click", x: 50, y: 60, button: "left", clicks: 1 }));
    expect(await elsewhere.cursorPosition()).toEqual({ x: 50, y: 60 });
    expect(ms).toBeLessThan(1000);
  }, 40_000);
});

/**
 * A move or click to the point the pointer is already at, on a REAL desktop container. `xdotool mousemove --sync X Y` waits for the
 * pointer to move, so to the current point it waits out xdotool's own sync timeout (about 15 s); the desktop sends the move without
 * `--sync` when the pointer is already there. The times print as `SAME-POINT {json}` lines.
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image, with the reason printed;
 * OMEGA_REQUIRE_LIVE_CONTAINER_TESTS=1 turns a skip into a failure. No model is called.
 */
async function timedMs(body: () => Promise<unknown>): Promise<number> {
  const start = performance.now();
  await body();
  return Math.round(performance.now() - start);
}

describe.skipIf(!LIVE)("a pointer action to where the pointer already is, in a real container", () => {
  let desktop: DockerDesktop;
  beforeAll(async () => {
    desktop = new DockerDesktop({ name: `${PREFIX}-same-point-${randomBytes(3).toString("hex")}` });
    await desktop.start();
  }, 120_000);
  afterAll(async () => { await desktop.stop(); }, 60_000);

  it("finishes a second move to the same point and a click at the current point each in under 1 s, with the pointer there", async () => {
    const first = await timedMs(() => desktop.perform({ type: "move", x: 640, y: 400 }));
    const second = await timedMs(() => desktop.perform({ type: "move", x: 640, y: 400 }));
    const click = await timedMs(() => desktop.perform({ type: "click", x: 640, y: 400, button: "left", clicks: 1 }));
    const elsewhere = await timedMs(() => desktop.perform({ type: "move", x: 300, y: 200 }));
    console.log(`SAME-POINT ${JSON.stringify({ first, second, click, elsewhere })}`);
    expect(await desktop.cursorPosition()).toEqual({ x: 300, y: 200 });
    expect(second).toBeLessThan(1000);
    expect(click).toBeLessThan(1000);
    expect(first).toBeLessThan(1000);
    expect(elsewhere).toBeLessThan(1000);
  }, 120_000);

  it("does the same while a viewer is open, where the pointer is read from the display", async () => {
    const viewer = await desktop.openViewer();
    try {
      await desktop.perform({ type: "move", x: 500, y: 300 });
      const second = await timedMs(() => desktop.perform({ type: "move", x: 500, y: 300 }));
      const click = await timedMs(() => desktop.perform({ type: "click", x: 500, y: 300, button: "left", clicks: 1 }));
      console.log(`SAME-POINT ${JSON.stringify({ viewer: true, second, click })}`);
      expect(await desktop.cursorPosition()).toEqual({ x: 500, y: 300 });
      expect(second).toBeLessThan(1000);
      expect(click).toBeLessThan(1000);
    } finally {
      await viewer.close();
    }
  }, 120_000);
});
