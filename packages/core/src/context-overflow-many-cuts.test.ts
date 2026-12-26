import { describe, expect, it } from "vitest";

import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import type { AgentSpec, ModelProvider, ModelRequest } from "./types.js";

const WINDOW = 9_000;
const PEOPLE = Array.from(
  { length: 40 },
  (_, at) => `customer-${String(at).padStart(3, "0")}@shop.test`,
);
const LETTER = "your order is on its way and comes soon. ".repeat(22);
const agent: AgentSpec = {
  id: "a",
  name: "A",
  instructions: "Write to each of the forty customers once.",
  model: "small",
  tools: ["send_mail"],
};

/** One letter to each of forty people, a step each. The model knows only what stands in its request: it writes to the first one who is not named there. */
async function writeToAll(declares: boolean) {
  const sent: string[] = [];
  /** For every cut: who has a letter by then and is not named in the request any more. */
  const forgotten: string[][] = [];
  let standing = 0;
  const model: ModelProvider = {
    id: agent.model,
    supports: ["text"],
    ...(declares ? { limits: { inputTokens: { value: WINDOW, source: "catalog" } } } : {}),
    async generate(request: ModelRequest) {
      const text = JSON.stringify(request.messages);
      const size = Math.ceil((text.length + JSON.stringify(request.tools).length) / 4);
      if (size > WINDOW)
        throw new ModelProviderHttpError(
          `This model's maximum context length is ${WINDOW} tokens. However, your messages resulted in ${size} tokens.`,
          { status: 400 },
        );
      const steps = request.messages.filter(({ role }) => role === "tool").length;
      if (steps < standing) forgotten.push(sent.filter((to) => !text.includes(to)));
      standing = steps;
      const to = PEOPLE.find((person) => !text.includes(person));
      const usage = { inputTokens: size, outputTokens: 5 };
      return to === undefined || sent.length > 2 * PEOPLE.length
        ? { content: "All of them have a letter.", usage }
        : {
            content: "",
            toolCalls: [
              {
                id: `c${sent.length}`,
                name: "send_mail",
                arguments: { to, text: `Dear ${to}, ${LETTER}` },
              },
            ],
            usage,
          };
    },
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model),
    tools: new ToolRegistry().register(
      defineTool({
        name: "send_mail",
        description: "Sends a mail.",
        inputSchema: { type: "object" },
        execute: ({ to }) => {
          sent.push(String(to));
          return `Queued. ${"receipt ".repeat(250)}`;
        },
      }),
    ),
    maxTurns: 100,
  });
  const { content } = await runtime.run(agent, { input: "Go on until all forty have a letter." });
  return { sent, forgotten, content };
}

describe("a run that is cut again and again", () => {
  it.each([
    ["states its window", true],
    ["only refuses what is too long", false],
  ])("names every finished step after each cut, with a model that %s", async (_, declares) => {
    const { sent, forgotten, content } = await writeToAll(declares);
    expect(forgotten.length).toBeGreaterThanOrEqual(3);
    expect(forgotten.flat()).toEqual([]);
    expect(sent).toEqual(PEOPLE);
    expect(content).toBe("All of them have a letter.");
  });
});
