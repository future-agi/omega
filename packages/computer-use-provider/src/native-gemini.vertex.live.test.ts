import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { ComputerUseController } from "./controller.js";
import { DockerDesktop } from "./docker-desktop.js";
import { computerUseImageExists } from "./image.js";
import { runGeminiComputerUse, vertexGeminiGenerateContentUrl, vertexHeaders } from "./native-gemini.js";
import { formatComputerUseEvent } from "./session-record.js";

/**
 * Gemini's own computer-use tool on Vertex AI (`computer_use`, ENVIRONMENT_DESKTOP) drives the real
 * desktop through the same controller as the generic tools. With the terminal opened first, Gemini
 * clicks into it, types a command and presses Return; the file the shell wrote is read back from the container. Runs
 * OMEGA_COMPUTER_USE_VERTEX_RUNS times (default 2) and fails only when no run succeeds.
 *
 *   docker build -t omega-computer-use:local docker/computer-use
 *   OMEGA_LIVE_VERTEX=1 OMEGA_VERTEX_CREDS=<key file> OMEGA_COMPUTER_USE_DOCKER_LIVE=1 \
 *     pnpm --filter @omega/computer-use-provider exec vitest run src/native-gemini.vertex.live.test.ts
 *
 * OMEGA_COMPUTER_USE_RECORD=<file> writes the first run's exchanges there, with every image replaced
 * by "<png>": the source of the keyless test's recording.
 */

const LIVE = process.env.OMEGA_LIVE_VERTEX === "1" && process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists());
const RUNS = Number(process.env.OMEGA_COMPUTER_USE_VERTEX_RUNS ?? "2");
const PREFIX = process.env.OMEGA_COMPUTER_USE_CONTAINER_PREFIX ?? "omega-computer-use-test";
const MODEL = process.env.OMEGA_VERTEX_MODEL ?? "gemini-3.5-flash";
const TASK = "Click inside the terminal window, type exactly `echo omega-native > /home/omega/native.txt` and press Enter. Then say you are done.";

const scrubImages = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value), (key, v) => (key === "data" && typeof v === "string" && v.length > 200 ? "<png>" : v));

describe.skipIf(!LIVE)(`Gemini's computer-use tool (${MODEL} on Vertex AI) operates the real desktop`, () => {
  it("runs the terminal task and reports the success rate", async () => {
    const key = JSON.parse(readFileSync(process.env.OMEGA_VERTEX_CREDS!, "utf8"));
    const url = vertexGeminiGenerateContentUrl({ project: process.env.GOOGLE_CLOUD_PROJECT ?? key.project_id, model: MODEL });
    const headers = vertexHeaders(key);
    const lines: string[] = [];
    let successes = 0;
    for (let run = 1; run <= RUNS; run += 1) {
      const exchanges: unknown[] = [];
      const recording: typeof fetch = async (input, init) => {
        const response = await fetch(input, init);
        const text = await response.clone().text();
        exchanges.push({ request: scrubImages(JSON.parse(String(init?.body))), status: response.status, response: scrubImages(JSON.parse(text)) });
        return response;
      };
      const desktop = new DockerDesktop({ name: `${PREFIX}-gemini-native-${randomBytes(3).toString("hex")}` });
      const controller = new ComputerUseController({ desktop });
      try {
        // Gemini's desktop actions cannot start a program: open the terminal first, through the controller.
        await controller.perform({ type: "open_app", app: "terminal" }, { tool: "setup" });
        await controller.perform({ type: "wait", ms: 1500 }, { tool: "setup" });
        const result = await runGeminiComputerUse({ controller, url, headers, task: TASK, maxTurns: 12, fetch: recording });
        const written = (await desktop.readFile("/home/omega/native.txt").catch(() => "")).trim();
        if (written === "omega-native") successes += 1;
        lines.push(`run ${run}: ${written === "omega-native" ? "ok" : "FAILED"} (${result.turns} model calls; native.txt=${JSON.stringify(written)})`);
        lines.push(...controller.record.events().filter((event) => event.kind !== "screenshot").map((event) => `  ${formatComputerUseEvent(event)}`));
        lines.push(`  calls: ${result.calls.map((call) => `${call.name}${call.outcome.ok ? "" : ` (${call.outcome.error})`}`).join(", ")}`);
        lines.push(`  final answer: ${JSON.stringify(result.text.slice(0, 200))}`);
      } catch (error) {
        lines.push(`run ${run}: ERROR ${(error as Error).message.slice(0, 400)}`);
      } finally {
        if (run === 1 && process.env.OMEGA_COMPUTER_USE_RECORD) writeFileSync(process.env.OMEGA_COMPUTER_USE_RECORD, `${JSON.stringify(exchanges, null, 2)}\n`);
        await controller.stop();
      }
    }
    lines.push(`success rate: ${successes}/${RUNS}`);
    console.log(lines.join("\n"));
    expect(successes).toBeGreaterThan(0);
  }, 600_000);
});
