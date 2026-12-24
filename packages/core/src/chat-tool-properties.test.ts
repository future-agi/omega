import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import type { JsonObject, ModelRequest } from "./types.js";

/** llama.cpp answers 400 "properties must be an object" to a whole request when one tool's `properties` is anything else. */
describe("a tool whose schema has no usable properties on the Chat Completions route", () => {
  it.each([
    ["null", null],
    ["a list", []],
    ["text", "@{city=}"],
  ])("sends an empty map for %s", async (_name, properties) => {
    let sent: { tools: { function: { parameters: JsonObject } }[] } | undefined;
    const model = new ChatCompletionsCompatibleProvider({
      id: "local",
      model: "local",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "",
      fetch: (async (_url: unknown, init?: RequestInit) => {
        sent = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    const inputSchema = { type: "object", properties } as unknown as JsonObject;
    // A parameter that is itself called `properties` is a normal entry of the map and stays.
    const named = { type: "object", properties: { properties: { type: "string" } } };
    await model.generate({
      messages: [{ role: "user", content: "hi" }],
      tools: [
        { name: "weather", description: "Weather.", inputSchema },
        { name: "edit", description: "Edit.", inputSchema: named },
      ],
    } as unknown as ModelRequest);
    expect(sent?.tools.map((tool) => tool.function.parameters)).toEqual([
      { type: "object", properties: {} },
      named,
    ]);
  });
});
