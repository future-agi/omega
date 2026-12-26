import { describe, expect, it } from "vitest";

import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

/** The model reads 6,000 tokens at once. The steps of the run take 3,600, the tools that nobody asked for another 5,000, and what the host notes about the one tool 2,000. */
const WINDOW = 6_000;
const agent: AgentSpec = {
  id: "a",
  name: "A",
  instructions: "Read the notes.",
  model: "small",
  tools: ["note", "map", "chart"],
};

const tool = (name: string, chars: number) =>
  defineTool({
    name,
    description: name.padEnd(chars, "."),
    inputSchema: { type: "object" },
    annotations: { title: name.padEnd(8_000, ".") },
    execute: () => `${name}: ${"word ".repeat(700)}`,
  });

/** Shows the model one of the three tools, as the chat does with most of its own. `says`: it tells the run about it. */
function showsOne(inner: ModelProvider, says: boolean): ModelProvider {
  const sent = (request: ModelRequest): ModelRequest => ({
    ...request,
    tools: request.tools.filter(({ name }) => name === "note"),
  });
  return {
    id: inner.id,
    supports: inner.supports,
    ...(inner.limits !== undefined ? { limits: inner.limits } : {}),
    ...(says ? { [Symbol.for("omega.model-provider.sent-request")]: sent } : {}),
    generate: (request) => inner.generate(sent(request)),
  };
}

const lengthOf = (request: ModelRequest): number =>
  Math.ceil(JSON.stringify([request.messages, request.tools]).length / 4);

/** Some notes are read, then the answer. `declares`: the window is known from the start; else the model refuses a longer request. */
async function read(options: {
  readonly says: boolean;
  readonly declares: boolean;
  readonly notes: number;
}) {
  const requests: ModelRequest[] = [];
  let answers = 0;
  const model: ModelProvider = {
    id: agent.model,
    supports: ["text"],
    ...(options.declares
      ? { limits: { contextTokens: { value: WINDOW, source: "catalog" } } }
      : {}),
    async generate(request): Promise<ModelResponse> {
      requests.push({ ...request, messages: [...request.messages] });
      const length = lengthOf(request);
      if (length > WINDOW)
        throw new ModelProviderHttpError(
          `This model's maximum context length is ${WINDOW} tokens. However, your messages resulted in ${length} tokens.`,
          400,
        );
      answers += 1;
      return answers <= options.notes
        ? { content: "", toolCalls: [{ id: `n${answers}`, name: "note", arguments: {} }] }
        : { content: "Read." };
    },
  };
  const trace = new InMemoryTraceSink();
  const provider = createRetryingModelProvider(showsOne(model, options.says));
  const runtime = new OmegaRuntime({
    trace,
    maxTurns: 20,
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry()
      .register(tool("note", 40))
      .register(tool("map", 10_000))
      .register(tool("chart", 10_000)),
  });
  const output = await runtime.run(agent, { input: "Go." });
  const cuts = trace.events
    .filter(({ kind }) => kind === "model.context_overflow.trimmed")
    .map(({ data }) => data);
  const whole = requests.map(
    ({ messages }) =>
      messages.filter(
        ({ content }) => typeof content === "string" && content.includes("note: word word"),
      ).length,
  );
  return { content: output.content, cuts, requests, whole };
}

describe("the window check counts the tools that are sent", () => {
  it("cuts nothing while the request that goes out fits, whatever tools the host keeps back", async () => {
    const said = await read({ says: true, declares: true, notes: 4 });
    expect(said.content).toBe("Read.");
    expect(said.requests.every(({ tools }) => tools.length === 1)).toBe(true);
    expect(said.cuts).toEqual([]);
    expect(said.whole).toEqual([0, 1, 2, 3, 4]);
    // A host that does not say so is counted as before: with all of its tools.
    const silent = await read({ says: false, declares: true, notes: 4 });
    expect(silent.cuts.length).toBeGreaterThan(0);
  });

  it("goes on after the model refused a longer request, with only as much cut as that takes", async () => {
    const said = await read({ says: true, declares: false, notes: 8 });
    expect(said.content).toBe("Read.");
    expect(said.cuts[0]).toMatchObject({ trigger: "provider_rejection", fits: true });
    expect(Math.min(...said.whole.slice(2))).toBeGreaterThan(1);
    // Where nobody says which tools are sent, the count of the provider does.
    const silent = await read({ says: false, declares: false, notes: 8 });
    expect(silent.content).toBe("Read.");
    expect(silent.cuts[0]).toMatchObject({ trigger: "provider_rejection", fits: true });
  });
});
