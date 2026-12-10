import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createLiveModel } from "@omega/core/testing";

import { createComputerUseAgent } from "./agent.js";
import { DockerDesktop } from "./docker-desktop.js";
import { computerUseImageExists } from "./image.js";
import { formatComputerUseEvent } from "./session-record.js";

/**
 * A real vision model drives the real desktop: Gemini on Vertex AI (`vertex:gemini-3.5-flash`, or
 * OMEGA_VERTEX_MODEL) opens the terminal, types a command and presses Return, using only the generic
 * computer tools and the screenshots they return. The result is read back from the desktop's own
 * filesystem. A model does not succeed every time, so this runs the task a few times
 * (OMEGA_COMPUTER_USE_VERTEX_RUNS, default 3) and prints each run and the success rate; it fails only
 * when no run succeeds.
 *
 *   docker build -t omega-computer-use:local docker/computer-use
 *   OMEGA_LIVE_VERTEX=1 OMEGA_VERTEX_CREDS=<key file> OMEGA_COMPUTER_USE_DOCKER_LIVE=1 \
 *     pnpm --filter @omega/computer-use-provider exec vitest run src/desktop.vertex.live.test.ts
 *
 * Each run is capped at 12 model calls.
 */

const LIVE = process.env.OMEGA_LIVE_VERTEX === "1" && process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists());
const RUNS = Number(process.env.OMEGA_COMPUTER_USE_VERTEX_RUNS ?? "3");
const PREFIX = process.env.OMEGA_COMPUTER_USE_CONTAINER_PREFIX ?? "omega-computer-use-test";
const MODEL = `vertex:${process.env.OMEGA_VERTEX_MODEL ?? "gemini-3.5-flash"}`;
const TASK = [
  "Open the terminal app. Click inside its window, type exactly this command:",
  "echo omega-cua > /home/omega/hello.txt",
  "then press Return. Take a screenshot to check the command ran, then say you are done."
].join(" ");

describe.skipIf(!LIVE)(`${MODEL} operates the real desktop`, () => {
  it("runs the terminal task a few times and reports the success rate", async () => {
    const lines: string[] = [];
    let successes = 0;
    let blindRuns = 0;
    for (let run = 1; run <= RUNS; run += 1) {
      const model = createLiveModel(MODEL, { toolResultImageBridge: "user-message" });
      const desktop = new DockerDesktop({ name: `${PREFIX}-vertex-${randomBytes(3).toString("hex")}` });
      const agent = createComputerUseAgent({ model: model.id, desktop });
      const started = Date.now();
      try {
        const result = await agent.run(TASK, { providers: [model], maxTurns: 12 });
        const written = await desktop.readFile("/home/omega/hello.txt").catch(() => "");
        const ok = written.trim() === "omega-cua";
        if (ok) successes += 1;
        const actions = agent.record.events().filter((event) => event.kind === "action");
        // Every screenshot reached the model as an image, not only as a JSON note that it was omitted.
        const seen = JSON.stringify(result.toolResults).split('"screenshotDeliveredAsMedia":true').length - 1;
        if (seen !== result.toolResults.length) blindRuns += 1;
        lines.push(
          `run ${run}: ${ok ? "ok" : "FAILED"} (${actions.length} actions, ${result.toolResults.length} tool calls, ${seen} screenshots seen, ` +
            `${((Date.now() - started) / 1000).toFixed(1)} s; hello.txt=${JSON.stringify(written.trim())})`
        );
        lines.push(...agent.record.events().map((event) => `  ${formatComputerUseEvent(event)}`));
        lines.push(`  final answer: ${JSON.stringify(result.content.slice(0, 200))}`);
      } catch (error) {
        lines.push(`run ${run}: ERROR ${(error as Error).message.slice(0, 300)}`);
      } finally {
        await agent.close();
      }
    }
    lines.push(`success rate: ${successes}/${RUNS}`);
    console.log(lines.join("\n"));
    expect(blindRuns).toBe(0);
    expect(successes).toBeGreaterThan(0);
  }, 600_000);
});
