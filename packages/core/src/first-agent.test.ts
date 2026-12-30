import { describe, expect, it } from "vitest";
import { runAgent, tool } from "./index.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

describe("first code-first agent", () => {
  it("starts, runs its first tool, and returns the answer", async () => {
    const requests: ModelRequest[] = [];
    const model: ModelProvider = {
      id: "first-agent-test-model",
      supports: ["text"],
      async generate(request) {
        requests.push(request);
        const response: ModelResponse =
          requests.length === 1
            ? {
                content: "",
                toolCalls: [
                  { id: "weather-1", name: "get_weather", arguments: { city: "Lisbon" } },
                ],
              }
            : { content: "Lisbon is sunny and 24 degrees." };
        return response;
      },
    };
    const getWeather = tool({
      name: "get_weather",
      description: "Get today's forecast.",
      inputSchema: { city: "string" },
      execute: ({ city }) => ({ city, forecast: "sunny, 24 degrees" }),
    });

    const result = await runAgent(
      {
        name: "Weather helper",
        instructions: "Call get_weather before answering.",
        model: model.id,
        tools: [getWeather],
      },
      "What's the weather in Lisbon?",
      { providers: [model], autoTracing: false },
    );

    expect(result.content).toBe("Lisbon is sunny and 24 degrees.");
    expect(result.toolResults).toHaveLength(1);
    expect(result.toolResults[0]).toMatchObject({ name: "get_weather", ok: true });
    expect(requests).toHaveLength(2);
  });
});
