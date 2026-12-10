import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createOllamaChatProvider, type ModelProvider, type ModelRequest, type ModelResponse } from "@omega/core";
import { createLiveModel } from "@omega/core/testing";

import { createComputerUseAgent } from "./agent.js";
import { DEFAULT_COMPUTER_USE_APPS } from "./desktop.js";
import { computerUseImageExists } from "./image.js";
import { formatComputerUseEvent } from "./session-record.js";

/**
 * Hosted vision models, other than Gemini on Vertex AI (desktop.vertex.live.test.ts), drive the real desktop
 * with the generic computer tools: the editor task of the "Operate a desktop app" tutorial, and a calculator
 * task that ends in the editor. Each result is read back from the desktop's own filesystem (the note on disk),
 * never taken from what the model says. Every screenshot must reach the model as an image (no blind run).
 *
 *   docker build -t omega-computer-use:local docker/computer-use
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 OMEGA_COMPUTER_USE_MODELS="openrouter:openai/gpt-4o-mini,bedrock:amazon.nova-lite-v1:0" \
 *     OPENROUTER_API_KEY=... AWS_BEARER_TOKEN_BEDROCK=... AWS_REGION=us-east-1 \
 *     pnpm --filter @omega/computer-use-provider exec vitest run src/desktop-vendors.live.test.ts
 *
 * Spend is bounded per run: a run stops once its model calls have read OMEGA_COMPUTER_USE_MAX_INPUT_TOKENS
 * input tokens (default 300000) or made 20 calls. `<vendor>:<model>@low` sends each screenshot with
 * imageDetail "low" (OpenAI-family models bill a full-detail 1280x800 screenshot at tens of thousands of tokens).
 * `ollama:<model>` runs a local vision model with tool-result images on (`toolResultImages: "auto"`; OMEGA_TEST_OLLAMA_URL).
 * A model does not succeed every time; a task passes when it succeeds in any of OMEGA_COMPUTER_USE_RUNS runs (default 1).
 */

const DOCKER = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists());
const SPECS = (process.env.OMEGA_COMPUTER_USE_MODELS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const PREFIX = process.env.OMEGA_COMPUTER_USE_CONTAINER_PREFIX ?? "omega-computer-use-test";
const RUNS = Number(process.env.OMEGA_COMPUTER_USE_RUNS ?? "1");
const MAX_INPUT_TOKENS = Number(process.env.OMEGA_COMPUTER_USE_MAX_INPUT_TOKENS ?? "300000");
const MAX_CALLS = 20;
const NOTE = "/home/omega/note.txt";

const TASKS = [
  {
    id: "editor",
    task: "Open the editor, write 'Hello from Omega' in it and click Save.",
    passes: (note: string) => note.trim() === "Hello from Omega"
  },
  {
    id: "calculator",
    task: "Open the calculator and work out 1234 * 5678 by clicking its buttons. Then open the editor, type the result you read from the calculator display, and click Save.",
    passes: (note: string) => note.replace(/[\s,]/g, "").includes("7006652")
  }
] as const;

/** A layer over the provider that counts calls and input tokens and stops the run past the budget. */
function budgeted(provider: ModelProvider, meter: { calls: number; inputTokens: number; outputTokens: number }): ModelProvider {
  const generate = async (request: ModelRequest): Promise<ModelResponse> => {
    if (meter.calls >= MAX_CALLS) throw new Error(`computer-use live budget: ${MAX_CALLS} model calls reached`);
    if (meter.inputTokens >= MAX_INPUT_TOKENS) throw new Error(`computer-use live budget: ${meter.inputTokens} input tokens read`);
    meter.calls += 1;
    const response = await provider.generate(request);
    meter.inputTokens += response.usage?.inputTokens ?? 0;
    meter.outputTokens += response.usage?.outputTokens ?? 0;
    return response;
  };
  // `stream` is left out on purpose so every call goes through the meter.
  return Object.create(provider, { generate: { value: generate, enumerable: true }, stream: { value: undefined, enumerable: true } }) as ModelProvider;
}

/** The provider for a spec; Ollama sends a tool's image only when asked, as the browser live test does. */
function liveVisionModel(id: string): ModelProvider {
  if (!id.startsWith("ollama:")) return createLiveModel(id);
  return createOllamaChatProvider({ model: id.slice("ollama:".length), toolResultImages: "auto", ...(process.env.OMEGA_TEST_OLLAMA_URL ? { baseUrl: process.env.OMEGA_TEST_OLLAMA_URL } : {}) });
}

describe.skipIf(!DOCKER || SPECS.length === 0)("hosted vision models operate the real desktop", () => {
  for (const spec of SPECS) {
    const [id, detail] = spec.split("@") as [string, string | undefined];
    for (const { id: taskId, task, passes } of TASKS) {
      it(`${id}${detail ? ` (imageDetail ${detail})` : ""}: ${taskId} task, checked on disk`, async () => {
        const lines: string[] = [];
        let successes = 0;
        let blindRuns = 0;
        for (let run = 1; run <= RUNS; run += 1) {
          const meter = { calls: 0, inputTokens: 0, outputTokens: 0 };
          const model = budgeted(liveVisionModel(id), meter);
          const agent = createComputerUseAgent({
            model: model.id,
            desktop: { name: `${PREFIX}-${taskId}-${randomBytes(3).toString("hex")}`, apps: { ...DEFAULT_COMPUTER_USE_APPS, editor: ["xedit", NOTE] } },
            ...(detail === "low" || detail === "high" || detail === "auto" ? { tools: { imageDetail: detail } } : {})
          });
          const started = Date.now();
          try {
            const result = await agent.run(task, { providers: [model], maxTurns: MAX_CALLS });
            const note = (await agent.controller.desktop.readFile(NOTE).catch(() => "")) ?? "";
            const ok = passes(note);
            if (ok) successes += 1;
            const shots = JSON.stringify(result.toolResults).split('"screenshotDeliveredAsMedia":true').length - 1;
            const blind = JSON.stringify(result.toolResults).split('"screenshotDeliveredAsMedia":false').length - 1;
            if (blind > 0) blindRuns += 1;
            lines.push(`run ${run}: ${ok ? "ok" : "FAILED"} (${meter.calls} model calls, ${meter.inputTokens} in / ${meter.outputTokens} out tokens, ${result.toolResults.length} tool calls, ${shots} screenshots seen, ${blind} not seen, ${((Date.now() - started) / 1000).toFixed(1)} s; note.txt=${JSON.stringify(note.trim().slice(0, 80))})`);
            lines.push(...agent.record.events().filter((event) => event.kind !== "screenshot").map((event) => `  ${formatComputerUseEvent(event)}`));
            lines.push(`  final answer: ${JSON.stringify(String(result.content).slice(0, 200))}`);
          } catch (error) {
            const note = (await agent.controller.desktop.readFile(NOTE).catch(() => "")) ?? "";
            if (passes(note)) successes += 1;
            lines.push(`run ${run}: STOPPED ${(error as Error).message.slice(0, 300)} (${meter.calls} calls, ${meter.inputTokens} in tokens; note.txt=${JSON.stringify(note.trim().slice(0, 80))})`);
            lines.push(...agent.record.events().filter((event) => event.kind !== "screenshot").map((event) => `  ${formatComputerUseEvent(event)}`));
          } finally {
            await agent.close();
          }
        }
        lines.push(`${id} ${taskId}: success ${successes}/${RUNS}`);
        console.log(lines.join("\n"));
        expect(blindRuns).toBe(0);
        expect(successes).toBeGreaterThan(0);
      }, 900_000);
    }
  }
});
