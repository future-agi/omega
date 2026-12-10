import { describe, expect, it } from "vitest";
import {
  AnthropicMessageBatchError,
  AnthropicMessageBatches,
  AnthropicMessagesProvider,
  ModelProviderHttpError,
  createAnthropicMessageBatches,
  createVertexAnthropicProvider,
  priceAnthropicBatchUsageUsd,
  type AnthropicMessagesOptions,
  type ModelRequest
} from "./index.js";

// Message Batches (https://platform.claude.com/docs/en/api/creating-message-batches): `POST /v1/messages/batches` takes
// `{ requests: [{ custom_id, params }] }` where `params` are the Messages API parameters; results are a `.jsonl` file.

interface Seen { readonly url: string; readonly method: string; readonly headers: Record<string, string>; readonly body: string | undefined }

function wire(answers: ((seen: Seen) => Response)[], options: Partial<AnthropicMessagesOptions> = {}) {
  const seen: Seen[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const entry: Seen = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: { ...(init?.headers as Record<string, string>) },
      body: typeof init?.body === "string" ? init.body : undefined
    };
    seen.push(entry);
    const answer = answers[Math.min(seen.length - 1, answers.length - 1)]!;
    return answer(entry);
  }) as typeof globalThis.fetch;
  const provider = new AnthropicMessagesProvider({ id: "anthropic", model: "claude-sonnet-5-5", token: () => "key", fetch, ...options });
  return { provider, seen };
}

const json = (value: unknown, status = 200): ((seen: Seen) => Response) => () =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const request = (text: string, extra: Partial<ModelRequest> = {}): ModelRequest => ({
  agent: { id: "a", name: "A", instructions: "Help.", model: "test" },
  messages: [{ role: "user", content: text }],
  modalities: ["text"],
  tools: [{ name: "notes.save", description: "Save a note.", inputSchema: { type: "object", properties: { id: { type: "string" } } } }],
  ...extra
});

const batch = (extra: Record<string, unknown> = {}) => ({
  id: "msgbatch_01", type: "message_batch", processing_status: "in_progress",
  request_counts: { processing: 2, succeeded: 0, errored: 0, canceled: 0, expired: 0 },
  created_at: "2026-11-20T10:00:00Z", expires_at: "2026-11-21T10:00:00Z", ended_at: null, results_url: null, ...extra
});

const message = { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "text", text: "Hi" }], stop_reason: "end_turn", usage: { input_tokens: 11, output_tokens: 7 } };

describe("AnthropicMessageBatches.create", () => {
  it("posts each request's params equal to the body a normal call sends, minus stream", async () => {
    const normal = wire([json(message)], { serverTools: { webSearch: {} } });
    await normal.provider.generate(request("one"));
    await normal.provider.generate(request("two"));
    const real = JSON.parse(normal.seen[0]!.body!) as Record<string, unknown>;
    const realTwo = JSON.parse(normal.seen[1]!.body!) as Record<string, unknown>;
    expect(real.stream).toBeUndefined();
    expect(Array.isArray(real.tools) && real.tools.length).toBeGreaterThan(1);

    const { provider, seen } = wire([json(batch())], { serverTools: { webSearch: {} } });
    const created = await createAnthropicMessageBatches(provider).create([{ customId: "r-1", request: request("one") }, { customId: "r_2", request: request("two") }]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://api.anthropic.com/v1/messages/batches");
    expect(seen[0]!.method).toBe("POST");
    expect(seen[0]!.headers["x-api-key"]).toBe("key");
    expect(seen[0]!.headers["anthropic-version"]).toBeDefined();
    const sent = JSON.parse(seen[0]!.body!) as { requests: { custom_id: string; params: Record<string, unknown> }[] };
    expect(sent.requests.map((entry) => entry.custom_id)).toEqual(["r-1", "r_2"]);
    expect(sent.requests[0]!.params).toEqual(real);
    expect(sent.requests[1]!.params).toEqual(realTwo);
    expect(realTwo).not.toEqual(real);
    expect(created).toEqual({
      id: "msgbatch_01", processingStatus: "in_progress",
      requestCounts: { processing: 2, succeeded: 0, errored: 0, canceled: 0, expired: 0 },
      createdAt: "2026-11-20T10:00:00Z", expiresAt: "2026-11-21T10:00:00Z"
    });
  });

  it("refuses an invalid or repeated customId and a bad request count before any fetch", async () => {
    const { provider, seen } = wire([json(batch())]);
    const batches = new AnthropicMessageBatches(provider);
    const r = request("x");
    for (const customId of ["", "has space", "a".repeat(65), "dot.id", "é"]) {
      await expect(batches.create([{ customId, request: r }])).rejects.toMatchObject({ code: "invalid_custom_id" });
    }
    await expect(batches.create([{ customId: "a", request: r }, { customId: "a", request: r }])).rejects.toMatchObject({ code: "duplicate_custom_id" });
    await expect(batches.create([])).rejects.toMatchObject({ code: "invalid_request_count" });
    const many = Array.from({ length: 100_001 }, (_, index) => ({ customId: `c${index}`, request: r }));
    await expect(batches.create(many)).rejects.toBeInstanceOf(AnthropicMessageBatchError);
    expect(seen).toHaveLength(0);
  });

  it("accepts a customId of 64 characters", async () => {
    const { provider, seen } = wire([json(batch())]);
    await new AnthropicMessageBatches(provider).create([{ customId: "a".repeat(64), request: request("x") }]);
    expect(seen).toHaveLength(1);
  });
});

describe("AnthropicMessageBatches get, list and cancel", () => {
  it("hit the documented paths and map the batch", async () => {
    const ended = batch({ processing_status: "ended", ended_at: "2026-11-20T11:00:00Z", results_url: "https://api.anthropic.com/v1/messages/batches/msgbatch_01/results",
      request_counts: { processing: 0, succeeded: 1, errored: 2, canceled: 3, expired: 4 } });
    const { provider, seen } = wire([json(ended), json({ data: [ended], has_more: true, first_id: "msgbatch_01", last_id: "msgbatch_01" }), json({ ...ended, processing_status: "canceling", cancel_initiated_at: "2026-11-20T10:30:00Z" })]);
    const batches = new AnthropicMessageBatches(provider);
    const got = await batches.get("msgbatch_01");
    expect(got).toMatchObject({ id: "msgbatch_01", processingStatus: "ended", requestCounts: { processing: 0, succeeded: 1, errored: 2, canceled: 3, expired: 4 }, endedAt: "2026-11-20T11:00:00Z", resultsUrl: "https://api.anthropic.com/v1/messages/batches/msgbatch_01/results" });
    const page = await batches.list({ limit: 5, afterId: "msgbatch_00" });
    expect(page).toMatchObject({ hasMore: true, firstId: "msgbatch_01", lastId: "msgbatch_01" });
    expect(page.batches).toHaveLength(1);
    const canceled = await batches.cancel("msgbatch_01");
    expect(canceled).toMatchObject({ processingStatus: "canceling", cancelInitiatedAt: "2026-11-20T10:30:00Z" });
    expect(seen.map((entry) => `${entry.method} ${entry.url}`)).toEqual([
      "GET https://api.anthropic.com/v1/messages/batches/msgbatch_01",
      "GET https://api.anthropic.com/v1/messages/batches?limit=5&after_id=msgbatch_00",
      "POST https://api.anthropic.com/v1/messages/batches/msgbatch_01/cancel"
    ]);
  });

  it("refuses a batch id that is not a plain id, and a list limit outside 1 to 1000, before any fetch", async () => {
    const { provider, seen } = wire([json(batch())]);
    const batches = new AnthropicMessageBatches(provider);
    await expect(batches.get("../messages")).rejects.toMatchObject({ code: "invalid_batch_id" });
    await expect(batches.cancel("a/b")).rejects.toMatchObject({ code: "invalid_batch_id" });
    await expect(batches.list({ limit: 0 })).rejects.toMatchObject({ code: "invalid_list_options" });
    await expect(batches.list({ limit: 1001 })).rejects.toMatchObject({ code: "invalid_list_options" });
    expect(seen).toHaveLength(0);
  });
});

describe("AnthropicMessageBatches.results", () => {
  const url = "https://api.anthropic.com/v1/messages/batches/msgbatch_01/results";
  const ended = batch({ processing_status: "ended", results_url: url });
  const lines = [
    { custom_id: "a", result: { type: "succeeded", message } },
    { custom_id: "b", result: { type: "errored", error: { type: "error", error: { type: "invalid_request_error", message: "SECRET prompt text" } } } },
    { custom_id: "c", result: { type: "expired" } }
  ].map((line) => JSON.stringify(line)).join("\n") + "\n";

  const stream = (text: string, size: number): ((seen: Seen) => Response) => () => {
    const bytes = new TextEncoder().encode(text);
    return new Response(new ReadableStream({
      start(controller) {
        for (let at = 0; at < bytes.length; at += size) controller.enqueue(bytes.slice(at, at + size));
        controller.close();
      }
    }), { headers: { "content-type": "application/x-jsonl" } });
  };

  it("streams succeeded, errored and expired results; a succeeded message parses like a normal call", async () => {
    const normal = wire([json(message)]);
    const expected = await normal.provider.generate(request("x"));
    const { provider, seen } = wire([json(ended), stream(lines, 1 << 20)]);
    const items = [];
    for await (const item of new AnthropicMessageBatches(provider).results("msgbatch_01")) items.push(item);
    expect(items).toHaveLength(3);
    expect(items[0]).toEqual({ customId: "a", result: { type: "succeeded", response: expected } });
    expect(expected.usage).toMatchObject({ inputTokens: 11, outputTokens: 7 });
    expect(items[1]).toEqual({ customId: "b", result: { type: "errored", errorType: "invalid_request_error" } });
    expect(JSON.stringify(items[1])).not.toContain("SECRET");
    expect(items[2]).toEqual({ customId: "c", result: { type: "expired" } });
    expect(seen[1]!.url).toBe(url);
    expect(seen[1]!.headers["x-api-key"]).toBe("key");
  });

  it("parses a line split across chunks, and a last line with no newline", async () => {
    const { provider } = wire([json(ended), stream(lines.trimEnd(), 7)]);
    const ids: string[] = [];
    for await (const item of new AnthropicMessageBatches(provider).results("msgbatch_01")) ids.push(item.customId);
    expect(ids).toEqual(["a", "b", "c"]);
  });

  it("restores Omega tool names with the batch's own requests", async () => {
    const call = { id: "msg_2", type: "message", role: "assistant", model: "m", stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: "tool_use", id: "tu_1", name: "notes_save", input: { id: "1" } }] };
    const line = JSON.stringify({ custom_id: "a", result: { type: "succeeded", message: call } }) + "\n";
    const r = request("x");
    const { provider } = wire([json(ended), stream(line, 100)]);
    const [item] = await Array.fromAsync(new AnthropicMessageBatches(provider).results("msgbatch_01", { requests: [{ customId: "a", request: r }] }));
    expect(item!.result.type === "succeeded" && item!.result.response.toolCalls?.[0]?.name).toBe("notes.save");
  });

  it("refuses a batch whose processing has not ended, and does not send the credential to another origin", async () => {
    const pending = wire([json(batch())]);
    await expect(Array.fromAsync(new AnthropicMessageBatches(pending.provider).results("msgbatch_01"))).rejects.toMatchObject({ code: "results_not_ready" });
    const foreign = wire([json(batch({ processing_status: "ended", results_url: "https://evil.example/results" })), stream(lines, 1000)]);
    await Array.fromAsync(new AnthropicMessageBatches(foreign.provider).results("msgbatch_01"));
    expect(foreign.seen[1]!.url).toBe(url);
  });

  it("throws a typed error for a line that is not a result", async () => {
    const { provider } = wire([json(ended), stream("not json\n", 100)]);
    await expect(Array.fromAsync(new AnthropicMessageBatches(provider).results("msgbatch_01"))).rejects.toMatchObject({ code: "invalid_response" });
  });
});

describe("AnthropicMessageBatches errors and credentials", () => {
  it("retries once on a 401 with the rotated token", async () => {
    let token = "old";
    const { provider, seen } = wire([json({ type: "error", error: { type: "authentication_error", message: "bad" } }, 401), json(batch())], {
      token: () => token, onUnauthorized: () => { token = "new"; }
    });
    await new AnthropicMessageBatches(provider).get("msgbatch_01");
    expect(seen.map((entry) => entry.headers["x-api-key"])).toEqual(["old", "new"]);
  });

  it("throws the provider's HTTP error with status and API error type, and no body text", async () => {
    const { provider } = wire([json({ type: "error", error: { type: "invalid_request_error", message: "my private prompt text" } }, 400)]);
    const error = await new AnthropicMessageBatches(provider).get("msgbatch_01").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    expect(error).toMatchObject({ status: 400, errorType: "invalid_request_error" });
    expect((error as Error).message).toContain("400");
    expect((error as Error).message).toContain("invalid_request_error");
    expect((error as Error).message).not.toContain("private");
  });

  it("refuses the Vertex route and a value that is not an Anthropic provider", () => {
    const vertex = createVertexAnthropicProvider({ project: "p", location: "global", model: "claude-x", tokenSource: async () => "t" });
    expect(() => new AnthropicMessageBatches(vertex)).toThrow(/Vertex/);
    expect(() => new AnthropicMessageBatches(vertex)).toThrow(AnthropicMessageBatchError);
    expect(() => new AnthropicMessageBatches({})).toThrow(AnthropicMessageBatchError);
  });
});

describe("priceAnthropicBatchUsageUsd", () => {
  it("prices usage at half the standard price, and is undefined for an unpriced model", () => {
    const table = { m: { inputPerMillionUsd: 3, outputPerMillionUsd: 15 } };
    expect(priceAnthropicBatchUsageUsd({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, "m", table)).toBeCloseTo(9);
    expect(priceAnthropicBatchUsageUsd({ inputTokens: 1 }, "unpriced-model", table)).toBeUndefined();
    expect(priceAnthropicBatchUsageUsd(undefined, "m", table)).toBeUndefined();
  });
});
