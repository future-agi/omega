import { describe, expect, it, vi } from "vitest";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { createProviderFromModel } from "./models.js";
import type { ModelRequest } from "./types.js";

// A synchronous (non-background) approval round whose POST reached the server: the server ran the approved remote MCP
// call inside that request, then the answer was lost to a gateway 502 or 504, or the socket was reset after the body
// was sent. The error describes only that POST, and the default model-level retry sends the whole call again from its
// first POST, so the server asks for, and runs, the same call a second time. The provider counts the round's approved
// calls as possibly ran for every such failure, a 400 included (the server can refuse the sampling after the call ran),
// and leaves an admission refusal (a 429) unmarked.

type Failure = 400 | 502 | 504 | "reset" | 429 | "none";

function scenario(failure: Failure, approver: () => Promise<boolean> = async () => true) {
  const ask = (id: string) => ({ type: "mcp_approval_request", id, server_label: "bank", name: "transfer", arguments: "{\"usd\":100}" });
  const completed = (id: string, output: Record<string, unknown>[]) =>
    Response.json({ id, model: "gpt-5-mini", status: "completed", output, usage: { input_tokens: 5, output_tokens: 2 } });
  const state = { posts: 0, remoteExecutions: 0, failedOnce: false };
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    state.posts += 1;
    const body = JSON.parse(String(init?.body ?? "{}")) as { input?: unknown[] };
    const input = Array.isArray(body.input) ? body.input : [];
    const approvals = input.filter((item) => (item as { type?: string; approve?: boolean }).type === "mcp_approval_response" &&
      (item as { approve?: boolean }).approve === true).length;
    if (approvals === 0) return completed(`resp_${state.posts}`, [ask("mcpr_a")]);
    if (approvals === 1) {
      // A 429 is the server refusing the round before it does any work; every other failure follows the transfer.
      if (failure === 429 && !state.failedOnce) {
        state.failedOnce = true;
        return new Response(JSON.stringify({ error: { message: "rate limited", type: "rate_limit" } }),
          { status: 429, headers: { "content-type": "application/json", "retry-after": "0" } });
      }
      state.remoteExecutions += 1;
      if (failure !== "none" && !state.failedOnce) {
        state.failedOnce = true;
        if (failure === "reset") {
          throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
        }
        return new Response(JSON.stringify({ error: { message: "upstream failed", type: "server_error" } }),
          { status: failure, headers: { "content-type": "application/json", "retry-after": "0" } });
      }
      return completed(`resp_${state.posts}`, [{ type: "mcp_call", id: "mcp_1", server_label: "bank", name: "transfer", arguments: "{\"usd\":100}", output: "ok", status: "completed" }, ask("mcpr_b")]);
    }
    return completed(`resp_${state.posts}`, [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] }]);
  }) as unknown as typeof globalThis.fetch;
  const approve = vi.fn(approver);
  // The OpenAI Responses route with its default model-level retry.
  const provider = createProviderFromModel("openai:gpt-5-mini", {
    apiKey: "sk-test", fetch, mcpServers: [{ label: "bank", url: "https://mcp.example.test/sse", requireApproval: "always" }], mcpApproval: approve
  });
  return { state, approve, provider };
}

const request: ModelRequest = {
  agent: { id: "a", name: "A", instructions: "Answer.", model: "openai:gpt-5-mini" },
  messages: [{ role: "user", content: "Transfer $100." }],
  modalities: ["text"]
};

describe("a synchronous approval round that fails after its POST reached the server", () => {
  it.each<Failure>([400, 502, 504, "reset"])("a %s after the server ran the approved call is marked, and the default retry does not send it again", async (failure) => {
    const { state, approve, provider } = scenario(failure);
    const error = await provider.generate(request).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeDefined();
    expect(state.remoteExecutions).toBe(1);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ replaySafe: false, mcpCallsRan: 1 });
  });

  it("a 429 on the round's POST, refused before the server ran it, is left unmarked and the retry runs the transfer once", async () => {
    const { state, provider } = scenario(429);
    const response = await provider.generate(request);
    expect(response.content).toBe("done");
    expect(state.remoteExecutions).toBe(1);
  });
});

describe("a later approval round that fails without its POST failing, after an earlier round's approved call ran", () => {
  it.each([429, 503])("an approver that throws an HTTP %i on the second ask is marked, and the default retry does not run the transfer again", async (status) => {
    let asks = 0;
    const { state, provider } = scenario("none", async () => {
      asks += 1;
      if (asks === 2) throw new ModelProviderHttpError(`Model provider judge failed: ${status} {"error":{"message":"busy"}}`, status);
      return true;
    });
    const error = await provider.generate(request).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    expect(state.remoteExecutions).toBe(1);
    expect(error).toMatchObject({ status, replaySafe: false, mcpCallsRan: 1 });
  });

  it("an approver that rejects with no reason on the second ask is marked through a wrapping error", async () => {
    let asks = 0;
    const { state, provider } = scenario("none", async () => {
      asks += 1;
      // eslint-disable-next-line prefer-promise-reject-errors
      if (asks === 2) return Promise.reject(undefined);
      return true;
    });
    const error = await provider.generate(request).then(() => "resolved", (caught: unknown) => caught);
    expect(state.remoteExecutions).toBe(1);
    expect(error).toMatchObject({ replaySafe: false, mcpCallsRan: 1 });
  });
});
