import {
  defineTool,
  InMemoryTraceSink,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  OmegaRuntime,
  ProviderRegistry,
  RuntimeContextManager,
  type RuntimeModelResponseHandler,
  type RuntimeToolResultHandler,
  ToolRegistry,
} from "@omega/core";
import { describe, expect, it } from "vitest";
import { createNoProgressWatch, noProgressQuestion, noProgressStop } from "./no-progress.js";
import { endWithAnAnswer, stoppedInACircle } from "./last-answer.js";

const agent = {
  id: "a",
  name: "A",
  instructions: "Do it.",
  model: "m",
  tools: ["look"],
  sandbox: { mode: "none" as const },
};
/** Two equal steps are a fresh start, the second time the manager gives up. */
const thresholds = {
  compactAtTokenFraction: 0.99,
  consolidateAtEpisodicPressure: 1_000_000,
  stuckRepeatCount: 2,
  stallTurns: 1_000_000,
  maxFreshStarts: 1,
};

/** A model that asks for the same step for as long as it has tools, `steps` times at most. */
function chat(steps = 1_000) {
  const requests: ModelRequest[] = [];
  let looks = 0;
  const model: ModelProvider = {
    id: "m",
    supports: ["text", "tool_calling"] as never,
    async generate(request): Promise<ModelResponse> {
      requests.push(request);
      if (request.toolChoice === "none") return { content: "Not finished: the door is locked." };
      if (looks >= steps) return { content: "It is open." };
      looks += 1;
      return {
        content: "",
        toolCalls: [{ id: `look-${String(looks)}`, name: "look", arguments: { at: "door" } }],
      };
    },
  };
  const look = defineTool({
    name: "look",
    description: "Looks.",
    inputSchema: { type: "object", properties: { at: { type: "string" } } },
    execute: async () => ({ door: "locked" }),
  });
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model),
    tools: new ToolRegistry().register(look),
    trace,
    contextManager: new RuntimeContextManager({ thresholds, windowMax: 100_000 }),
  });
  const run = (onToolResult?: RuntimeToolResultHandler) =>
    runtime.run(
      agent,
      { input: "open the door" },
      onToolResult === undefined ? undefined : { onToolResult },
    );
  return { runtime, run, requests, trace, looks: () => looks };
}

describe("a run that goes round in a circle", () => {
  it("has no answer without this, which is what a person read before", async () => {
    const { run } = chat();
    const output = await run();
    expect(output.content).toBe("");
    expect(stoppedInACircle(output.id)).toBe(false);
  });

  it("ends one step later with a last answer without tools, and is known as not finished", async () => {
    const one = chat();
    endWithAnAnswer(one.runtime);
    const output = await one.run();
    expect(output.content).toBe("Not finished: the door is locked.");
    expect(stoppedInACircle(output.id)).toBe(true);
    // Two looks, the fresh start, two looks, and the one more.
    expect(one.looks()).toBe(5);
    expect(JSON.stringify(one.requests.at(-1)!.messages)).toContain(
      "[no progress] Your last steps brought nothing new",
    );
    expect(one.trace.events.filter(({ kind }) => kind === "context.escalated")).toEqual([]);
  });

  it("goes on as if nothing were when the model finds the answer in that step", async () => {
    const one = chat(4);
    endWithAnAnswer(one.runtime);
    const output = await one.run();
    expect(output.content).toBe("It is open.");
    expect(stoppedInACircle(output.id)).toBe(false);
  });

  it("does so in every run anew, and in two runs at the same time", async () => {
    const one = chat();
    endWithAnAnswer(one.runtime);
    for (const output of [await one.run(), ...(await Promise.all([one.run(), one.run()]))]) {
      expect(output.content).toBe("Not finished: the door is locked.");
      expect(stoppedInACircle(output.id)).toBe(true);
    }
  });

  it("keeps what the surface says after a step", async () => {
    const said: Message = { role: "user", content: "The person writes: try the window." };
    for (const told of [
      said,
      [said],
      { action: "continue" as const, messages: said },
      { action: "continue" as const, messages: [said] },
    ]) {
      const one = chat();
      endWithAnAnswer(one.runtime);
      let steps = 0;
      const output = await one.run(() => ((steps += 1) === 5 ? told : undefined));
      expect(output.content).toBe("Not finished: the door is locked.");
      expect(JSON.stringify(one.requests.at(-1)!.messages)).toContain("try the window");
    }
  });

  it("stops a run each time that it is given up, and once for all the results of one step", async () => {
    const review = async () => ({ decision: { action: "escalate", reason: "again" } });
    const told: unknown[] = [];
    const runtime = {
      contextManager: { reviewTurn: review },
      run: async (
        _agent: unknown,
        _input: unknown,
        options: { onToolResult: RuntimeToolResultHandler },
      ) => {
        for (const step of [1, 2]) {
          const { decision } = await runtime.contextManager.reviewTurn({ sandboxId: "run-1" });
          expect(decision.action, `step ${String(step)}`).toBe("continue");
          for (const _result of ["one", "two"])
            told.push(await options.onToolResult({} as never, { runId: "run-1" } as never));
        }
        return { id: "run-1" };
      },
    } as never as OmegaRuntime & {
      contextManager: { reviewTurn(input: object): ReturnType<typeof review> };
    };
    endWithAnAnswer(runtime);
    await runtime.run(agent, { input: "open the door" });
    expect(told).toMatchObject([
      { action: "finalize" },
      undefined,
      { action: "finalize" },
      undefined,
    ]);
  });

  /** A run whose model makes `steps` calls of a tool; `finds` says for which there is a hit. `says` stands beside each call. */
  async function searching(
    steps: number,
    finds: (step: number) => boolean,
    says = "",
    toolName = "grep",
  ) {
    const requests: ModelRequest[] = [];
    let step = 0;
    const model: ModelProvider = {
      id: "m",
      supports: ["text", "tool_calling"] as never,
      async generate(request): Promise<ModelResponse> {
        requests.push(request);
        if (request.toolChoice === "none")
          return { content: "Not found; the old modules are left." };
        if (step >= steps) return { content: "All done." };
        step += 1;
        return {
          content: says,
          toolCalls: [{ id: `s-${step}`, name: toolName, arguments: { at: `word ${step}` } }],
        };
      },
    };
    const tool = defineTool({
      name: toolName,
      description: "Searches.",
      inputSchema: { type: "object", properties: { at: { type: "string" } } },
      execute: async () =>
        finds(step) ? { matchCount: 1, matches: `hit ${step}` } : { matchCount: 0 },
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model),
      tools: new ToolRegistry().register(tool),
      maxTurns: 5_000,
      contextManager: new RuntimeContextManager({
        // Those of the chat (HARNESS_MONITOR_THRESHOLDS).
        thresholds: { ...thresholds, stuckRepeatCount: 4, stallTurns: 6, maxFreshStarts: 3 },
        windowMax: 10_000_000,
      }),
    });
    endWithAnAnswer(runtime);
    const output = await runtime.run({ ...agent, tools: [toolName] }, { input: "find it" });
    const asked = requests.filter(({ messages }) =>
      JSON.stringify(messages.at(-1)).includes("steps found nothing. Say in one sentence"),
    );
    return {
      answer: output.content,
      step,
      asked: asked.length,
      stopped: stoppedInACircle(output.id),
    };
  }

  it("asks once and then ends a run without a watch of its own whose new steps find nothing", async () => {
    expect(await searching(400, () => false)).toEqual({
      answer: "Not found; the old modules are left.",
      step: 66,
      asked: 1,
      stopped: true,
    });
  });

  it("lets it go on when its model says what it looks for", async () => {
    const run = await searching(400, () => false, "It must be in one of the old modules.");
    expect(run).toEqual({ answer: "All done.", step: 400, asked: 2, stopped: false });
  });

  it("does not come near a run of a thousand steps that finds something now and then", async () => {
    const run = await searching(1_000, (step) => step % 30 === 0);
    expect(run).toEqual({ answer: "All done.", step: 1_000, asked: 0, stopped: false });
  }, 60_000);

  it("does not end a run of a thousand steps that do their work without a word", async () => {
    const run = await searching(1_000, () => false, "", "save_row");
    expect(run).toEqual({ answer: "All done.", step: 1_000, asked: 1, stopped: false });
  }, 60_000);

  it("lets the words of the model reach the watch of its run, also without a context manager", async () => {
    const watch = createNoProgressWatch();
    const search = (word: number): void => {
      const call = { name: "grep", arguments: { pattern: `w${String(word)}` } };
      noProgressStop(watch, call, { ok: true, content: { matchCount: 0 } }, 0, "lean-1");
    };
    for (let word = 0; word < 50; word += 1) search(word);
    expect(noProgressQuestion(watch)).toHaveLength(1);
    const runtime = {
      run: async (
        _agent: unknown,
        _input: unknown,
        options: { onModelResponse: RuntimeModelResponseHandler },
      ) => {
        const said = { content: "It must be in one of the old modules." };
        await options.onModelResponse(said as never, { runId: "lean-1" } as never);
        return { id: "lean-1" };
      },
    } as never as OmegaRuntime;
    endWithAnAnswer(runtime);
    await runtime.run(agent, { input: "find it" });
    for (let word = 50; word < 200; word += 1) search(word);
    expect(watch.stopped()).toBe(false);
  });
});
