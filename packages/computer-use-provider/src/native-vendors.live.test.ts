import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import { ComputerUseController } from "./controller.js";
import { DockerDesktop } from "./docker-desktop.js";
import { computerUseImageExists } from "./image.js";
import { runAnthropicComputerUse } from "./native-anthropic.js";
import { runOpenAIComputerUse } from "./native-openai.js";
import type { NativeComputerUseResult } from "./native.js";
import { formatComputerUseEvent } from "./session-record.js";

/**
 * Anthropic's and OpenAI's own computer-use tools drive the real desktop: with the terminal opened
 * first, the model clicks into it, types a command and presses Return, and the file the shell wrote
 * is read back from the container. Each vendor runs only with its key (key-pending otherwise):
 *
 *   docker build -t omega-computer-use:local docker/computer-use
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 ANTHROPIC_API_KEY=... OMEGA_ANTHROPIC_COMPUTER_MODEL=claude-opus-5-5 OMEGA_ANTHROPIC_FALLBACKS=none \
 *   OPENAI_API_KEY=... OMEGA_OPENAI_COMPUTER_MODEL=gpt-6.1-sol \
 *     pnpm --filter @omega/computer-use-provider exec vitest run src/native-vendors.live.test.ts
 */

const DOCKER = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists());
const PREFIX = process.env.OMEGA_COMPUTER_USE_CONTAINER_PREFIX ?? "omega-computer-use-test";
const TASK = "Click inside the terminal window, type exactly `echo omega-native > /home/omega/native.txt` and press Enter. Then say you are done.";

/** The last reply's stop reason and block types, printed when a run fails (never the request: it holds the key). */
let lastReply = "";
/** The models that served the replies, in order (Anthropic names the fallback model when one ran). */
const servedBy: string[] = [];
const recordingFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, init);
  const body = await response.clone().json().catch(() => undefined) as Record<string, unknown> | undefined;
  const blocks = (body?.content ?? body?.output) as { type?: string }[] | undefined;
  if (typeof body?.model === "string") servedBy.push(body.model);
  lastReply = `HTTP ${response.status} stop_reason=${String(body?.stop_reason ?? body?.status)} blocks=${(blocks ?? []).map((block) => block.type).join(",")} stop_details=${JSON.stringify(body?.stop_details ?? null)}`;
  return response;
};

async function terminalTask(run: (controller: ComputerUseController) => Promise<NativeComputerUseResult>): Promise<void> {
  servedBy.length = 0;
  const desktop = new DockerDesktop({ name: `${PREFIX}-native-${randomBytes(3).toString("hex")}` });
  const controller = new ComputerUseController({ desktop });
  try {
    await controller.perform({ type: "open_app", app: "terminal" }, { tool: "setup" });
    await controller.perform({ type: "wait", ms: 1500 }, { tool: "setup" });
    const result = await run(controller);
    const written = (await desktop.readFile("/home/omega/native.txt").catch(() => "")).trim();
    // The actions it took, as the Computer use page shows them, then a one-line summary.
    const lines = controller.record.events().filter((event) => event.kind === "action").map(formatComputerUseEvent);
    lines.push(`model calls: ${result.turns}, finished: ${result.finished}${result.stopReason !== undefined ? `, stopped: ${result.stopReason}` : ""}`, `native.txt: ${JSON.stringify(written)}`, `served by: ${[...new Set(servedBy)].join(", ")}`);
    console.log(lines.join("\n"));
    if (written !== "omega-native") {
      console.log(`calls: ${result.calls.map((call) => `${call.name}=${call.outcome.ok ? "ok" : call.outcome.error}`).join("; ")}`);
      console.log(`last text: ${result.text.slice(0, 1000)}`);
      console.log(`last reply: ${lastReply}`);
    }
    expect(written).toBe("omega-native");
  } finally {
    await controller.stop();
  }
}

describe.skipIf(!DOCKER || !process.env.ANTHROPIC_API_KEY)("Anthropic's computer-use toolset on the real desktop", () => {
  it("runs the terminal task", async () => {
    await terminalTask((controller) => runAnthropicComputerUse({
      controller,
      model: process.env.OMEGA_ANTHROPIC_COMPUTER_MODEL ?? "claude-opus-5-5",
      apiKey: process.env.ANTHROPIC_API_KEY!,
      fetch: recordingFetch,
      task: TASK,
      maxTurns: 12,
      // The API re-runs a declined reply on another model by default; OMEGA_ANTHROPIC_FALLBACKS=none turns that off.
      ...(process.env.OMEGA_ANTHROPIC_FALLBACKS === "none" ? { fallbacks: "none" as const } : {})
    }));
  }, 300_000);
});

describe.skipIf(!DOCKER || !process.env.OPENAI_API_KEY)("OpenAI's computer tool on the real desktop", () => {
  it("runs the terminal task", async () => {
    await terminalTask((controller) => runOpenAIComputerUse({
      controller,
      model: process.env.OMEGA_OPENAI_COMPUTER_MODEL ?? "gpt-6.1-sol",
      apiKey: process.env.OPENAI_API_KEY!,
      fetch: recordingFetch,
      task: TASK,
      maxTurns: 12
    }));
  }, 300_000);
});
