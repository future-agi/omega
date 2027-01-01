import { describe, expect, it } from "vitest";
import { createOmegaChatModelProvider, createOmegaChatModelProviderFromEnv } from "./index.js";

describe("createOmegaChatModelProvider gateway routing & prefix pinning", () => {
  it("attaches X-Omega-Surface, sticky X-Omega-Session-Id, and X-Omega-Eval-Flex while canonicalizing tool schemas", async () => {
    const captured: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const fetchStub: typeof fetch = async (_input, init) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      captured.push({
        headers,
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({
          id: "cmpl_1",
          object: "chat.completion",
          choices: [
            { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const evalProvider = createOmegaChatModelProviderFromEnv({
      env: {
        OMEGA_MODEL_BASE_URL: "https://gateway.example.test/v1",
        OMEGA_MODEL: "zai/glm-5.3",
        OMEGA_MODEL_API_KEY: "gw-test-key",
        OMEGA_GATEWAY_SURFACE: "omega_eval",
        OMEGA_SESSION_ID: "eval-batch-7",
        OMEGA_EVAL_FLEX: "1",
      },
      fetch: fetchStub,
    });

    await evalProvider.generate({
      agent: { id: "eval", name: "Eval", instructions: "Score cleanly.", model: "zai/glm-5.3" },
      messages: [
        { role: "system", content: "Score cleanly." },
        { role: "user", content: "Case 1" },
      ],
      tools: [
        {
          name: "z_tool",
          description: "Z",
          inputSchema: {
            type: "object",
            properties: { b: { type: "string" }, a: { type: "string" } },
          },
        },
        {
          name: "a_tool",
          description: "A",
          inputSchema: { properties: { x: { type: "number" } }, type: "object" },
        },
      ],
      modalities: ["text"],
    });

    expect(captured).toHaveLength(1);
    expect(captured[0]!.headers["x-omega-surface"]).toBe("omega_eval");
    expect(captured[0]!.headers["x-omega-session-id"]).toBe("eval-batch-7");
    expect(captured[0]!.headers["x-omega-eval-flex"]).toBe("1");
    expect(captured[0]!.body["prompt_cache_key"]).toBe("eval-batch-7");
    const tools = captured[0]!.body["tools"] as Array<{
      function: { name: string; parameters: Record<string, unknown> };
    }>;
    expect(tools.map((t) => t.function.name)).toEqual(["a_tool", "z_tool"]);
    expect(
      Object.keys(tools[1]!.function.parameters["properties"] as Record<string, unknown>),
    ).toEqual(["a", "b"]);

    // Dynamic {session_id} resolves from request.promptCache.key for TUI turns.
    const tuiProvider = createOmegaChatModelProvider({
      baseUrl: "https://gateway.example.test/v1",
      model: "zai/glm-5.3",
      apiKey: "gw-test-key",
      gatewayRouting: { surface: "omega_tui" },
      fetch: fetchStub,
    });
    await tuiProvider.generate({
      agent: { id: "tui", name: "TUI", instructions: "Help.", model: "zai/glm-5.3" },
      messages: [{ role: "user", content: "hi" }],
      modalities: ["text"],
      promptCache: { key: "tui-session-99" },
    });
    expect(captured[1]!.headers["x-omega-surface"]).toBe("omega_tui");
    expect(captured[1]!.headers["x-omega-session-id"]).toBe("tui-session-99");
    expect(captured[1]!.headers["x-omega-eval-flex"]).toBeUndefined();
  });
});
