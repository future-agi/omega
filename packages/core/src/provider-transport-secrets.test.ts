import { describe, it, expect } from "vitest";
import { inspect } from "node:util";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider,
  type ModelProvider
} from "./models.js";
import { CohereChatProvider } from "./cohere-chat.js";
import { OllamaChatProvider } from "./ollama-chat.js";
import { SapAiCoreChatProvider } from "./sap-ai-core-chat.js";
import { WatsonxChatProvider } from "./watsonx-chat.js";
import { createAzureOpenAIProvider } from "./azure-openai.js";
import { BedrockConverseProvider } from "./bedrock-provider.js";

/**
 * I4 — no transport may hold a secret in an enumerable own property.
 *
 * TypeScript's `private` is compile-time only: a `constructor(private readonly options)` parameter
 * property is a perfectly ordinary enumerable own property at runtime, so `JSON.stringify(provider)`
 * used to emit the raw API key. Anything that serializes a provider — a diagnostic dump, a daemon
 * option snapshot, an error report — leaked it.
 *
 * This test is the enforcement mechanism for that. Do not weaken it.
 */
const SENTINEL = "sk-SENTINEL-DO-NOT-LEAK-9f2c1a4b7e";
const BEARER_SENTINEL = "sk-ant-oat01-SENTINEL-BEARER-3d81f0";

function sapServiceKey(secret: string) {
  return { clientid: "sb-probe", clientsecret: secret, url: "https://auth.example.invalid", serviceurls: { AI_API_URL: "https://api.example.invalid" } };
}

function transports(): readonly { readonly name: string; readonly provider: ModelProvider }[] {
  return [
    {
      name: "ChatCompletionsCompatibleProvider (apiKey)",
      provider: new ChatCompletionsCompatibleProvider({
        id: "probe",
        model: "m",
        baseUrl: "https://example.invalid/v1",
        apiKey: SENTINEL
      })
    },
    {
      name: "ChatCompletionsCompatibleProvider (token closure)",
      provider: new ChatCompletionsCompatibleProvider({
        id: "probe",
        model: "m",
        baseUrl: "https://example.invalid/v1",
        token: () => SENTINEL
      })
    },
    {
      name: "StructuredResponsesProvider (apiKey)",
      provider: new StructuredResponsesProvider({
        id: "probe",
        model: "m",
        baseUrl: "https://example.invalid/v1",
        apiKey: SENTINEL
      })
    },
    {
      name: "StructuredResponsesProvider (token closure)",
      provider: new StructuredResponsesProvider({
        id: "probe",
        model: "m",
        baseUrl: "https://example.invalid/v1",
        token: () => SENTINEL
      })
    },
    {
      name: "AnthropicMessagesProvider (apiKey)",
      provider: new AnthropicMessagesProvider({
        id: "probe",
        model: "m",
        authMode: "apiKey",
        token: () => SENTINEL
      })
    },
    {
      name: "AnthropicMessagesProvider (oauth)",
      provider: new AnthropicMessagesProvider({
        id: "probe",
        model: "m",
        authMode: "oauth",
        token: () => BEARER_SENTINEL
      })
    },
    {
      name: "CohereChatProvider (apiKey)",
      provider: new CohereChatProvider({ model: "m", apiKey: SENTINEL })
    },
    {
      name: "CohereChatProvider (token closure)",
      provider: new CohereChatProvider({ model: "m", token: () => BEARER_SENTINEL })
    },
    {
      name: "OllamaChatProvider (apiKey)",
      provider: new OllamaChatProvider({ model: "m", apiKey: SENTINEL })
    },
    {
      name: "OllamaChatProvider (token closure)",
      provider: new OllamaChatProvider({ model: "m", token: () => BEARER_SENTINEL })
    },
    {
      name: "WatsonxChatProvider (apiKey)",
      provider: new WatsonxChatProvider({ model: "m", projectId: "p", apiKey: SENTINEL })
    },
    {
      name: "WatsonxChatProvider (token closure)",
      provider: new WatsonxChatProvider({ model: "m", projectId: "p", token: () => BEARER_SENTINEL })
    },
    {
      name: "SapAiCoreChatProvider (service key JSON)",
      provider: new SapAiCoreChatProvider({ model: "m", serviceKey: JSON.stringify(sapServiceKey(SENTINEL)) })
    },
    {
      name: "SapAiCoreChatProvider (service key object)",
      provider: new SapAiCoreChatProvider({ model: "m", serviceKey: sapServiceKey(SENTINEL) })
    },
    {
      name: "SapAiCoreChatProvider (token closure)",
      provider: new SapAiCoreChatProvider({ model: "m", apiUrl: "https://api.example.invalid", token: () => BEARER_SENTINEL })
    },
    {
      name: "AzureOpenAIProvider (apiKey)",
      provider: createAzureOpenAIProvider({
        endpoint: "https://example.invalid",
        deployment: "d",
        apiKey: SENTINEL
      })
    },
    {
      name: "AzureOpenAIProvider (Entra token closure)",
      provider: createAzureOpenAIProvider({
        endpoint: "https://example.invalid",
        deployment: "d",
        token: () => BEARER_SENTINEL
      })
    },
    {
      name: "BedrockConverseProvider (apiKey)",
      provider: new BedrockConverseProvider({ model: "anthropic.claude-sonnet-4-5-20250929-v1:0", apiKey: BEARER_SENTINEL })
    },
    {
      name: "BedrockConverseProvider (static credentials)",
      provider: new BedrockConverseProvider({
        model: "amazon.nova-pro-v1:0",
        credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: SENTINEL, sessionToken: BEARER_SENTINEL }
      })
    },
    {
      name: "BedrockConverseProvider (env, as createProviderFromModel passes process.env)",
      provider: new BedrockConverseProvider({
        model: "meta.llama3-3-70b-instruct-v1:0",
        env: { AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: SENTINEL, AWS_BEARER_TOKEN_BEDROCK: BEARER_SENTINEL }
      })
    }
  ];
}

describe("I4 — no transport holds a secret in an enumerable own property", () => {
  for (const { name, provider } of transports()) {
    it(`${name}: JSON.stringify is clean`, () => {
      expect(JSON.stringify(provider) ?? "").not.toContain(SENTINEL);
      expect(JSON.stringify(provider) ?? "").not.toContain(BEARER_SENTINEL);
    });

    it(`${name}: util.inspect at full depth is clean`, () => {
      const dumped = inspect(provider, { depth: null });
      expect(dumped).not.toContain(SENTINEL);
      expect(dumped).not.toContain(BEARER_SENTINEL);
    });

    it(`${name}: a deep walk of enumerable own properties finds no secret`, () => {
      expect(findSecret(provider, new Set())).toBeUndefined();
    });
  }
});

describe("hiding the key does not break the request path", () => {
  it("still sends the Authorization header built from the hidden apiKey", async () => {
    let seen: string | undefined;
    const provider = new ChatCompletionsCompatibleProvider({
      id: "probe",
      model: "m",
      baseUrl: "https://example.invalid/v1",
      apiKey: SENTINEL,
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen = new Headers(init?.headers).get("authorization") ?? undefined;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }) as typeof fetch
    });
    await provider.generate({
      agent: { id: "a", name: "a", instructions: "", model: "m" },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"]
    });
    expect(seen).toBe(`Bearer ${SENTINEL}`);
  });

  it("still sends the Authorization header on the Responses transport", async () => {
    let seen: string | undefined;
    const provider = new StructuredResponsesProvider({
      id: "probe",
      model: "m",
      baseUrl: "https://example.invalid/v1",
      apiKey: SENTINEL,
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen = new Headers(init?.headers).get("authorization") ?? undefined;
        return new Response(JSON.stringify({ output: [], status: "completed" }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }) as typeof fetch
    });
    await provider.generate({
      agent: { id: "a", name: "a", instructions: "", model: "m" },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"]
    });
    expect(seen).toBe(`Bearer ${SENTINEL}`);
  });

  it("still sends the api-key header on the Azure OpenAI transport", async () => {
    let seen: string | undefined;
    const provider = createAzureOpenAIProvider({
      endpoint: "https://example.invalid",
      deployment: "d",
      apiKey: SENTINEL,
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen = new Headers(init?.headers).get("api-key") ?? undefined;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }) as typeof fetch
    });
    await provider.generate({
      agent: { id: "a", name: "a", instructions: "", model: "m" },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"]
    });
    expect(seen).toBe(SENTINEL);
  });
});

describe("hiding the key does not break the native-protocol request paths", () => {
  it("still sends the Authorization header on the Cohere transport", async () => {
    let seen: string | undefined;
    const provider = new CohereChatProvider({
      model: "m",
      apiKey: SENTINEL,
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen = new Headers(init?.headers).get("authorization") ?? undefined;
        return new Response(JSON.stringify({ message: { content: [{ type: "text", text: "ok" }] } }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }) as typeof fetch
    });
    await provider.generate({
      agent: { id: "a", name: "a", instructions: "", model: "m" },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"]
    });
    expect(seen).toBe(`Bearer ${SENTINEL}`);
  });

  it("still exchanges the hidden key for an IAM token on the watsonx transport", async () => {
    let exchanged: string | null = null;
    let seen: string | undefined;
    const provider = new WatsonxChatProvider({
      model: "m",
      projectId: "p",
      apiKey: SENTINEL,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("iam.cloud.ibm.com")) {
          exchanged = new URLSearchParams(String(init?.body)).get("apikey");
          return new Response(JSON.stringify({ access_token: "iam-access", expires_in: 3600 }), { status: 200 });
        }
        seen = new Headers(init?.headers).get("authorization") ?? undefined;
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }) as typeof fetch
    });
    await provider.generate({
      agent: { id: "a", name: "a", instructions: "", model: "m" },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"]
    });
    expect(exchanged).toBe(SENTINEL);
    expect(seen).toBe("Bearer iam-access");
  });

  it("still exchanges the hidden service key for an OAuth token on the SAP AI Core transport", async () => {
    let exchanged: string | null = null;
    let seen: string | undefined;
    const provider = new SapAiCoreChatProvider({
      model: "m",
      serviceKey: JSON.stringify(sapServiceKey(SENTINEL)),
      deploymentId: "d",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith("/oauth/token")) {
          exchanged = new URLSearchParams(String(init?.body)).get("client_secret");
          return new Response(JSON.stringify({ access_token: "sap-access", expires_in: 3600 }), { status: 200 });
        }
        seen = new Headers(init?.headers).get("authorization") ?? undefined;
        return new Response(JSON.stringify({ request_id: "r", final_result: { choices: [{ message: { content: "ok" } }] } }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }) as typeof fetch
    });
    await provider.generate({
      agent: { id: "a", name: "a", instructions: "", model: "m" },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"]
    });
    expect(exchanged).toBe(SENTINEL);
    expect(seen).toBe("Bearer sap-access");
  });

  it("still sends the Authorization header on the Ollama transport", async () => {
    let seen: string | undefined;
    const provider = new OllamaChatProvider({
      model: "m",
      apiKey: SENTINEL,
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen = new Headers(init?.headers).get("authorization") ?? undefined;
        return new Response(JSON.stringify({ message: { content: "ok" }, done: true }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }) as typeof fetch
    });
    await provider.generate({
      agent: { id: "a", name: "a", instructions: "", model: "m" },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"]
    });
    expect(seen).toBe(`Bearer ${SENTINEL}`);
  });
});

describe("a Bedrock provider that has made a call", () => {
  it("still keeps the resolved key and credentials out of serialized output", async () => {
    const provider = new BedrockConverseProvider({
      model: "anthropic.claude-sonnet-4-5-20250929-v1:0",
      env: { AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: SENTINEL, AWS_SESSION_TOKEN: BEARER_SENTINEL },
      readFile: async () => undefined,
      fetch: (async () => Response.json({ output: { message: { role: "assistant", content: [{ text: "ok" }] } } })) as unknown as typeof fetch
    });
    await provider.generate({
      agent: { id: "a", name: "a", instructions: "", model: "m" },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"]
    });
    expect(JSON.stringify(provider)).not.toContain(SENTINEL);
    const dumped = inspect(provider, { depth: null, showHidden: false });
    expect(dumped).not.toContain(SENTINEL);
    expect(dumped).not.toContain(BEARER_SENTINEL);
    expect(findSecret(provider, new Set())).toBeUndefined();
  });
});

/** Walk every enumerable own property, at any depth, looking for the sentinel. */
function findSecret(value: unknown, seen: Set<object>): string | undefined {
  if (typeof value === "string") {
    return value.includes(SENTINEL) || value.includes(BEARER_SENTINEL) ? value : undefined;
  }
  if (value === null || typeof value !== "object") return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);
  for (const entry of Object.values(value as Record<string, unknown>)) {
    const found = findSecret(entry, seen);
    if (found !== undefined) return found;
  }
  return undefined;
}
