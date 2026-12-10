import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import type { ComputerFrame } from "./desktop.js";
import { computerUseImageExists } from "./image.js";
import { createMachineDesktop } from "./machine-desktop.js";

/**
 * Pushed frames from a desktop made by `createMachineDesktop` (a SandboxComputerDesktop over Core's machine-exec provider):
 * the delivered rate over a changing screen, the time from a pointer move to the first frame that shows it, and that stopping
 * ends the capture inside the machine and leaves no container.
 *
 *   sh docker/computer-use/build.sh
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/machine-desktop-frames.docker.test.ts
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image; OMEGA_REQUIRE_LIVE_CONTAINER_TESTS=1 turns a skip
 * into a failure. Each test prints one `MACHINE-FRAMES-LIVE` line with the measured numbers.
 */
const ENABLED = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1";
const REQUIRED = process.env.OMEGA_REQUIRE_LIVE_CONTAINER_TESTS === "1";
const IMAGE_PRESENT = ENABLED ? await computerUseImageExists() : false;
if (ENABLED && !IMAGE_PRESENT && REQUIRED) throw new Error("omega-computer-use:local is not built");
const LIVE = ENABLED && IMAGE_PRESENT;

const execFileAsync = promisify(execFile);
const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor((p / 100) * values.length))]!;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const hash = (frame: ComputerFrame) => createHash("sha1").update(frame.bytes).digest("hex");
const containersOf = (nonce: string): string[] =>
  execFileSync("docker", ["ps", "-aq", "--filter", `label=omega.machine.nonce=${nonce}`], { encoding: "utf8" }).split(/\s+/u).filter((id) => id.length > 0);

/** Counts the capture processes still alive inside the machine, from outside the desktop's own command path. */
function captureLoops(container: string): number {
  // this probe's own shell holds the pattern too: its command line spells omega-[f]rames-, which does not match
  const script = 'n=0; for f in /proc/[0-9]*/cmdline; do if tr "\\0" " " < "$f" 2>/dev/null | grep -q "omega-[f]rames-"; then n=$((n+1)); fi; done; echo $n';
  return Number(execFileSync("docker", ["exec", container, "sh", "-c", script], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
}

const ANIMATION = 'xterm -geometry 100x30+50+50 -e sh -c \'while :; do printf "%s %s\\n" "$(date +%N)" "$RANDOM"; sleep 0.02; done\' &';

describe.skipIf(!LIVE)("pushed frames from a machine desktop", () => {
  it("delivers 20 frames per second or more over a changing screen, shows a pointer move within 100 ms (p50) and ends the capture on stop", async () => {
    const made = await createMachineDesktop();
    const desktop = made.desktop;
    let container: string | undefined;
    try {
      expect(desktop.frames).toBeTypeOf("function");
      const [id] = containersOf(made.nonce);
      container = id;
      expect(container).toBeDefined();
      await desktop.perform({ type: "open_app", app: "terminal" });
      await sleep(1000);
      // A busy window gives the capture something to change; typed into the terminal so it needs no extra app.
      await desktop.perform({ type: "type", text: ANIMATION });
      await desktop.perform({ type: "key", keys: "Return" });
      await sleep(800);

      const abort = new AbortController();
      const frames: ComputerFrame[] = [];
      const started = Date.now();
      setTimeout(() => abort.abort(), 3000);
      for await (const frame of desktop.frames!({ signal: abort.signal, fps: 25, format: "jpeg" })) frames.push(frame);
      const seconds = (Date.now() - started) / 1000;
      const fps = frames.length / seconds;
      const distinct = new Set(frames.map(hash)).size;
      console.log(`MACHINE-FRAMES-LIVE ${JSON.stringify({ test: "fps", frames: frames.length, seconds: Number(seconds.toFixed(2)), fps: Number(fps.toFixed(1)), distinct, width: frames[0]?.width, height: frames[0]?.height })}`);
      expect(frames[0]).toMatchObject({ format: "jpeg", width: 1280, height: 800 });
      expect(fps).toBeGreaterThanOrEqual(20);
      expect(distinct).toBeGreaterThan(frames.length / 2);
      // The last consumer left, so its capture is ended inside the machine.
      for (let attempt = 0; attempt < 25 && captureLoops(container!) > 0; attempt += 1) await sleep(200);
      expect(captureLoops(container!)).toBe(0);

      // Move latency: a still screen, 20 pointer moves, each timed to the first pushed frame that differs.
      await desktop.perform({ type: "key", keys: "ctrl+c" });
      await sleep(300);
      const stop = new AbortController();
      let latest: { hash: string; capturedAt: number } | undefined;
      let pumpError: Error | undefined;
      const pump = (async () => {
        try {
          for await (const frame of desktop.frames!({ signal: stop.signal, fps: 25, format: "jpeg" })) latest = { hash: hash(frame), capturedAt: frame.capturedAt };
        } catch (error) {
          pumpError = error as Error;
        }
      })();
      await sleep(500);
      // The screen is still before the first move: a changed frame later can only be the pointer.
      const still = latest!.hash;
      await sleep(600);
      expect(latest!.hash).toBe(still);
      const latencies: number[] = [];
      for (let index = 0; index < 20; index += 1) {
        await sleep(150 + (index % 5) * 17);
        const before = latest!.hash;
        // The pointer moves inside the machine and its clock stamps the move (the machine shares the host's clock), so the
        // number is the time from the move to the frame, not the cost of the command that made it.
        const moved = await execFileAsync("docker", ["exec", "--env", "DISPLAY=:99", container!, "sh", "-c", 'xdotool mousemove --sync "$1" "$2"; date +%s%N', "sh", String(index % 2 === 0 ? 100 : 700), String(index % 2 === 0 ? 100 : 500)]);
        const movedAt = Number(BigInt(moved.stdout.trim()) / 1_000_000n);
        const deadline = Date.now() + 2000;
        while (latest!.hash === before && Date.now() < deadline && pumpError === undefined) await sleep(2);
        if (latest!.hash === before) throw new Error(pumpError !== undefined ? `move ${index}: the capture ended: ${pumpError.message}` : `move ${index}: no changed frame in 2 s`);
        latencies.push(latest!.capturedAt - movedAt);
      }
      stop.abort();
      await pump;
      const p50 = percentile(latencies, 50);
      const p95 = percentile(latencies, 95);
      console.log(`MACHINE-FRAMES-LIVE ${JSON.stringify({ test: "latency", moves: latencies.length, p50, p95, min: Math.min(...latencies), max: Math.max(...latencies) })}`);
      expect(Math.min(...latencies)).toBeGreaterThanOrEqual(0);
      expect(p50).toBeLessThanOrEqual(100);
      expect(p95).toBeLessThanOrEqual(250);

      // Stopping the desktop with a consumer still reading ends the capture in the machine, and the iteration.
      const last = new AbortController();
      const reading = (async () => { for await (const frame of desktop.frames!({ signal: last.signal })) void frame; })();
      await sleep(600);
      expect(captureLoops(container!)).toBeGreaterThan(0);
      await desktop.stop();
      await reading;
      expect(captureLoops(container!)).toBe(0);
    } finally {
      await made.close();
    }
    expect(containersOf(made.nonce)).toEqual([]);
  }, 120_000);

  it("refuses frames on a stopped desktop", async () => {
    const made = await createMachineDesktop();
    try {
      await made.desktop.stop();
      expect(() => made.desktop.frames!({ signal: new AbortController().signal })).toThrow(/not running|stopping/u);
    } finally {
      await made.close();
    }
    expect(containersOf(made.nonce)).toEqual([]);
  }, 60_000);
});
