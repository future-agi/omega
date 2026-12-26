/** A message of many steps in the full-screen chat, on a real runtime. */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  collector,
  createGitTestWorkspace,
  createLiveTuiController,
  fileOmegaHome,
  removeTestWorkspace,
  settledTurnCount,
  useLiveControllerHooks,
} from "./live-controller.test-helper.js";

useLiveControllerHooks();

/** Asks for one file after the other until `steps` were read, then answers. `file` names the file of a step. */
class ManyStepsProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  asked = 0;
  /** So many calls the model still makes when it was asked for its last answer. */
  callsAfterTheStop = 0;
  readonly said: string[] = [];
  constructor(
    private readonly steps: number,
    private readonly file: (step: number) => string,
    /** The message starts a background task, and that one reads the files. */
    private readonly inTask = false,
  ) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.said.push(JSON.stringify(request.messages.slice(-6)));
    if (this.inTask && !request.agent.id.startsWith("chat-sub-")) {
      if (request.messages.some((message) => message.role === "tool"))
        return { content: "The task runs." };
      return {
        content: "",
        toolCalls: [
          {
            id: "task",
            name: "start_background_task",
            arguments: { agent: "researcher", task: "read all pages" },
          },
        ],
      };
    }
    if (request.toolChoice === "none" && this.callsAfterTheStop > 0) {
      this.callsAfterTheStop -= 1;
      return {
        content: "",
        toolCalls: [{ id: "late", name: "file_read", arguments: { path: "f9.txt" } }],
      };
    }
    if (request.toolChoice === "none" || this.asked >= this.steps) {
      return { content: `I am through after ${this.asked} steps.` };
    }
    this.asked += 1;
    return {
      content: "",
      toolCalls: [
        { id: `step-${this.asked}`, name: "file_read", arguments: { path: this.file(this.asked) } },
      ],
    };
  }
}

describe("a message of many steps", () => {
  let workspaceRoot: string;
  beforeEach(async () => {
    workspaceRoot = await createGitTestWorkspace("omega-long-run-");
    for (let i = 0; i <= 120; i += 1)
      await writeFile(path.join(workspaceRoot, `f${i}.txt`), `page ${i}\n`);
  });
  afterEach(() => removeTestWorkspace(workspaceRoot));

  const ask = async (
    provider: ManyStepsProvider,
    env: Record<string, string> = {},
    text = "read all pages",
  ) => {
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        env: { ...fileOmegaHome(), OMEGA_CHAT_VERIFY: "0", ...env },
      },
      args: [
        "--model",
        "fixture",
        "--dangerously-allow-all-tools",
        "--max-retries",
        "0",
        "--no-society-auto",
      ],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit(text);
    await vi.waitFor(() => expect(settledTurnCount(c.status)).toBe(1), { timeout: 60_000 });
    const pause = c.messages.find((row) => /^(?:tool-call-cap|no-progress)-/u.test(row.id));
    return {
      controller,
      pause,
      last: c.messages.filter((row) => row.role === "assistant").at(-1)?.text,
    };
  };

  it("goes on past 32 steps to its answer", async () => {
    const provider = new ManyStepsProvider(120, (step) => `f${step}.txt`);
    const { pause, last } = await ask(provider);
    expect(provider.asked).toBe(120);
    expect(pause).toBeUndefined();
    expect(last).toBe("I am through after 120 steps.");
  }, 90_000);

  it("ends when its steps bring nothing new, with a last answer and the reason", async () => {
    const provider = new ManyStepsProvider(500, (step) => `f${step % 3}.txt`);
    const { pause, last } = await ask(provider);
    expect(provider.asked).toBe(38); // three files, each once more for free, and 32 steps that read them again
    expect(provider.said.join("")).toContain("Your last 32 steps repeated earlier ones");
    expect(last).toBe("I am through after 38 steps.");
    expect(pause?.id).toMatch(/^no-progress-/u);
    expect(pause?.text).toContain("The last 32 steps brought nothing new");
  }, 90_000);

  it("ends with an answer when the same step comes again and again, and keeps the number of the stop", async () => {
    const provider = new ManyStepsProvider(500, () => "f1.txt");
    provider.callsAfterTheStop = 1;
    const { pause, last } = await ask(provider);
    expect(provider.asked).toBe(36); // two outcomes by turns: the text, and that such reads were stopped
    expect(last).toBe("I am through after 36 steps.");
    expect(pause?.text).toContain("The last 32 steps brought nothing new");
    expect(provider.said.join("")).not.toContain("Your last 0 steps");
  }, 90_000);

  it("lets a background task go on past the 24 steps that it had of the message", async () => {
    const provider = new ManyStepsProvider(100, (step) => `f${step}.txt`, true);
    const { controller } = await ask(provider);
    const task = () => controller.listProcesses?.().find((p) => p.kind === "background-task");
    await vi.waitFor(() => expect(task()?.status).toBe("done"), {
      timeout: 60_000,
      interval: 1_000,
    });
    expect(provider.asked).toBe(100);
  }, 90_000);

  it("ends a background task whose steps bring nothing new", async () => {
    const provider = new ManyStepsProvider(500, (step) => `f${step % 2}.txt`, true);
    const { controller } = await ask(provider);
    const task = () => controller.listProcesses?.().find((p) => p.kind === "background-task");
    await vi.waitFor(() => expect(task()?.status).toBe("done"), {
      timeout: 60_000,
      interval: 1_000,
    });
    expect(provider.asked).toBe(36);
  }, 90_000);

  it("still ends at a number that somebody set, also when it is set alone", async () => {
    const provider = new ManyStepsProvider(120, (step) => `f${step}.txt`);
    const { pause } = await ask(provider, { OMEGA_MAX_TOOL_CALLS_PER_TURN: "40" });
    expect(provider.asked).toBe(40);
    expect(pause?.text).toContain("Tool-call limit reached (40 calls)");
  }, 90_000);
});
