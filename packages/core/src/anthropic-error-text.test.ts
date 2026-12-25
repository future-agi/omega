/**
 * What an Anthropic Messages route says when the server's failure quotes the credentials of the request: the text is
 * masked as the Chat Completions route masks it, and what the caller decides by (status, wait, error class) stays.
 */
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { generateViaStream } from "./streaming.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { AnthropicMessagesProvider, ChatCompletionsCompatibleProvider } from "./models.js";
import type { ModelProvider, ModelRequest } from "./types.js";

/** No key shape, so only the mask of the values that were sent can find them. */
const KEY = ["made", "up", "value", "0123456789"].join("");
const MCP_TOKEN = `${KEY}${["and", "more"].join("")}`;
const quoting = (value: string): string => `the value ${value} is not allowed here`;
const BASE = "https://route.example.test";

const REQUEST: ModelRequest = {
  agent: { id: "a", name: "A", instructions: "Answer.", model: "m", tools: [] },
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  modalities: ["text"],
};

const ROUTES: Readonly<Record<string, (fetchImpl: typeof fetch) => ModelProvider>> = {
  "Anthropic, x-api-key": (fetchImpl) =>
    new AnthropicMessagesProvider({
      id: "r",
      model: "m",
      baseUrl: BASE,
      authMode: "apiKey",
      token: () => KEY,
      fetch: fetchImpl,
    }),
  "Anthropic, bearer": (fetchImpl) =>
    new AnthropicMessagesProvider({
      id: "r",
      model: "m",
      baseUrl: BASE,
      authMode: "oauth",
      token: () => KEY,
      fetch: fetchImpl,
    }),
  "Chat Completions": (fetchImpl) =>
    new ChatCompletionsCompatibleProvider({
      id: "r",
      model: "m",
      baseUrl: BASE,
      apiKey: KEY,
      fetch: fetchImpl,
    }),
};

const errorBody = (type: string, message: string): string =>
  JSON.stringify({ type: "error", error: { type, message } });
const sse = (data: string): Response =>
  new Response(`data: ${data}\n\n`, { headers: { "content-type": "text/event-stream" } });

async function failure(provider: ModelProvider, how: "whole" | "streamed"): Promise<Error> {
  try {
    if (how === "whole") await provider.generate(REQUEST);
    else await generateViaStream(provider, REQUEST, { stream: true });
  } catch (error) {
    return error as Error;
  }
  throw new Error("the call did not fail");
}

/** Everything an error holds: its message, stack, cause and hidden fields. */
const all = (value: unknown): string => inspect(value, { depth: null, showHidden: true });

describe.each(Object.entries(ROUTES))("a failure that quotes the key, %s", (_name, route) => {
  it.each([400, 401, 403, 429, 500, 529])("status %i", async (status) => {
    for (const how of ["whole", "streamed"] as const) {
      const error = await failure(
        route(
          async () =>
            new Response(errorBody("some_error", quoting(KEY)), {
              status,
              headers: { "retry-after": "7" },
            }),
        ),
        how,
      );
      expect(all(error)).not.toContain(KEY);
      expect(error).toBeInstanceOf(ModelProviderHttpError);
      expect(error).toMatchObject({ status, retryAfterMs: 7000 });
      expect(error.message).toBe(
        `Model provider r failed: ${status} ${errorBody("some_error", quoting("[redacted]"))}`,
      );
    }
  });

  it("an error inside a stream", async () => {
    const error = await failure(
      route(async () => sse(errorBody("api_error", quoting(KEY)))),
      "streamed",
    );
    expect(all(error)).not.toContain(KEY);
    expect(error).toMatchObject({ status: 500 });
    expect(error.message).toBe(
      `Model provider r failed: 500 ${errorBody("api_error", quoting("[redacted]"))}`,
    );
  });

  it("an answer that is not JSON", async () => {
    for (const how of ["whole", "streamed"] as const) {
      const error = await failure(
        route(async () => (how === "whole" ? new Response(`"${KEY}`) : sse(`"${KEY}`))),
        how,
      );
      expect(error).toBeInstanceOf(SyntaxError);
      expect(all(error)).not.toContain(KEY);
    }
  });
});

describe("an Anthropic Messages route", () => {
  const anthropic = (fetchImpl: typeof fetch, options: object = {}): AnthropicMessagesProvider =>
    new AnthropicMessagesProvider({
      id: "r",
      model: "m",
      baseUrl: BASE,
      authMode: "apiKey",
      token: () => KEY,
      fetch: fetchImpl,
      ...options,
    });

  it("masks an error body that came with status 200", async () => {
    const response = await anthropic(
      async () => new Response(errorBody("api_error", quoting(KEY))),
    ).generate(REQUEST);
    expect(all(response)).not.toContain(KEY);
    expect(all(response)).toContain(quoting("[redacted]"));
  });

  it("keeps the wait of an overloaded stream, and the version and beta names of a refusal", async () => {
    const overloaded = await failure(
      anthropic(async () => sse(errorBody("overloaded_error", "Overloaded"))),
      "streamed",
    );
    expect(overloaded.message).toBe(
      `Model provider r failed: 529 ${errorBody("overloaded_error", "Overloaded")}`,
    );
    let sent = new Headers();
    const refused = await failure(
      anthropic(
        async (_url, init) => {
          sent = new Headers(init?.headers);
          return new Response(
            errorBody(
              "invalid_request_error",
              `no ${sent.get("anthropic-beta")} in ${sent.get("anthropic-version")}`,
            ),
            { status: 400 },
          );
        },
        { betas: ["made-up-beta-2025-01-01"] },
      ),
      "whole",
    );
    expect(sent.get("anthropic-beta")).toContain("made-up-beta-2025-01-01");
    expect(refused.message).toContain(
      `no ${sent.get("anthropic-beta")} in ${sent.get("anthropic-version")}`,
    );
  });

  it("masks the second refusal, after a default was dropped", async () => {
    let sends = 0;
    const error = await failure(
      anthropic(
        async () => {
          sends += 1;
          return new Response(
            errorBody(
              "invalid_request_error",
              `context_management: Extra inputs are not permitted. ${quoting(KEY)}`,
            ),
            { status: 400 },
          );
        },
        { baseUrl: "https://api.anthropic.com", model: "claude-sonnet-4-5" },
      ),
      "whole",
    );
    expect(sends).toBe(2);
    expect(all(error)).not.toContain(KEY);
    expect(error.message).toContain(quoting("[redacted]"));
  });

  it("masks a remote MCP server's token whole, also inside a stream", async () => {
    const mcp = {
      mcpServers: [
        { name: "docs", url: "https://mcp.example.test/sse", authorizationToken: MCP_TOKEN },
      ],
    };
    for (const answer of [
      () => new Response(errorBody("invalid_request_error", quoting(MCP_TOKEN)), { status: 400 }),
      () => sse(errorBody("api_error", quoting(MCP_TOKEN))),
    ]) {
      const error = await failure(
        anthropic(async () => answer(), mcp),
        "streamed",
      );
      expect(all(error)).not.toContain(KEY);
      expect(error.message).toContain(quoting("[redacted]"));
    }
  });
});

describe("what an error keeps beside its text", () => {
  it.each(Object.entries(ROUTES))(
    "a spending refusal keeps its class, without the key, %s",
    async (_name, route) => {
      const body = JSON.stringify({
        error: {
          type: "payment_required",
          code: "agent_budget_exhausted",
          message: "stopped",
          metadata: { cap_scope: "key", cap_ref: KEY, cap_kind: "daily", policy_revision: 1 },
        },
      });
      const error = await failure(
        route(async () => new Response(body, { status: 402 })),
        "whole",
      );
      expect(all(error)).not.toContain(KEY);
      expect(error).toMatchObject({
        status: 402,
        admissionRefusal: { code: "agent_budget_exhausted", capRef: "[redacted]" },
      });
    },
  );

  it("keeps status and wait when the text cannot be masked", async () => {
    // The marker itself holds this value, so the mask refuses.
    const provider = new AnthropicMessagesProvider({
      id: "r",
      model: "m",
      baseUrl: BASE,
      authMode: "apiKey",
      token: () => "redacted",
      fetch: async () =>
        new Response(errorBody("overloaded_error", quoting("redacted")), {
          status: 529,
          headers: { "retry-after": "7" },
        }),
    });
    const error = await failure(provider, "whole");
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    expect(error).toMatchObject({ status: 529, retryAfterMs: 7000, refused: true });
    expect(error.message).toBe("Model provider failed: 529 [diagnostic withheld].");
  });

  it("masks the key whole when an MCP token is a part of it", async () => {
    for (const how of ["whole", "streamed"] as const) {
      const answer = errorBody("overloaded_error", quoting(KEY));
      const provider = new AnthropicMessagesProvider({
        id: "r",
        model: "m",
        baseUrl: BASE,
        authMode: "apiKey",
        token: () => KEY,
        mcpServers: [
          { name: "one", url: "https://one.example.test/mcp", authorizationToken: KEY.slice(0, 9) },
        ],
        fetch: async () => (how === "whole" ? new Response(answer, { status: 529 }) : sse(answer)),
      });
      const error = await failure(provider, how);
      expect(all(error)).not.toContain(KEY.slice(9));
      expect(error.message).toContain(quoting("[redacted]"));
    }
  });
});
