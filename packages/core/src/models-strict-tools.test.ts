import { describe, expect, it } from "vitest";
import * as models from "./models.js";
import { collectModelStream } from "./streaming.js";
import type { ModelRequest } from "./types.js";

const cases = [
  { label: "true", strictTools: true, expected: { strict: true } },
  { label: "false", strictTools: false, expected: { strict: false } },
  { label: "null", strictTools: null, expected: {} },
  { label: "omitted", strictTools: undefined, expected: {} }
] as const;

function toolRequest(): ModelRequest {
  return {
    agent: { id: "strict-tools-agent", name: "Strict tools agent", instructions: "Read status.", model: "fixture-model" },
    modalities: ["text"],
    messages: [{ role: "user", content: "Read status." }],
    tools: [
      {
        name: "fs.read",
        description: "Read a file with an optional line limit.",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" }, head: { type: "number" } },
          required: ["path"],
          additionalProperties: false
        }
      },
      { name: "status.read", description: "Read status.", inputSchema: { type: "object", properties: {} } }
    ]
  };
}

describe("Chat Completions native strict tool schemas", () => {
  for (const operation of ["generate", "stream"] as const) {
    for (const { label, strictTools, expected } of cases) {
      it(`${operation}: strictTools ${label} controls function.strict`, async () => {
        let requestBody: Record<string, unknown> | undefined;
        const provider = new models.ChatCompletionsCompatibleProvider({
          id: "chat-strict-tools",
          model: "fixture-model",
          baseUrl: "https://example.test/v1",
          ...(strictTools === undefined ? {} : { strictTools }),
          fetch: async (_url, init) => {
            requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
            return operation === "stream"
              ? new Response(
                  'data: {"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
                  { headers: { "content-type": "text/event-stream" } }
                )
              : Response.json({ choices: [{ message: { content: "done" }, finish_reason: "stop" }] });
          }
        });
        const request = toolRequest();
        const originalSchemas = JSON.stringify(request.tools);

        const response = operation === "stream"
          ? await collectModelStream(provider.stream(request))
          : await provider.generate(request);

        expect(response.content).toBe("done");
        expect(requestBody?.tools).toStrictEqual(request.tools.map((tool) => ({
          type: "function",
          function: {
            name: tool.name.replaceAll(".", "_"),
            description: tool.description,
            parameters: tool.inputSchema,
            ...expected
          }
        })));
        expect(requestBody).not.toHaveProperty("strict");
        expect(JSON.stringify(request.tools)).toBe(originalSchemas);
        if (operation === "stream") expect(requestBody?.stream).toBe(true);
        else expect(requestBody).not.toHaveProperty("stream");
      });
    }
  }
});

describe("Responses strict tool schema compatibility", () => {
  for (const { label, strictTools, expected } of cases) {
    it(`generate: strictTools ${label} retains Responses strict semantics`, async () => {
      let requestBody: Record<string, unknown> | undefined;
      const provider = new models.StructuredResponsesProvider({
        id: "responses-strict-tools",
        model: "fixture-model",
        baseUrl: "https://example.test/v1",
        ...(strictTools === undefined ? {} : { strictTools }),
        fetch: async (_url, init) => {
          requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return Response.json({ id: "resp_strict", output_text: "done", output: [] });
        }
      });
      const request = toolRequest();
      const originalSchemas = JSON.stringify(request.tools);

      expect((await provider.generate(request)).content).toBe("done");
      expect(requestBody?.tools).toStrictEqual(request.tools.map((tool) => ({
        type: "function",
        name: tool.name.replaceAll(".", "_"),
        description: tool.description,
        parameters: tool.inputSchema,
        // Responses sends strict: false when strictTools is absent (StructuredResponsesProviderOptions.strictTools):
        // the API would otherwise try strict mode. Only null omits the field there.
        ...(strictTools === undefined ? { strict: false } : expected)
      })));
      expect(requestBody).not.toHaveProperty("strict");
      expect(JSON.stringify(request.tools)).toBe(originalSchemas);
    });
  }
});
