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
  type RuntimeToolResultHandler,
  ToolRegistry,
} from "@omega/core";
import { describe, expect, it } from "vitest";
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

  it("leaves a runtime without a context manager alone", () => {
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry() });
    const { run } = runtime;
    endWithAnAnswer(runtime);
    expect(runtime.run).toBe(run);
  });
});
