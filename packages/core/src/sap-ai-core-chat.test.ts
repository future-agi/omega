import { describe, expect, it } from "vitest";
import {
  SAP_AI_CORE_DEFAULT_RESOURCE_GROUP,
  SapAiCoreChatProvider,
  createProviderFromModel,
  createSapAiCoreChatProvider,
  type ModelRequest,
  type ModelStreamEvent
} from "./index.js";
import { createSapOrchestrationDeploymentLookup } from "./sap-ai-core-auth.js";

const AGENT = { id: "tester", name: "tester", instructions: "test", model: "sap-ai-core:gpt-5-mini" } as unknown as ModelRequest["agent"];
const API = "https://api.ai.prod.eu-central-1.aws.ml.hana.ondemand.com";
const SERVICE_KEY = {
  clientid: "sb-omega!b1|aicore!b540",
  clientsecret: "client-secret-1",
  url: "https://omega.authentication.eu10.hana.ondemand.com",
  identityzone: "omega",
  serviceurls: { AI_API_URL: API }
};
const TOKEN_URL = `${SERVICE_KEY.url}/oauth/token`;
const DEPLOYMENTS_URL = `${API}/v2/lm/deployments?scenarioId=orchestration&status=RUNNING`;
const COMPLETION_URL = `${API}/v2/inference/deployments/d-orch-1/v2/completion`;

interface Recorded {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

function recordingFetch(responses: readonly (() => Response)[]): { fetch: typeof fetch; requests: Recorded[] } {
  const requests: Recorded[] = [];
  let next = 0;
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    requests.push({ url: String(input), method: init?.method ?? "GET", headers, body: String(init?.body) });
    const respond = responses[next];
    next += 1;
    if (respond === undefined) throw new Error("no scripted response left");
    return respond();
  }) as typeof fetch;
  return { fetch: fake, requests };
}

function json(body: unknown, status = 200): () => Response {
  return () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function sse(chunks: readonly unknown[], done = true): () => Response {
  const text = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : "");
  return () => new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function oauth(token: string, expiresIn = 43199): () => Response {
  return json({ access_token: token, token_type: "bearer", expires_in: expiresIn, scope: "uaa.resource", jti: "j" });
}

function deployments(...ids: readonly string[]): () => Response {
  return json({
    count: ids.length,
    resources: ids.map((id) => ({ id, deploymentUrl: `${API}/v2/inference/deployments/${id}`, scenarioId: "orchestration", status: "RUNNING" }))
  });
}

function completion(message: Record<string, unknown>, finishReason = "stop"): () => Response {
  return json({
    request_id: "req-1",
    intermediate_results: { templating: [], llm: {} },
    final_result: {
      id: "chatcmpl-1",
      object: "chat.completion",
      created: 1,
      model: "gpt-5-mini",
      choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: finishReason }],
      usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 }
    }
  });
}

function bodyOf(recorded: Recorded): Record<string, unknown> {
  return JSON.parse(recorded.body) as Record<string, unknown>;
}

function request(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent: AGENT,
    messages: [
      { role: "system", content: "House rules." },
      { role: "user", content: "What is the capital of Portugal?" }
    ],
    tools: [],
    modalities: ["text"],
    ...overrides
  };
}

const ORDER_TOOL = {
  name: "orders.status",
  description: "Status of one order.",
  inputSchema: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"] }
};

describe("SapAiCoreChatProvider.generate", () => {
  it("exchanges the service key, finds the orchestration deployment and sends the conversation as messages_history", async () => {
    const wire = recordingFetch([oauth("oauth-1"), deployments("d-orch-1", "d-orch-2"), completion({ content: "Lisbon." })]);
    const provider = createSapAiCoreChatProvider({ model: "gpt-5-mini", serviceKey: JSON.stringify(SERVICE_KEY), fetch: wire.fetch });

    const response = await provider.generate(request({ temperature: 0.3, maxOutputTokens: 200 }));

    expect(provider.id).toBe("sap-ai-core:gpt-5-mini");
    const [token, lookup, call] = wire.requests;
    expect(token!.url).toBe(TOKEN_URL);
    expect(token!.method).toBe("POST");
    expect(token!.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(token!.body))).toEqual({
      grant_type: "client_credentials",
      client_id: SERVICE_KEY.clientid,
      client_secret: SERVICE_KEY.clientsecret
    });
    expect(lookup!.url).toBe(DEPLOYMENTS_URL);
    expect(lookup!.method).toBe("GET");
    expect(lookup!.headers.authorization).toBe("Bearer oauth-1");
    expect(lookup!.headers["ai-resource-group"]).toBe(SAP_AI_CORE_DEFAULT_RESOURCE_GROUP);
    expect(call!.url).toBe(COMPLETION_URL);
    expect(call!.headers.authorization).toBe("Bearer oauth-1");
    expect(call!.headers["ai-resource-group"]).toBe("default");
    expect(bodyOf(call!)).toEqual({
      config: {
        modules: {
          prompt_templating: { model: { name: "gpt-5-mini", params: { temperature: 0.3, max_completion_tokens: 200 } } }
        }
      },
      messages_history: [
        { role: "system", content: "House rules." },
        { role: "user", content: "What is the capital of Portugal?" }
      ]
    });
    expect(response.content).toBe("Lisbon.");
    expect(response.usage).toEqual({ inputTokens: 20, outputTokens: 3, totalTokens: 23 });
    expect(response.raw).toMatchObject({ request_id: "req-1", object: "chat.completion" });
  });

  it("reuses the token and the deployment on the next call", async () => {
    const wire = recordingFetch([oauth("oauth-1"), deployments("d-orch-1"), completion({ content: "a" }), completion({ content: "b" })]);
    const provider = new SapAiCoreChatProvider({ model: "gpt-5-mini", serviceKey: SERVICE_KEY, fetch: wire.fetch });
    await provider.generate(request());
    expect((await provider.generate(request())).content).toBe("b");
    expect(wire.requests.map((recorded) => recorded.url)).toEqual([TOKEN_URL, DEPLOYMENTS_URL, COMPLETION_URL, COMPLETION_URL]);
  });

  it("puts the last message in the template, as placeholders, when tools are offered, and maps the tool call back", async () => {
    const wire = recordingFetch([
      oauth("t"),
      deployments("d-orch-1"),
      completion(
        { content: "", tool_calls: [{ id: "call-1", type: "function", function: { name: "orders_status", arguments: "{\"orderId\":\"A-1001\"}" } }] },
        "tool_calls"
      ),
      completion({ content: "It shipped." })
    ]);
    const provider = new SapAiCoreChatProvider({ model: "gpt-5-mini", serviceKey: SERVICE_KEY, fetch: wire.fetch });

    const first = await provider.generate(request({
      tools: [ORDER_TOOL],
      toolChoice: "required",
      messages: [
        { role: "system", content: "House rules." },
        { role: "user", content: "Where is {{?order}} A-1001?" }
      ]
    }));
    expect(bodyOf(wire.requests[2]!)).toEqual({
      config: {
        modules: {
          prompt_templating: {
            prompt: {
              template: [{ role: "user", content: "{{?omega_text_0}}" }],
              tools: [{ type: "function", function: { name: "orders_status", description: ORDER_TOOL.description, parameters: ORDER_TOOL.inputSchema } }]
            },
            model: { name: "gpt-5-mini", params: { tool_choice: "required" } }
          }
        }
      },
      placeholder_values: { omega_text_0: "Where is {{?order}} A-1001?" },
      messages_history: [{ role: "system", content: "House rules." }]
    });
    expect(first.toolCalls).toEqual([{ id: "call-1", name: "orders.status", arguments: { orderId: "A-1001" } }]);

    await provider.generate(request({
      tools: [ORDER_TOOL],
      messages: [
        { role: "user", content: "Where is A-1001?" },
        { role: "assistant", content: "", toolCalls: first.toolCalls! },
        { role: "tool", toolCallId: "call-1", content: "shipped {% raw %} {{ eta }}" }
      ]
    }));
    const replay = bodyOf(wire.requests[3]!);
    expect(replay.messages_history).toEqual([
      { role: "user", content: "Where is A-1001?" },
      { role: "assistant", tool_calls: [{ id: "call-1", type: "function", function: { name: "orders_status", arguments: "{\"orderId\":\"A-1001\"}" } }] }
    ]);
    expect(replay.placeholder_values).toEqual({ omega_text_0: "shipped {% raw %} {{ eta }}" });
    expect(replay.config).toMatchObject({
      modules: { prompt_templating: { prompt: { template: [{ role: "tool", tool_call_id: "call-1", content: "{{?omega_text_0}}" }] } } }
    });
  });

  it("sends responseFormat, the model version and extra model params; text parts become placeholders and images stay", async () => {
    const wire = recordingFetch([oauth("t"), deployments("d-orch-1"), completion({ content: "{\"city\":\"Lisbon\"}" })]);
    const provider = new SapAiCoreChatProvider({
      model: "anthropic--claude-4.5-sonnet",
      serviceKey: SERVICE_KEY,
      modelVersion: "1",
      modelParams: { top_p: 0.9, temperature: 1 },
      responseFormat: { type: "json_object" },
      fetch: wire.fetch
    });
    await provider.generate(request({
      temperature: 0.2,
      reasoningEffort: "low",
      modalities: ["text", "image"],
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "Which city is this?" },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }
        ]
      }]
    }));
    expect(bodyOf(wire.requests[2]!)).toEqual({
      config: {
        modules: {
          prompt_templating: {
            prompt: {
              template: [{
                role: "user",
                content: [
                  { type: "text", text: "{{?omega_text_0}}" },
                  { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } }
                ]
              }],
              response_format: { type: "json_object" }
            },
            model: { name: "anthropic--claude-4.5-sonnet", version: "1", params: { top_p: 0.9, temperature: 0.2, reasoning_effort: "low" } }
          }
        }
      },
      placeholder_values: { omega_text_0: "Which city is this?" }
    });
  });

  it("calls a given deployment in a given resource group without a lookup", async () => {
    const wire = recordingFetch([oauth("t"), completion({ content: "ok" })]);
    const provider = new SapAiCoreChatProvider({
      model: "gpt-5-mini",
      serviceKey: SERVICE_KEY,
      deploymentId: "d-team",
      resourceGroup: "team-a",
      fetch: wire.fetch
    });
    await provider.generate(request());
    expect(wire.requests[1]!.url).toBe(`${API}/v2/inference/deployments/d-team/v2/completion`);
    expect(wire.requests[1]!.headers["ai-resource-group"]).toBe("team-a");
  });

  it("uses a token function and an API URL in place of a service key", async () => {
    const wire = recordingFetch([deployments("d-orch-1"), completion({ content: "ok" })]);
    const provider = new SapAiCoreChatProvider({ model: "gpt-5-mini", token: () => "my-bearer", apiUrl: `${API}/`, fetch: wire.fetch });
    await provider.generate(request());
    expect(wire.requests.map((recorded) => recorded.url)).toEqual([DEPLOYMENTS_URL, COMPLETION_URL]);
    expect(wire.requests[0]!.headers.authorization).toBe("Bearer my-bearer");
    expect(wire.requests[1]!.headers.authorization).toBe("Bearer my-bearer");
  });

  it("gets a new token and retries once when the call answers 401", async () => {
    const wire = recordingFetch([oauth("stale"), deployments("d-orch-1"), json({ error: { code: 401, message: "expired" } }, 401), oauth("fresh"), completion({ content: "ok" })]);
    const provider = new SapAiCoreChatProvider({ model: "gpt-5-mini", serviceKey: SERVICE_KEY, fetch: wire.fetch });
    expect((await provider.generate(request())).content).toBe("ok");
    expect(wire.requests[2]!.headers.authorization).toBe("Bearer stale");
    expect(wire.requests[3]!.url).toBe(TOKEN_URL);
    expect(wire.requests[4]!.headers.authorization).toBe("Bearer fresh");
  });

  it("gets a new token and retries the deployment lookup once when it answers 401", async () => {
    const wire = recordingFetch([oauth("stale"), json({ error: { code: 401, message: "expired" } }, 401), oauth("fresh"), deployments("d-orch-1"), completion({ content: "ok" })]);
    const provider = new SapAiCoreChatProvider({ model: "gpt-5-mini", serviceKey: SERVICE_KEY, fetch: wire.fetch });
    expect((await provider.generate(request())).content).toBe("ok");
    expect(wire.requests.map((recorded) => recorded.url)).toEqual([TOKEN_URL, DEPLOYMENTS_URL, TOKEN_URL, DEPLOYMENTS_URL, COMPLETION_URL]);
    expect(wire.requests[1]!.headers.authorization).toBe("Bearer stale");
    expect(wire.requests[3]!.headers.authorization).toBe("Bearer fresh");
    expect(wire.requests[4]!.headers.authorization).toBe("Bearer fresh");
  });

  it("lets a call aborted during the deployment lookup stop waiting while the shared lookup goes on", async () => {
    let release: () => void = () => undefined;
    const signals: (AbortSignal | null | undefined)[] = [];
    // Like fetch: the lookup fails when the signal it was given fires.
    const fetchImpl = ((_input: string | URL | Request, init?: RequestInit) => {
      signals.push(init?.signal);
      return new Promise<Response>((resolve, reject) => {
        release = () => resolve(deployments("d-orch-1")());
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
    }) as typeof fetch;
    const lookup = createSapOrchestrationDeploymentLookup({ apiUrl: API, resourceGroup: "default", bearer: () => "t", providerId: "sap-ai-core:m", fetch: fetchImpl, timeoutMs: 0 });
    const first = new AbortController();

    const aborted = lookup(first.signal);
    const waiting = lookup();
    first.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    release();

    expect(await waiting).toBe("d-orch-1");
    expect(signals).toEqual([undefined]);
  });

  it("names each failure", async () => {
    const none = recordingFetch([oauth("t"), deployments()]);
    await expect(new SapAiCoreChatProvider({ model: "m", serviceKey: SERVICE_KEY, fetch: none.fetch }).generate(request())).rejects.toThrow(
      "Model provider sap-ai-core:m found no RUNNING orchestration deployment in resource group 'default'. Deploy the orchestration scenario, or pass deploymentId."
    );

    const refused = recordingFetch([json({ error: "unauthorized", error_description: "Bad credentials" }, 401)]);
    await expect(new SapAiCoreChatProvider({ model: "m", serviceKey: SERVICE_KEY, fetch: refused.fetch }).generate(request())).rejects.toThrow(
      "Model provider sap-ai-core:m failed to get an SAP AI Core OAuth token: 401 {\"error\":\"unauthorized\",\"error_description\":\"Bad credentials\"}"
    );

    const badModel = recordingFetch([oauth("t"), deployments("d-orch-1"), json({ error: { request_id: "r", code: 400, message: "Model gpt-9 not supported.", location: "LLM Module" } }, 400)]);
    await expect(new SapAiCoreChatProvider({ model: "gpt-9", serviceKey: SERVICE_KEY, fetch: badModel.fetch }).generate(request())).rejects.toThrow(
      "Model provider sap-ai-core:gpt-9 failed: 400 {\"error\":{\"request_id\":\"r\",\"code\":400,\"message\":\"Model gpt-9 not supported.\",\"location\":\"LLM Module\"}}"
    );

    const empty = recordingFetch([oauth("t"), deployments("d-orch-1"), json({ request_id: "r", intermediate_results: {} })]);
    await expect(new SapAiCoreChatProvider({ model: "m", serviceKey: SERVICE_KEY, fetch: empty.fetch }).generate(request())).rejects.toThrow(
      "Model provider sap-ai-core:m got an SAP AI Core answer with no final_result."
    );
  });

  it("refuses to build without a usable credential, and never echoes the key", () => {
    expect(() => new SapAiCoreChatProvider({ model: "m" })).toThrow(
      "sap-ai-core:m needs an SAP AI Core service key (serviceKey) or a token function (token)."
    );
    expect(() => new SapAiCoreChatProvider({ model: "m", token: () => "t" })).toThrow(
      "sap-ai-core:m needs the AI API URL (apiUrl) when it is given a token function."
    );
    let parseError: unknown;
    try {
      new SapAiCoreChatProvider({ model: "m", serviceKey: "{\"clientsecret\": \"leak-me\"" });
    } catch (error) {
      parseError = error;
    }
    expect(String(parseError)).toBe("Error: sap-ai-core:m's SAP AI Core service key is not valid JSON.");
    expect(() => new SapAiCoreChatProvider({ model: "m", serviceKey: { ...SERVICE_KEY, serviceurls: {} } as never })).toThrow(
      "sap-ai-core:m's SAP AI Core service key has no serviceurls.AI_API_URL."
    );
    const { clientsecret: _secret, ...certificateKey } = SERVICE_KEY;
    expect(() => new SapAiCoreChatProvider({ model: "m", serviceKey: { ...certificateKey, "credential-type": "x509", certificate: "c", key: "k" } as never })).toThrow(
      "sap-ai-core:m's SAP AI Core service key uses certificate (x509) credentials, which this provider cannot exchange: pass a token function and apiUrl instead."
    );
  });

  it("estimates at least the bytes it sends, for a hard spend budget", async () => {
    const wire = recordingFetch([oauth("t"), deployments("d-orch-1"), completion({ content: "ok" })]);
    const provider = new SapAiCoreChatProvider({ model: "gpt-5-mini", serviceKey: SERVICE_KEY, modelVersion: "2025-08-07", fetch: wire.fetch });
    const call = request({ tools: [ORDER_TOOL], maxOutputTokens: 100, messages: [{ role: "user", content: "Status of A-1, A-2, A-3?" }] });
    const estimate = provider.hardBudget.estimateInputTokens(call);
    await provider.generate(call);
    expect(estimate).toBeGreaterThanOrEqual(new TextEncoder().encode(wire.requests[2]!.body).byteLength);
  });
});

describe("SapAiCoreChatProvider.stream", () => {
  it("enables the stream in config, asks for usage in the model params and reads deltas, a tool call and usage", async () => {
    const chunk = (finalResult: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}) => ({
      request_id: "req-9",
      ...extra,
      ...(finalResult !== undefined ? { final_result: { id: "c", object: "chat.completion.chunk", created: 1, model: "gpt-5-mini", ...finalResult } } : {})
    });
    const wire = recordingFetch([
      oauth("t"),
      deployments("d-orch-1"),
      sse([
        chunk(undefined, { intermediate_results: { templating: [{ role: "user", content: "Where is A?" }] } }),
        chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "Checking" } }] }),
        chunk({ choices: [{ index: 0, delta: { content: "", tool_calls: [{ index: 0, id: "tc-1", type: "function", function: { name: "orders_status", arguments: "" } }] } }] }),
        chunk({ choices: [{ index: 0, delta: { content: "", tool_calls: [{ index: 0, function: { arguments: "{\"orderId\":\"A\"}" } }] } }] }),
        chunk({ choices: [{ index: 0, delta: { content: "" }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62 } })
      ])
    ]);
    const provider = new SapAiCoreChatProvider({ model: "gpt-5-mini", serviceKey: SERVICE_KEY, fetch: wire.fetch });

    const events: ModelStreamEvent[] = [];
    for await (const event of provider.stream(request({ tools: [ORDER_TOOL] }))) events.push(event);

    const sent = bodyOf(wire.requests[2]!);
    expect(wire.requests[2]!.url).toBe(COMPLETION_URL);
    expect(wire.requests[2]!.headers.accept).toBe("text/event-stream");
    expect(sent.stream).toBeUndefined();
    expect(sent.config).toMatchObject({
      stream: { enabled: true },
      modules: { prompt_templating: { model: { name: "gpt-5-mini", params: { stream_options: { include_usage: true } } } } }
    });
    expect(events.filter((event) => event.kind === "model.stream.delta").map((event) => event.content)).toEqual(["Checking"]);
    expect(events.filter((event) => event.kind === "model.stream.tool_call").map((event) => event.toolCall)).toEqual([
      { id: "tc-1", name: "orders.status", arguments: { orderId: "A" } }
    ]);
    expect(events.at(-1)!.response).toMatchObject({ content: "Checking", usage: { inputTokens: 50, outputTokens: 12, totalTokens: 62 } });
  });

  it("throws the error a stream event carries", async () => {
    const wire = recordingFetch([
      oauth("t"),
      deployments("d-orch-1"),
      sse([
        { request_id: "r", final_result: { id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: "Hal" } }] } },
        { error: { request_id: "r", code: 500, message: "Upstream model failed.", location: "LLM Module" } }
      ], false)
    ]);
    const provider = new SapAiCoreChatProvider({ model: "m", serviceKey: SERVICE_KEY, fetch: wire.fetch });
    const seen: string[] = [];
    await expect((async () => {
      for await (const event of provider.stream(request())) if (event.kind === "model.stream.delta") seen.push(event.content);
    })()).rejects.toThrow("Model provider sap-ai-core:m failed: SAP AI Core 500 Upstream model failed. (LLM Module)");
    expect(seen).toEqual(["Hal"]);
  });
});

describe("the sap-ai-core: model prefix", () => {
  it("reads AICORE_SERVICE_KEY and AICORE_RESOURCE_GROUP", async () => {
    const wire = recordingFetch([oauth("t"), deployments("d-orch-1"), completion({ content: "ok" })]);
    const provider = createProviderFromModel("sap-ai-core:anthropic--claude-4.5-sonnet", {
      env: { AICORE_SERVICE_KEY: JSON.stringify(SERVICE_KEY), AICORE_RESOURCE_GROUP: "team-b" },
      fetch: wire.fetch,
      retry: false
    });
    expect(provider).toBeInstanceOf(SapAiCoreChatProvider);
    expect(provider.id).toBe("sap-ai-core:anthropic--claude-4.5-sonnet");
    await provider.generate(request());
    expect(wire.requests[1]!.headers["ai-resource-group"]).toBe("team-b");
    expect(bodyOf(wire.requests[2]!)).toMatchObject({ config: { modules: { prompt_templating: { model: { name: "anthropic--claude-4.5-sonnet" } } } } });
  });

  it("takes the service key's JSON as apiKey", async () => {
    const wire = recordingFetch([oauth("t"), deployments("d-orch-1"), completion({ content: "ok" })]);
    await createProviderFromModel("sap-ai-core:gpt-5-mini", { apiKey: JSON.stringify(SERVICE_KEY), env: {}, fetch: wire.fetch }).generate(request());
    expect(new URLSearchParams(wire.requests[0]!.body).get("client_secret")).toBe(SERVICE_KEY.clientsecret);
    expect(wire.requests[1]!.headers["ai-resource-group"]).toBe("default");
  });

  it("refuses to build without a service key, naming the variable", () => {
    expect(() => createProviderFromModel("sap-ai-core:gpt-5-mini", { env: {} })).toThrow(
      "sap-ai-core:gpt-5-mini needs an SAP AI Core service key: set AICORE_SERVICE_KEY to the key's JSON, or build the provider with createSapAiCoreChatProvider."
    );
  });
});
