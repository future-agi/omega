import { describe, expect, it } from "vitest";
import { createInternalReviewModelProvider } from "./metacognition-port.js";
import { SapAiCoreChatProvider } from "./sap-ai-core-chat.js";
import type { AgentSpec, JsonObject, ModelRequest, ModelStreamEvent } from "./types.js";

const API = "https://sap-review-cap.example.invalid";
const SERVICE_KEY = {
  clientid: "review-cap-fixture",
  clientsecret: "fixture-only-not-a-credential",
  url: "https://sap-review-auth.example.invalid",
  serviceurls: { AI_API_URL: API },
};
const TOKEN_URL = `${SERVICE_KEY.url}/oauth/token`;
const COMPLETION_URL = `${API}/v2/inference/deployments/review-cap-fixture/v2/completion`;
const REPLY = JSON.stringify({ confidence: 0.9, rationale: "Checked the evidence." });
const AGENT: AgentSpec = {
  id: "core-metacognition", name: "Core monitor", instructions: "Assess confidence.",
  model: "sap-ai-core:gpt-5-mini",
};

type CompletionBody = {
  config: {
    modules: { prompt_templating: { model: { params: { max_completion_tokens?: number } } } };
    stream?: { enabled: boolean };
  };
};

function fixture(modelParams: JsonObject | undefined) {
  const urls: string[] = [];
  const bodies: CompletionBody[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    urls.push(url);
    if (url === TOKEN_URL) {
      return Response.json({ access_token: "fixture-oauth", token_type: "bearer", expires_in: 43199 });
    }
    if (url !== COMPLETION_URL) throw new Error(`Unexpected fixture URL: ${url}`);
    const body = JSON.parse(String(init?.body)) as CompletionBody;
    bodies.push(body);
    const shared = {
      id: "review-cap-completion", created: 1, model: "gpt-5-mini",
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    };
    if (body.config.stream?.enabled === true) {
      const chunk = {
        request_id: "review-cap-request",
        final_result: {
          ...shared, object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { role: "assistant", content: REPLY }, finish_reason: "stop" }],
        },
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    }
    return Response.json({
      request_id: "review-cap-request",
      final_result: {
        ...shared, object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: REPLY }, finish_reason: "stop" }],
      },
    });
  };
  const provider = createInternalReviewModelProvider(new SapAiCoreChatProvider({
    model: "gpt-5-mini", serviceKey: SERVICE_KEY, deploymentId: "review-cap-fixture", fetch: fetchImpl,
    ...(modelParams !== undefined ? { modelParams } : {}),
  }));
  return { provider, urls, bodies };
}

const CASES: readonly {
  name: string;
  mode: "generate" | "stream";
  modelParams?: JsonObject;
  callerCap?: number;
  expected: number;
}[] = [
  { name: "generate keeps the configured 256-token cap", mode: "generate", modelParams: { max_completion_tokens: 256 }, expected: 256 },
  { name: "stream keeps the configured 256-token cap", mode: "stream", modelParams: { max_completion_tokens: 256 }, expected: 256 },
  { name: "no configured cap keeps the 16384-token default", mode: "generate", expected: 16384 },
  { name: "explicit caller 1000 overrides configured 256", mode: "generate", modelParams: { max_completion_tokens: 256 }, callerCap: 1000, expected: 1000 },
  { name: "explicit caller 100 overrides configured 256", mode: "generate", modelParams: { max_completion_tokens: 256 }, callerCap: 100, expected: 100 },
  { name: "configured 100000 cannot raise the 16384-token default", mode: "generate", modelParams: { max_completion_tokens: 100000 }, expected: 16384 },
  { name: "max_tokens alone keeps the configured 300-token cap", mode: "generate", modelParams: { max_tokens: 300 }, expected: 300 },
];

describe("SAP internal review configured output cap on the wire", () => {
  for (const { name, mode, modelParams, callerCap, expected } of CASES) {
    it(name, async () => {
      const { provider, urls, bodies } = fixture(modelParams);
      const request: ModelRequest = {
        agent: AGENT, messages: [{ role: "user", content: "Assess the current evidence." }],
        tools: [], modalities: ["text"],
        ...(callerCap !== undefined ? { maxOutputTokens: callerCap } : {}),
      };
      if (mode === "stream") {
        const events: ModelStreamEvent[] = [];
        for await (const event of provider.stream!(request)) events.push(event);
        expect(events.at(-1)?.response?.content).toBe(REPLY);
      } else {
        expect((await provider.generate(request)).content).toBe(REPLY);
      }
      expect(urls).toEqual([TOKEN_URL, COMPLETION_URL]);
      expect(bodies).toHaveLength(1);
      expect(bodies[0]!.config.modules.prompt_templating.model.params.max_completion_tokens).toBe(expected);
      // Defaults must not mutate the caller's request.
      expect(request.maxOutputTokens).toBe(callerCap);
    });
  }
});
