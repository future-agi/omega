import { describe, expect, it } from "vitest";
import {
  computePromptPrefixFingerprint,
  measurePrefixCacheOverlapRatio,
} from "@omega/model-provider-adapter";
import type { ModelRequest, ModelToolSchema } from "@omega/core";
import { createGatewayChatProvider } from "./gateway-billed-cost.js";
import { strictEvalArgs } from "../eval-flags.js";

function okChatResponse(): Response {
  return new Response(
    JSON.stringify({
      id: "cmpl_test",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 200, completion_tokens: 8, total_tokens: 208 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("gateway routing headers & prefix-cache pinning in CLI/TUI/Evals", () => {
  it("attaches X-Omega-Surface: omega_tui and dynamic sticky X-Omega-Session-Id on TUI gateway turns", async () => {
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
      return okChatResponse();
    };

    const provider = createGatewayChatProvider(
      {
        OMEGA_MODEL_BASE_URL: "https://gateway.example.test/v1",
        OMEGA_MODEL_API_KEY: "test-key",
        OMEGA_MODEL: "zai/glm-5.3",
      } as NodeJS.ProcessEnv,
      undefined,
      { maxRetries: 0, fetch: fetchStub },
    );

    const staticSystem =
      "You are Omega TUI assisting with production TypeScript systems. Follow open-core rules strictly. ".repeat(
        14,
      );
    const toolA: ModelToolSchema = {
      name: "read_file",
      description: "Read file contents from workspace.",
      inputSchema: {
        type: "object",
        required: ["path"],
        properties: { endLine: { type: "number" }, path: { type: "string" } },
      },
    };
    const toolB: ModelToolSchema = {
      name: "write_file",
      description: "Write file contents to workspace.",
      inputSchema: {
        properties: { content: { type: "string" }, path: { type: "string" } },
        type: "object",
        required: ["path", "content"],
      },
    };

    const turn1: ModelRequest = {
      agent: { id: "tui", name: "TUI", instructions: staticSystem, model: "zai/glm-5.3" },
      messages: [
        { role: "system", content: staticSystem },
        { role: "user", content: "Inspect auth.ts" },
      ],
      tools: [toolB, toolA],
      modalities: ["text"],
      promptCache: { key: "tui-sticky-session-1" },
    };
    const turn2: ModelRequest = {
      agent: { id: "tui", name: "TUI", instructions: staticSystem, model: "zai/glm-5.3" },
      messages: [
        { role: "system", content: staticSystem },
        { role: "user", content: "Inspect auth.ts" },
        { role: "assistant", content: "Inspected auth.ts." },
        { role: "user", content: "Add refresh rotation." },
      ],
      // Reversed tool order + reordered schema keys between turns.
      tools: [
        {
          ...toolA,
          inputSchema: {
            properties: { path: { type: "string" }, endLine: { type: "number" } },
            required: ["path"],
            type: "object",
          },
        },
        {
          ...toolB,
          inputSchema: {
            required: ["path", "content"],
            type: "object",
            properties: { path: { type: "string" }, content: { type: "string" } },
          },
        },
      ],
      modalities: ["text"],
      promptCache: { key: "tui-sticky-session-1" },
    };

    await provider.generate(turn1);
    await provider.generate(turn2);

    expect(captured).toHaveLength(2);
    for (const call of captured) {
      expect(call.headers["x-omega-surface"]).toBe("omega_tui");
      expect(call.headers["x-omega-session-id"]).toBe("tui-sticky-session-1");
      expect(call.headers["x-omega-eval-flex"]).toBeUndefined();
      expect(call.body["prompt_cache_key"]).toBe("tui-sticky-session-1");
    }

    // Wire tool serialization is 100% byte-identical across turns despite reversed input order & schema keys.
    expect(JSON.stringify(captured[0]!.body["tools"])).toBe(
      JSON.stringify(captured[1]!.body["tools"]),
    );
    expect(computePromptPrefixFingerprint(turn1)).toBe(computePromptPrefixFingerprint(turn2));
    expect(measurePrefixCacheOverlapRatio(turn1, turn2)).toBeGreaterThanOrEqual(0.85);
  });

  it("attaches X-Omega-Surface: omega_eval, sticky X-Omega-Session-Id, and X-Omega-Eval-Flex: 1 for evals", async () => {
    const capturedHeaders: Record<string, string>[] = [];
    const fetchStub: typeof fetch = async (_input, init) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      capturedHeaders.push(headers);
      return okChatResponse();
    };

    const evalProvider = createGatewayChatProvider(
      {
        OMEGA_MODEL_BASE_URL: "https://gateway.example.test/v1",
        OMEGA_MODEL_API_KEY: "test-key",
        OMEGA_MODEL: "zai/glm-5.3",
      } as NodeJS.ProcessEnv,
      undefined,
      {
        surface: "omega_eval",
        sessionId: "eval:suite-smoke:agent-1",
        evalFlex: true,
        maxRetries: 0,
        fetch: fetchStub,
      },
    );

    await evalProvider.generate({
      agent: { id: "agent-1", name: "Agent", instructions: "Solve.", model: "zai/glm-5.3" },
      messages: [
        { role: "system", content: "Solve." },
        { role: "user", content: "2 + 2?" },
      ],
      tools: [],
      modalities: ["text"],
    });

    expect(capturedHeaders[0]!["x-omega-surface"]).toBe("omega_eval");
    expect(capturedHeaders[0]!["x-omega-session-id"]).toBe("eval:suite-smoke:agent-1");
    expect(capturedHeaders[0]!["x-omega-eval-flex"]).toBe("1");

    // Refuses explicit evalFlex on omega_tui.
    expect(() =>
      createGatewayChatProvider(
        {
          OMEGA_MODEL_BASE_URL: "https://gateway.example.test/v1",
          OMEGA_MODEL: "zai/glm-5.3",
        } as NodeJS.ProcessEnv,
        undefined,
        { surface: "omega_tui", evalFlex: true },
      ),
    ).toThrow(/X-Omega-Eval-Flex/);

    // A stray OMEGA_EVAL_FLEX=1 in shell env must not break interactive omega_tui chat (and must not emit eval-flex header).
    const tuiWithStrayEnv = createGatewayChatProvider(
      {
        OMEGA_MODEL_BASE_URL: "https://gateway.example.test/v1",
        OMEGA_MODEL_API_KEY: "test-key",
        OMEGA_MODEL: "zai/glm-5.3",
        OMEGA_EVAL_FLEX: "1",
      } as NodeJS.ProcessEnv,
      undefined,
      { maxRetries: 0, fetch: fetchStub },
    );
    await tuiWithStrayEnv.generate({
      agent: { id: "tui", name: "TUI", instructions: "Help.", model: "zai/glm-5.3" },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"],
    });
    expect(capturedHeaders[1]!["x-omega-surface"]).toBe("omega_tui");
    expect(capturedHeaders[1]!["x-omega-eval-flex"]).toBeUndefined();
  });

  it("attaches X-Omega-Surface and X-Omega-Session-Id on OMEGA_ANTHROPIC_NATIVE=1 gateway routes", async () => {
    let capturedHeaders: Record<string, string> = {};
    const fetchStub: typeof fetch = async (_input, init) => {
      capturedHeaders = {};
      new Headers(init?.headers).forEach((value, key) => {
        capturedHeaders[key.toLowerCase()] = value;
      });
      return new Response(
        JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "zai/glm-5.3",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 20, output_tokens: 2, cache_read_input_tokens: 18 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const provider = createGatewayChatProvider(
      {
        OMEGA_MODEL_BASE_URL: "https://gateway.example.test/v1",
        OMEGA_MODEL_API_KEY: "test-key",
        OMEGA_MODEL: "zai/glm-5.3",
        OMEGA_ANTHROPIC_NATIVE: "1",
      } as NodeJS.ProcessEnv,
      undefined,
      { maxRetries: 0, fetch: fetchStub },
    );

    await provider.generate({
      agent: { id: "tui", name: "TUI", instructions: "Help.", model: "zai/glm-5.3" },
      messages: [
        { role: "system", content: "Help." },
        { role: "user", content: "Hi" },
      ],
      tools: [],
      modalities: ["text"],
      promptCache: { key: "anth-sticky-7" },
    });

    expect(capturedHeaders["x-omega-surface"]).toBe("omega_tui");
    expect(capturedHeaders["x-omega-session-id"]).toBe("anth-sticky-7");
  });

  it("accepts --eval-flex and --session-id in strictEvalArgs", () => {
    expect(
      strictEvalArgs([
        "--backend",
        "gateway",
        "--eval-flex",
        "--session-id",
        "eval-run-9",
        "suite.json",
      ]),
    ).toEqual(["--backend", "gateway", "--eval-flex", "--session-id", "eval-run-9", "suite.json"]);
  });
});
