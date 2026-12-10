import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import { registerKeyHint } from "./model-key-hint.js";
import { ModelProviderHttpError, modelProviderHttpError } from "./model-provider-http-error.js";
import { captureOneKeyGatewayEvidence, isOneKeyResendForbidden, oneKeyGatewayEvidenceOf } from "./one-key-gateway-evidence.js";
import type { ModelRequest } from "./types.js";

// The plain key sentence is set where each provider builds its error from the vendor's Response, so the
// provider's own one-key checks, its Anthropic 401 branch and every field it sets see that Response as they
// did before the sentence existed. The vendor's own words stay on `cause`, masked and capped.
// Deterministic fixtures: injected fetch, fake keys, no network.

const DOCS = "https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys";

/** The refused-key sentence for `status`: the vendor's name, an optional reason, the variable and the page's refused-key section. */
const refusedPattern = (status: number | string, envVar: string): RegExp =>
  new RegExp(`^[A-Za-z]+ refused the key \\(${status}(: [^)]*)?\\)\\. Set ${envVar} to a valid key and run again\\. See ${DOCS.replace(/[.]/g, "\\.")}#the-model-provider-refused-the-key-401-or-403\\.$`);
const PLANTED = "sk-ant-PLANTED-7f3a9c1e5b2d4f60";

const request = (model: string): ModelRequest =>
  ({ agent: { name: "a", instructions: "", model }, messages: [{ role: "user", content: "hi" }], tools: [] }) as unknown as ModelRequest;

type Kind = "dispatched" | "final" | "pre-dispatch";

/** A refused response carrying the evidence the one-key transport would capture, built as that transport builds it. */
function refused(kind: Kind, status: number): Response {
  const response = new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "bad key" } }), {
    status,
    headers: { "content-type": "application/json", "retry-after": "3", "x-agentcc-dispatched": kind === "dispatched" ? "true" : "false" }
  });
  captureOneKeyGatewayEvidence(response, kind === "final");
  return response;
}

async function rejection(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  throw new Error("the call did not fail");
}

const ROUTES = [
  ["anthropic:claude-sonnet-4-6", { ANTHROPIC_API_KEY: "sk-ant-fake-route" }, "ANTHROPIC_API_KEY"],
  ["openai:gpt-4o-mini", { OPENAI_API_KEY: "sk-fake-route" }, "OPENAI_API_KEY"],
  ["groq:llama-3.3-70b", { GROQ_API_KEY: "gsk-fake-route" }, "GROQ_API_KEY"]
] as const;

describe("one-key gateway evidence on a 401 or 403: the provider's own error, as before the plain sentence", () => {
  for (const [spec, env, envVar] of ROUTES) {
    for (const status of [401, 403]) {
      for (const kind of ["dispatched", "final", "pre-dispatch"] as const) {
        it(`${spec} ${status} ${kind}`, async () => {
          let sent = 0;
          let answered: Response | undefined;
          const fetchImpl = (async () => {
            sent += 1;
            answered = refused(kind, status);
            return answered;
          }) as typeof fetch;
          const provider = core.createProviderFromModel(spec, { env, fetch: fetchImpl, retry: false });
          const error = await rejection(() => provider.generate(request(spec)));
          // What the provider's own construction gives for the same Response (the behaviour before the sentence).
          const expected = await modelProviderHttpError(spec, refused(kind, status));
          expect(sent, "sent once, no resend").toBe(1);
          expect(error).toBeInstanceOf(ModelProviderHttpError);
          const actual = error as ModelProviderHttpError;
          expect(oneKeyGatewayEvidenceOf(actual)).toEqual(oneKeyGatewayEvidenceOf(answered));
          expect(oneKeyGatewayEvidenceOf(actual)).toEqual(oneKeyGatewayEvidenceOf(expected));
          expect(isOneKeyResendForbidden(actual)).toBe(isOneKeyResendForbidden(expected));
          expect(isOneKeyResendForbidden(actual)).toBe(kind !== "pre-dispatch");
          expect(actual.status).toBe(expected.status);
          expect(actual.retryAfterMs).toBe(expected.retryAfterMs);
          expect(actual.refused).toBe(expected.refused);
          expect(actual.metadata).toEqual(expected.metadata);
          expect(actual.message).toMatch(refusedPattern(status, envVar));
        });
      }
    }
  }
});

describe("Anthropic send(): the 401 branch still runs on a provider that maps the key sentence", () => {
  const message = { id: "msg_1", model: "m", role: "assistant", content: [{ type: "text", text: "done" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } };
  function build(kind: Kind, refuseAfterRotation: boolean) {
    let token = "sk-ant-fake-stale";
    const onUnauthorized = vi.fn(() => {
      token = "sk-ant-fake-fresh";
    });
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) =>
      refuseAfterRotation || (init?.headers as Record<string, string>)["x-api-key"] === "sk-ant-fake-stale" ? refused(kind, 401) : Response.json(message)
    );
    const provider = registerKeyHint(
      new core.AnthropicMessagesProvider({ id: "anthropic:claude-test", model: "claude-test", authMode: "apiKey", token: () => token, onUnauthorized, fetch: fetchImpl } as never),
      "anthropic:claude-test",
      ["ANTHROPIC_API_KEY"],
      true
    );
    return { provider, fetchImpl, onUnauthorized };
  }

  it("pre-dispatch: the token is rotated and the request sent once more, which succeeds", async () => {
    const { provider, fetchImpl, onUnauthorized } = build("pre-dispatch", false);
    await provider.generate(request("anthropic:claude-test"));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("pre-dispatch, refused again after rotation: two sends, then the plain sentence", async () => {
    const { provider, fetchImpl, onUnauthorized } = build("pre-dispatch", true);
    const error = await rejection(() => provider.generate(request("anthropic:claude-test")));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect((error as ModelProviderHttpError).message).toMatch(refusedPattern(401, "ANTHROPIC_API_KEY"));
    expect((error as ModelProviderHttpError).status).toBe(401);
  });

  it.each(["dispatched", "final"] as const)("%s: sent once, no rotation, the evidence stays on the error", async (kind) => {
    const { provider, fetchImpl, onUnauthorized } = build(kind, false);
    const error = await rejection(() => provider.generate(request("anthropic:claude-test")));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(oneKeyGatewayEvidenceOf(error)).toBeDefined();
    expect((error as ModelProviderHttpError).message).toMatch(/^[A-Za-z]+ refused the key \(401\b/);
  });
});

/** A vendor that echoes the key it was sent inside its 401 body, as some vendors echo key fragments. */
function echoingVendor(): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const sent = headers.get("x-api-key") ?? headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    return new Response(JSON.stringify({ error: { type: "authentication_error", message: `invalid x-api-key: ${sent}` } }), {
      status: 401,
      headers: { "content-type": "application/json" }
    });
  }) as typeof fetch;
}

const causeOf = (error: unknown): Error => {
  const cause = Object.getOwnPropertyDescriptor(error, "cause")?.value as unknown;
  expect(cause).toBeInstanceOf(Error);
  return cause as Error;
};

describe("the vendor's reply on cause is masked before it is stored", () => {
  it.each([
    ["anthropic:claude-sonnet-4-6", "ANTHROPIC_API_KEY"],
    ["openai:gpt-4o-mini", "OPENAI_API_KEY"],
    ["groq:llama-3.3-70b", "GROQ_API_KEY"]
  ])("%s: a planted key in the 401 body is not in the message, the cause or the inspected error", async (spec, envVar) => {
    const provider = core.createProviderFromModel(spec, { env: { [envVar]: PLANTED }, fetch: echoingVendor(), retry: false });
    const error = await rejection(() => provider.generate(request(spec)));
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    expect((error as Error).message).not.toContain(PLANTED);
    const cause = causeOf(error);
    expect(cause.message).toContain(`Model provider ${spec} failed: 401`);
    expect(cause.message).toContain("invalid x-api-key");
    expect(cause.message).not.toContain(PLANTED);
    expect(String(cause.stack)).not.toContain(PLANTED);
    expect(String((error as Error).stack)).not.toContain(PLANTED);
    expect(inspect(error, { depth: 5 })).not.toContain(PLANTED);
  });
});

describe("the vendor's reply on cause is capped at 2 KiB", () => {
  it.each(["anthropic:claude-sonnet-4-6", "openai:gpt-4o-mini", "groq:llama-3.3-70b"])("%s: a 3 KiB body", async (spec) => {
    const body = JSON.stringify({ error: { message: "x".repeat(3 * 1024) } });
    const env = { ANTHROPIC_API_KEY: "sk-ant-fake-route", OPENAI_API_KEY: "sk-fake-route", GROQ_API_KEY: "gsk-fake-route" };
    const provider = core.createProviderFromModel(spec, { env, fetch: (async () => new Response(body, { status: 401 })) as typeof fetch, retry: false });
    const error = await rejection(() => provider.generate(request(spec)));
    expect((error as Error).message).toMatch(/^[A-Za-z]+ refused the key \(401/);
    const cause = causeOf(error);
    expect(cause.message.startsWith(`Model provider ${spec} failed: 401 {"error"`)).toBe(true);
    expect(new TextEncoder().encode(cause.message).byteLength).toBeLessThanOrEqual(2048);
    expect((error as Error).stack?.split("\n")[0]).toBe(`Error: ${(error as Error).message}`);
  });
});

describe("the cause after review: request-only secrets, multibyte text and every send path", () => {
  it("openai with an MCP server: a token the vendor echoes from the request body is not on the cause", async () => {
    const TOKEN = "mcp-token-PLANTED-not-real";
    const echoBody = (async (_url: unknown, init?: RequestInit) =>
      new Response(JSON.stringify({ error: { message: `bad request body ${String(init?.body)}` } }), { status: 401 })) as typeof fetch;
    const provider = core.createProviderFromModel("openai:gpt-4o-mini", {
      env: { OPENAI_API_KEY: "sk-fake-route" },
      fetch: echoBody,
      retry: false,
      mcpServers: [{ label: "dice", url: "https://mcp.example.test/sse", authorization: TOKEN, allowedTools: ["roll"], requireApproval: "never" }]
    } as never);
    const error = await rejection(() => provider.generate(request("openai:gpt-4o-mini")));
    expect((error as Error).message).toMatch(/^[A-Za-z]+ refused the key \(401\b/);
    const cause = causeOf(error);
    expect(cause.message).toContain("bad request body");
    expect(cause.message).toContain("[redacted]");
    expect(inspect(error, { depth: 5 })).not.toContain(TOKEN);
  });

  it.each(["anthropic:claude-sonnet-4-6", "openai:gpt-4o-mini", "groq:llama-3.3-70b"])("%s: a multibyte 3 KiB body with a key sent is cut to 2 KiB on a character boundary", async (spec) => {
    const body = JSON.stringify({ error: { message: "é😀".repeat(600) } });
    const env = { ANTHROPIC_API_KEY: "sk-ant-fake-route", OPENAI_API_KEY: "sk-fake-route", GROQ_API_KEY: "gsk-fake-route" };
    const provider = core.createProviderFromModel(spec, { env, fetch: (async () => new Response(body, { status: 403 })) as typeof fetch, retry: false });
    const error = await rejection(() => provider.generate(request(spec)));
    expect((error as Error).message).toMatch(/^[A-Za-z]+ refused the key \(403\b/);
    const text = causeOf(error).message;
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(2048);
    expect(new TextEncoder().encode(text).byteLength).toBeGreaterThan(2040);
    expect(text).not.toMatch(/[\uD800-\uDBFF]$/);
    expect(text).not.toContain("�");
  });

  it.each([
    ["anthropic:claude-sonnet-4-6", "ANTHROPIC_API_KEY"],
    ["openai:gpt-4o-mini", "OPENAI_API_KEY"],
    ["groq:llama-3.3-70b", "GROQ_API_KEY"]
  ])("%s: stream() gives the same plain sentence, masked cause and evidence as generate()", async (spec, envVar) => {
    let answered: Response | undefined;
    const vendor = echoingVendor();
    const fetchImpl = (async (url: unknown, init?: RequestInit) => {
      const reply = await vendor(url as string, init);
      answered = new Response(await reply.text(), { status: 401, headers: { "content-type": "application/json", "x-agentcc-dispatched": "true" } });
      captureOneKeyGatewayEvidence(answered);
      return answered;
    }) as typeof fetch;
    const provider = core.createProviderFromModel(spec, { env: { [envVar]: PLANTED }, fetch: fetchImpl, retry: false });
    const error = await rejection(async () => {
      for await (const _event of provider.stream!(request(spec))) {
        /* drain */
      }
    });
    expect((error as Error).message).toMatch(refusedPattern(401, envVar));
    expect(oneKeyGatewayEvidenceOf(error)).toEqual(oneKeyGatewayEvidenceOf(answered));
    expect(causeOf(error).message).toContain("invalid x-api-key");
    expect(inspect(error, { depth: 5 })).not.toContain(PLANTED);
  });
});
