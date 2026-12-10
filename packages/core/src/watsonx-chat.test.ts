import { describe, expect, it } from "vitest";
import {
  WATSONX_DEFAULT_API_VERSION,
  WATSONX_DEFAULT_BASE_URL,
  WatsonxChatProvider,
  createProviderFromModel,
  createWatsonxChatProvider,
  type ModelRequest,
  type ModelStreamEvent
} from "./index.js";

const AGENT = { id: "tester", name: "tester", instructions: "test", model: "watsonx:ibm/granite-4-h-small" } as unknown as ModelRequest["agent"];
const IAM_URL = "https://iam.cloud.ibm.com/identity/token";

interface Recorded {
  readonly url: string;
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
    requests.push({ url: String(input), headers, body: String(init?.body) });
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

function sse(chunks: readonly Record<string, unknown>[]): () => Response {
  const text = chunks.map((chunk, index) => `id: ${index + 1}\nevent: message\ndata: ${JSON.stringify(chunk)}\n\n`).join("");
  return () => new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function iam(token: string, expiresIn = 3600): () => Response {
  return json({ access_token: token, refresh_token: "not_supported", token_type: "Bearer", expires_in: expiresIn, expiration: 0 });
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

const CHAT_REPLY = {
  id: "chatcmpl-1",
  model_id: "ibm/granite-4-h-small",
  choices: [{ index: 0, message: { role: "assistant", content: "Lisbon." }, finish_reason: "stop" }],
  usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 }
};

const ORDER_TOOL = {
  name: "orders.status",
  description: "Status of one order.",
  inputSchema: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"] }
};

describe("WatsonxChatProvider.generate", () => {
  it("exchanges the API key for an IAM token, then posts to /ml/v1/text/chat with model_id and project_id", async () => {
    const wire = recordingFetch([iam("iam-token-1"), json(CHAT_REPLY)]);
    const provider = createWatsonxChatProvider({ model: "ibm/granite-4-h-small", apiKey: "ibm-key", projectId: "proj-1", fetch: wire.fetch });

    const response = await provider.generate(request({ temperature: 0.3, maxOutputTokens: 200 }));

    expect(provider.id).toBe("watsonx:ibm/granite-4-h-small");
    expect(wire.requests[0]!.url).toBe(IAM_URL);
    expect(wire.requests[0]!.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(wire.requests[0]!.body))).toEqual({
      grant_type: "urn:ibm:params:oauth:grant-type:apikey",
      apikey: "ibm-key"
    });
    expect(wire.requests[1]!.url).toBe(`${WATSONX_DEFAULT_BASE_URL}/ml/v1/text/chat?version=${WATSONX_DEFAULT_API_VERSION}`);
    expect(wire.requests[1]!.headers.authorization).toBe("Bearer iam-token-1");
    expect(bodyOf(wire.requests[1]!)).toEqual({
      model_id: "ibm/granite-4-h-small",
      project_id: "proj-1",
      messages: [
        { role: "system", content: "House rules." },
        { role: "user", content: "What is the capital of Portugal?" }
      ],
      temperature: 0.3,
      max_tokens: 200
    });
    expect(response.content).toBe("Lisbon.");
    expect(response.usage).toEqual({ inputTokens: 20, outputTokens: 3, totalTokens: 23 });
  });

  it("reuses the IAM token until five minutes before it expires", async () => {
    const wire = recordingFetch([iam("long", 3600), json(CHAT_REPLY), json(CHAT_REPLY)]);
    const provider = new WatsonxChatProvider({ model: "m", apiKey: "k", projectId: "p", fetch: wire.fetch });
    await provider.generate(request());
    await provider.generate(request());
    expect(wire.requests.map((recorded) => recorded.url.split("?")[0])).toEqual([IAM_URL, `${WATSONX_DEFAULT_BASE_URL}/ml/v1/text/chat`, `${WATSONX_DEFAULT_BASE_URL}/ml/v1/text/chat`]);

    const short = recordingFetch([iam("short-1", 60), json(CHAT_REPLY), iam("short-2", 60), json(CHAT_REPLY)]);
    const again = new WatsonxChatProvider({ model: "m", apiKey: "k", projectId: "p", fetch: short.fetch });
    await again.generate(request());
    await again.generate(request());
    expect(short.requests[3]!.headers.authorization).toBe("Bearer short-2");
  });

  it("mints a new token and retries once when watsonx answers 401", async () => {
    const wire = recordingFetch([iam("stale"), json({ errors: [{ code: "authentication_token_expired", message: "expired" }] }, 401), iam("fresh"), json(CHAT_REPLY)]);
    const provider = new WatsonxChatProvider({ model: "m", apiKey: "k", projectId: "p", fetch: wire.fetch });
    const response = await provider.generate(request());
    expect(response.content).toBe("Lisbon.");
    expect(wire.requests[1]!.headers.authorization).toBe("Bearer stale");
    expect(wire.requests[3]!.headers.authorization).toBe("Bearer fresh");
  });

  it("sends tools with tool_choice_option, maps a tool call back, and replays the turn", async () => {
    const wire = recordingFetch([
      iam("t"),
      json({
        ...CHAT_REPLY,
        choices: [{
          index: 0,
          message: { role: "assistant", content: "", tool_calls: [{ id: "chatcmpl-tool-1", type: "function", function: { name: "orders_status", arguments: "{\"orderId\":\"A-1001\"}" } }] },
          finish_reason: "tool_calls"
        }]
      }),
      json(CHAT_REPLY)
    ]);
    const provider = new WatsonxChatProvider({ model: "m", apiKey: "k", projectId: "p", fetch: wire.fetch });

    const first = await provider.generate(request({ tools: [ORDER_TOOL], toolChoice: "required" }));
    expect(bodyOf(wire.requests[1]!).tools).toEqual([
      { type: "function", function: { name: "orders_status", description: ORDER_TOOL.description, parameters: ORDER_TOOL.inputSchema } }
    ]);
    expect(bodyOf(wire.requests[1]!).tool_choice_option).toBe("required");
    expect(bodyOf(wire.requests[1]!).tool_choice).toBeUndefined();
    expect(first.toolCalls).toEqual([{ id: "chatcmpl-tool-1", name: "orders.status", arguments: { orderId: "A-1001" } }]);

    await provider.generate(request({
      tools: [ORDER_TOOL],
      messages: [
        { role: "user", content: "Where is A-1001?" },
        { role: "assistant", content: "", toolCalls: first.toolCalls! },
        { role: "tool", toolCallId: "chatcmpl-tool-1", content: "shipped" }
      ]
    }));
    expect(bodyOf(wire.requests[2]!).messages).toEqual([
      { role: "user", content: "Where is A-1001?" },
      { role: "assistant", content: "", tool_calls: [{ id: "chatcmpl-tool-1", type: "function", function: { name: "orders_status", arguments: "{\"orderId\":\"A-1001\"}" } }] },
      { role: "tool", tool_call_id: "chatcmpl-tool-1", content: "shipped" }
    ]);
  });

  it("uses a token function instead of IAM, a space instead of a project, and another region", async () => {
    const wire = recordingFetch([json(CHAT_REPLY)]);
    const provider = new WatsonxChatProvider({
      model: "m",
      token: () => "cp4d-bearer",
      spaceId: "space-9",
      baseUrl: "https://eu-de.ml.cloud.ibm.com/",
      apiVersion: "2025-02-01",
      fetch: wire.fetch
    });
    await provider.generate(request());
    expect(wire.requests).toHaveLength(1);
    expect(wire.requests[0]!.url).toBe("https://eu-de.ml.cloud.ibm.com/ml/v1/text/chat?version=2025-02-01");
    expect(wire.requests[0]!.headers.authorization).toBe("Bearer cp4d-bearer");
    expect(bodyOf(wire.requests[0]!).space_id).toBe("space-9");
    expect(bodyOf(wire.requests[0]!).project_id).toBeUndefined();
  });

  it("names the IAM failure", async () => {
    const wire = recordingFetch([json({ errorCode: "BXNIM0415E", errorMessage: "Provided API key could not be found." }, 400)]);
    const provider = new WatsonxChatProvider({ model: "m", apiKey: "bad", projectId: "p", fetch: wire.fetch });
    await expect(provider.generate(request())).rejects.toThrow(
      "Model provider watsonx:m failed to get an IBM Cloud IAM token: 400 {\"errorCode\":\"BXNIM0415E\",\"errorMessage\":\"Provided API key could not be found.\"}"
    );
  });

  it("gives up on an IAM exchange that never answers, after the provider's timeoutMs", async () => {
    const hanging = (async (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      })) as typeof fetch;
    const provider = new WatsonxChatProvider({ model: "m", apiKey: "k", projectId: "p", timeoutMs: 50, fetch: hanging });
    const started = Date.now();
    await expect(provider.generate(request())).rejects.toThrow(/timed out|aborted/i);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("refuses to build without a credential or without a project or space", () => {
    expect(() => new WatsonxChatProvider({ model: "m", projectId: "p" })).toThrow(
      "watsonx:m needs an IBM Cloud API key (apiKey) or a token function (token)."
    );
    expect(() => new WatsonxChatProvider({ model: "m", apiKey: "k" })).toThrow(
      "watsonx:m needs a project id (projectId) or a deployment space id (spaceId)."
    );
  });
});

describe("WatsonxChatProvider.stream", () => {
  it("posts to /ml/v1/text/chat_stream and reads deltas, a tool call and usage", async () => {
    const wire = recordingFetch([
      iam("t"),
      sse([
        { id: "c", model_id: "m", choices: [{ index: 0, delta: { role: "assistant", content: "" } }] },
        { id: "c", model_id: "m", choices: [{ index: 0, delta: { content: "Checking" } }] },
        {
          id: "c",
          model_id: "m",
          choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "tc-1", type: "function", function: { name: "orders_status", arguments: "" } }] } }]
        },
        { id: "c", model_id: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{\"orderId\":\"A\"}" } }] } }] },
        { id: "c", model_id: "m", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62 } }
      ])
    ]);
    const provider = new WatsonxChatProvider({ model: "m", apiKey: "k", projectId: "p", fetch: wire.fetch });

    const events: ModelStreamEvent[] = [];
    for await (const event of provider.stream(request({ tools: [ORDER_TOOL] }))) events.push(event);

    expect(wire.requests[1]!.url).toBe(`${WATSONX_DEFAULT_BASE_URL}/ml/v1/text/chat_stream?version=${WATSONX_DEFAULT_API_VERSION}`);
    expect(wire.requests[1]!.headers.accept).toBe("text/event-stream");
    const body = bodyOf(wire.requests[1]!);
    expect(body.stream).toBeUndefined();
    expect(body.stream_options).toBeUndefined();
    expect(body.model).toBeUndefined();
    expect(body.model_id).toBe("m");
    expect(events.filter((event) => event.kind === "model.stream.delta").map((event) => event.content)).toEqual(["Checking"]);
    expect(events.filter((event) => event.kind === "model.stream.tool_call").map((event) => event.toolCall)).toEqual([
      { id: "tc-1", name: "orders.status", arguments: { orderId: "A" } }
    ]);
    expect(events.at(-1)!.response).toMatchObject({ content: "Checking", usage: { inputTokens: 50, outputTokens: 12, totalTokens: 62 } });
  });
});

describe("the watsonx: model prefix", () => {
  it("reads WATSONX_AI_APIKEY, WATSONX_AI_PROJECT_ID and WATSONX_AI_URL", async () => {
    const wire = recordingFetch([iam("t"), json(CHAT_REPLY)]);
    const provider = createProviderFromModel("watsonx:ibm/granite-4-h-small", {
      env: { WATSONX_AI_APIKEY: "env-key", WATSONX_AI_PROJECT_ID: "env-proj", WATSONX_AI_URL: "https://jp-tok.ml.cloud.ibm.com" },
      fetch: wire.fetch,
      retry: false
    });
    expect(provider).toBeInstanceOf(WatsonxChatProvider);
    expect(provider.id).toBe("watsonx:ibm/granite-4-h-small");
    await provider.generate(request());
    expect(new URLSearchParams(wire.requests[0]!.body).get("apikey")).toBe("env-key");
    expect(wire.requests[1]!.url).toBe(`https://jp-tok.ml.cloud.ibm.com/ml/v1/text/chat?version=${WATSONX_DEFAULT_API_VERSION}`);
    expect(bodyOf(wire.requests[1]!)).toMatchObject({ model_id: "ibm/granite-4-h-small", project_id: "env-proj" });
  });

  it("takes an explicit apiKey and defaults to us-south", async () => {
    const wire = recordingFetch([iam("t"), json(CHAT_REPLY)]);
    await createProviderFromModel("watsonx:m", { apiKey: "explicit", env: { WATSONX_AI_PROJECT_ID: "p" }, fetch: wire.fetch }).generate(request());
    expect(new URLSearchParams(wire.requests[0]!.body).get("apikey")).toBe("explicit");
    expect(wire.requests[1]!.url.startsWith(`${WATSONX_DEFAULT_BASE_URL}/ml/v1/text/chat`)).toBe(true);
  });

  it("refuses to build without a key or a project, naming the variable", () => {
    expect(() => createProviderFromModel("watsonx:m", { env: { WATSONX_AI_PROJECT_ID: "p" } })).toThrow(
      "watsonx:m needs an IBM Cloud API key: set WATSONX_AI_APIKEY, or build the provider with createWatsonxChatProvider."
    );
    expect(() => createProviderFromModel("watsonx:m", { env: { WATSONX_AI_APIKEY: "k" } })).toThrow(
      "watsonx:m needs a project: set WATSONX_AI_PROJECT_ID, or build the provider with createWatsonxChatProvider."
    );
  });
});

describe("langchain-ibm variable names", () => {
  it("reads WATSONX_APIKEY and WATSONX_URL after Omega's own names", async () => {
    const { createWatsonxProviderFromModelSpec } = await import("./watsonx-chat.js");
    const provider = createWatsonxProviderFromModelSpec("watsonx:m", "m", { WATSONX_APIKEY: "k", WATSONX_AI_PROJECT_ID: "p", WATSONX_URL: "https://eu-de.ml.cloud.ibm.com" }, {});
    expect(provider.id).toBe("watsonx:m");
    expect(() => createWatsonxProviderFromModelSpec("watsonx:m", "m", { WATSONX_AI_PROJECT_ID: "p" }, {})).toThrow("set WATSONX_AI_APIKEY");
  });
});
