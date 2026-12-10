import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { spawnCommandRunner } from "./command-runner.js";
import type { ComputerFrame } from "./desktop.js";
import { DockerDesktop } from "./docker-desktop.js";
import { computerUseImageExists } from "./image.js";

/**
 * Pushed frames from a real desktop container: the delivered rate over a changing screen, and the time
 * from a pointer move inside the desktop to the first frame that shows it.
 *
 *   docker build -t omega-computer-use:local docker/computer-use
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/desktop-frames.live.test.ts
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image; OMEGA_REQUIRE_LIVE_CONTAINER_TESTS=1
 * turns a skip into a failure. Each test prints one `FRAMES-LIVE` line with the measured numbers.
 */
const ENABLED = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1";
const REQUIRED = process.env.OMEGA_REQUIRE_LIVE_CONTAINER_TESTS === "1";
const PREFIX = process.env.OMEGA_COMPUTER_USE_CONTAINER_PREFIX ?? "omega-computer-use-test";
const IMAGE_PRESENT = ENABLED ? await computerUseImageExists() : false;
if (ENABLED && !IMAGE_PRESENT && REQUIRED) throw new Error("omega-computer-use:local is not built");
const LIVE = ENABLED && IMAGE_PRESENT;

const containerName = (service: string) => `${PREFIX}-${service}-${randomBytes(3).toString("hex")}`;
const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor((p / 100) * values.length))]!;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const hash = (frame: ComputerFrame) => createHash("sha1").update(frame.bytes).digest("hex");

/** Counts the capture loops still alive inside the desktop. */
async function captureLoops(name: string): Promise<number> {
  const script = 'n=0; for f in /proc/[0-9]*/cmdline; do if tr "\\0" " " < "$f" 2>/dev/null | grep -q "omega-[f]rames-"; then n=$((n+1)); fi; done; echo $n';
  const result = await spawnCommandRunner(["docker", "exec", name, "sh", "-c", script], { timeoutMs: 20_000 });
  // this probe's own shell holds the pattern too: its cmdline spells omega-[f]rames-, which does not match
  return Number(new TextDecoder().decode(result.stdout).trim());
}

const ANIMATION = ["xterm", "-geometry", "100x30+50+50", "-e", "sh", "-c", 'while :; do printf "%s %s\\n" "$(date +%N)" "$RANDOM"; sleep 0.02; done'];

describe.skipIf(!LIVE)("pushed desktop frames from a real container", () => {
  for (const format of ["jpeg", "png"] as const) {
    it(`delivers ${format} frames over a changing screen for 5 s`, async () => {
      const desktop = new DockerDesktop({ name: containerName(`fps-${format}`), apps: { animation: ANIMATION } });
      try {
        await desktop.start();
        await desktop.perform({ type: "open_app", app: "animation" });
        await sleep(1000);
        const abort = new AbortController();
        const frames: ComputerFrame[] = [];
        const started = Date.now();
        setTimeout(() => abort.abort(), 5000);
        for await (const frame of desktop.frames!({ signal: abort.signal, fps: 25, format })) frames.push(frame);
        const seconds = (Date.now() - started) / 1000;
        const sizes = frames.map((frame) => frame.bytes.length);
        const distinct = new Set(frames.map(hash)).size;
        const fps = frames.length / seconds;
        console.log(`FRAMES-LIVE ${JSON.stringify({ test: "fps", format, frames: frames.length, seconds: Number(seconds.toFixed(2)), fps: Number(fps.toFixed(1)), distinct, bytesMedian: percentile(sizes, 50), bytesP95: percentile(sizes, 95), width: frames[0]?.width, height: frames[0]?.height })}`);
        expect(frames[0]).toMatchObject({ format, width: 1280, height: 800 });
        expect(distinct).toBeGreaterThan(frames.length / 2);
        // 25 fps is the target; the floor is 10. JPEG is the default and must reach 20.
        expect(fps).toBeGreaterThanOrEqual(format === "jpeg" ? 20 : 10);
        await vi.waitFor(async () => expect(await captureLoops(desktop.name)).toBe(0), { timeout: 5000, interval: 200 });
        expect(desktop.pendingFrames()).toBe(0);
      } finally {
        await desktop.stop();
      }
    }, 60_000);
  }

  it("shows a pointer move in a pushed frame within 100 ms (p50) of the move", async () => {
    const desktop = new DockerDesktop({ name: containerName("latency") });
    try {
      await desktop.start();
      const abort = new AbortController();
      let latest: { hash: string; capturedAt: number } | undefined;
      let arrived = 0;
      let pumpError: Error | undefined;
      const pump = (async () => {
        try {
          for await (const frame of desktop.frames!({ signal: abort.signal, fps: 25, format: "jpeg" })) { latest = { hash: hash(frame), capturedAt: frame.capturedAt }; arrived += 1; }
        } catch (error) {
          pumpError = error as Error; // a capture that ends or stalls is reported as that, not as a picture that did not change
        }
      })();
      await sleep(500);
      const latencies: number[] = [];
      const move = 'xdotool mousemove --sync "$1" "$2"; date +%s%N';
      for (let index = 0; index < 40; index += 1) {
        await sleep(150 + (index % 5) * 17); // the screen is still, and the move lands at a different phase of the capture each time
        const before = latest!.hash;
        const result = await spawnCommandRunner(["docker", "exec", desktop.name, "sh", "-c", move, "sh", String(index % 2 === 0 ? 100 : 700), String(index % 2 === 0 ? 100 : 500)], { timeoutMs: 20_000 });
        const movedAt = Number(BigInt(new TextDecoder().decode(result.stdout).trim()) / 1_000_000n); // the desktop's clock is the host's
        const arrivedBefore = arrived;
        const deadline = Date.now() + 2000;
        while (latest!.hash === before && Date.now() < deadline && pumpError === undefined) await sleep(2);
        if (latest!.hash === before) {
          throw new Error(pumpError !== undefined
            ? `move ${index}: the capture ended: ${pumpError.message}`
            : `move ${index}: no changed frame in 2 s, though ${arrived - arrivedBefore} frames arrived with the same picture`);
        }
        latencies.push(latest!.capturedAt - movedAt);
      }
      abort.abort();
      await pump;
      const p50 = percentile(latencies, 50);
      const p95 = percentile(latencies, 95);
      console.log(`FRAMES-LIVE ${JSON.stringify({ test: "latency", moves: latencies.length, p50, p95, min: Math.min(...latencies), max: Math.max(...latencies) })}`);
      expect(p50).toBeLessThanOrEqual(100);
    } finally {
      await desktop.stop();
    }
  }, 90_000);
});
