import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { createMachineExecSandboxProvider, type MachineRecord, type SandboxProvider } from "@omega/core";

import { pngSize } from "./desktop.js";
import { computerUseImageExists } from "./image.js";
import { createMachineDesktop } from "./machine-desktop.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";

/**
 * Time from `createMachineDesktop()` to the first screenshot of a fresh machine desktop, over five runs, with each
 * phase named:
 *
 *   claim       the machine container is provisioned and claimed
 *   workspace   the workspace directory is made (it may overlap the display wait)
 *   ready       the claim's end to the moment both the workspace and the display are ready
 *   start       the desktop's start()
 *   screenshot  the first screenshot
 *   total       the whole call, createMachineDesktop() to the screenshot
 *
 *   sh docker/computer-use/build.sh
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/machine-desktop-timing.docker.test.ts
 *
 * Skipped without OMEGA_COMPUTER_USE_DOCKER_LIVE=1 or without the image; OMEGA_COMPUTER_USE_IMAGE names another tag, for a host whose `omega-computer-use:local` is built from a different checkout. One `MACHINE_DESKTOP_FIRST_SCREENSHOT_MS` line
 * prints the p50 and p95 of every phase; OMEGA_MACHINE_DESKTOP_P50_MS overrides the 600 ms p50 budget for a slower host.
 */
const IMAGE = process.env.OMEGA_COMPUTER_USE_IMAGE ?? "omega-computer-use:local";
const LIVE = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists({ tag: IMAGE }));
const RUNS = 5;
const P50_BUDGET_MS = Number(process.env.OMEGA_MACHINE_DESKTOP_P50_MS ?? "600");
/** The claim's end to workspace and display both ready: two machine execs and no wait on a cold font cache. */
const READY_BUDGET_MS = Number(process.env.OMEGA_MACHINE_DESKTOP_READY_MS ?? "300");

type Phase = "claim" | "workspace" | "ready" | "start" | "screenshot" | "total";
const PHASES: readonly Phase[] = ["claim", "workspace", "ready", "start", "screenshot", "total"];

function percentile(values: readonly number[], fraction: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? 0;
}

function containersOf(nonce: string): string[] {
  return execFileSync("docker", ["ps", "-aq", "--filter", `label=omega.machine.nonce=${nonce}`], { encoding: "utf8" }).split(/\s+/u).filter((id) => id.length > 0);
}

/** One run: the marks are taken where the helper hands control to the caller's hooks, so they hold whatever order the helper works in. */
async function timedRun(): Promise<Record<Phase, number>> {
  const mark: Record<string, number> = {};
  class TimedDesktop extends SandboxComputerDesktop {
    override async start(): Promise<void> {
      await super.start();
      mark.started = performance.now();
    }
  }
  const started = performance.now();
  const made = await createMachineDesktop({
    image: IMAGE,
    createProvider: (machine: MachineRecord): SandboxProvider => {
      mark.claimed = performance.now();
      return new Proxy(createMachineExecSandboxProvider({ machine }), {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver) as unknown;
          if (key !== "createWorkspace" || typeof value !== "function") return typeof value === "function" ? value.bind(target) : value;
          return async (...args: unknown[]) => {
            const from = performance.now();
            try {
              return await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
            } finally {
              mark.workspace = performance.now() - from;
            }
          };
        }
      });
    },
    createDesktop: (exec: SandboxExec) => {
      mark.ready = performance.now();
      return new TimedDesktop({ exec });
    }
  });
  try {
    const picture = await (made.desktop as SandboxComputerDesktop).screenshot();
    const done = performance.now();
    expect(pngSize(picture)).toEqual({ width: 1280, height: 800 });
    return {
      claim: mark.claimed! - started,
      workspace: mark.workspace ?? 0,
      ready: mark.ready! - mark.claimed!,
      start: mark.started! - mark.ready!,
      screenshot: done - mark.started!,
      total: done - started
    };
  } finally {
    await made.close();
    expect(containersOf(made.nonce)).toEqual([]);
  }
}

type Summary = Record<string, { p50: number; p95: number }>;

/** Five timed runs after one warm-up run. */
async function measureOnce(): Promise<Summary> {
  await timedRun(); // the first run pays the image's cold page cache; it is not one of the five
  const runs: Array<Record<Phase, number>> = [];
  for (let run = 0; run < RUNS; run += 1) runs.push(await timedRun());
  const summary: Summary = {};
  for (const phase of PHASES) {
    const values = runs.map((entry) => entry[phase]);
    summary[phase] = { p50: Math.round(percentile(values, 0.5)), p95: Math.round(percentile(values, 0.95)) };
  }
  console.log(`MACHINE_DESKTOP_FIRST_SCREENSHOT_MS ${JSON.stringify(summary)}`);
  return summary;
}

/**
 * The summary of the first set of five runs that meets the total budget, at most three sets: other test files and other
 * processes on the host share its Docker daemon and its cores, and a set taken while they are busy reads high. A set that
 * misses by that much is taken again; a build that is slower than the budget misses in all three.
 */
let measured: Promise<Summary> | undefined;
function measure(): Promise<Summary> {
  measured ??= (async () => {
    let summary = await measureOnce();
    for (let again = 1; again < 3 && summary.total!.p50 > P50_BUDGET_MS; again += 1) summary = await measureOnce();
    return summary;
  })();
  return measured;
}

describe.skipIf(!LIVE)("createMachineDesktop to the first screenshot", () => {
  it(`has a p50 of at most ${P50_BUDGET_MS} ms over ${RUNS} runs`, async () => {
    expect((await measure()).total!.p50).toBeLessThanOrEqual(P50_BUDGET_MS);
  }, 600_000);

  it(`has a display ready ${READY_BUDGET_MS} ms after the claim at the median: the window manager does not build a font cache on every start`, async () => {
    expect((await measure()).ready!.p50).toBeLessThanOrEqual(READY_BUDGET_MS);
  }, 600_000);
});
