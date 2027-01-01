import { describe, expect, it } from "vitest";
import {
  createOmegaResponseModelProvider,
  createOmegaResponseModelProviderFromEnv,
} from "./index.js";

describe("createOmegaResponseModelProvider gateway routing & prefix pinning", () => {
  it("attaches X-Omega-Surface, X-Omega-Session-Id, and X-Omega-Eval-Flex and pins tool ordering", async () => {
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
          id: "resp_1",
          status: "completed",
          output: [
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
          ],
          usage: { input_tokens: 50, output_tokens: 4, total_tokens: 54 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const evalProvider = createOmegaResponseModelProviderFromEnv({
      env: {
        OMEGA_MODEL_BASE_URL: "https://gateway.example.test/v1",
        OMEGA_MODEL: "openai/gpt-6.3-astra",
        OMEGA_MODEL_API_KEY: "gw-test-key",
        OMEGA_GATEWAY_SURFACE: "omega_eval",
        OMEGA_SESSION_ID: "resp-eval-3",
        OMEGA_EVAL_FLEX: "1",
      },
      fetch: fetchStub,
    });

    await evalProvider.generate({
      agent: { id: "eval", name: "Eval", instructions: "Grade.", model: "openai/gpt-6.3-astra" },
      messages: [
        { role: "system", content: "Grade." },
        { role: "user", content: "Item 1" },
      ],
      tools: [
        {
          name: "tool_b",
          description: "B",
          inputSchema: {
            type: "object",
            properties: { z: { type: "string" }, a: { type: "string" } },
          },
        },
        { name: "tool_a", description: "A", inputSchema: { type: "object", properties: {} } },
      ],
      modalities: ["text"],
    });

    expect(captured).toHaveLength(1);
    expect(captured[0]!.headers["x-omega-surface"]).toBe("omega_eval");
    expect(captured[0]!.headers["x-omega-session-id"]).toBe("resp-eval-3");
    expect(captured[0]!.headers["x-omega-eval-flex"]).toBe("1");
    expect(captured[0]!.body["prompt_cache_key"]).toBe("resp-eval-3");
    const tools = captured[0]!.body["tools"] as Array<{ name: string }>;
    expect(tools.map((t) => t.name)).toEqual(["tool_a", "tool_b"]);

    const tuiProvider = createOmegaResponseModelProvider({
      baseUrl: "https://gateway.example.test/v1",
      model: "openai/gpt-6.3-astra",
      apiKey: "gw-test-key",
      gatewayRouting: { surface: "omega_tui" },
      fetch: fetchStub,
    });
    await tuiProvider.generate({
      agent: { id: "tui", name: "TUI", instructions: "Assist.", model: "openai/gpt-6.3-astra" },
      messages: [{ role: "user", content: "hi" }],
      modalities: ["text"],
      promptCache: { key: "tui-resp-77" },
    });
    expect(captured[1]!.headers["x-omega-surface"]).toBe("omega_tui");
    expect(captured[1]!.headers["x-omega-session-id"]).toBe("tui-resp-77");
    expect(captured[1]!.headers["x-omega-eval-flex"]).toBeUndefined();
  });
});
