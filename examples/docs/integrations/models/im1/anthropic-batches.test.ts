// The Batch requests section of the Anthropic page: a batch is created, polled until it ends, and its results are read.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./anthropic-batches.ts";

const ID = "msgbatch_01";
const URL = `https://api.anthropic.com/v1/messages/batches/${ID}`;
const batch = (status: string, extra: Record<string, unknown> = {}) => ({
  id: ID, type: "message_batch", processing_status: status, created_at: "2026-11-20T10:00:00Z",
  request_counts: { processing: status === "ended" ? 0 : 2, succeeded: status === "ended" ? 2 : 0, errored: 0, canceled: 0, expired: 0 }, ...extra
});
const message = (text: string) => ({ id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 3 } });

test("anthropic batches: create, poll until ended, read results by customId", async (t) => {
  const calls: { method: string; url: string; body: Record<string, unknown> | undefined }[] = [];
  let polls = 0;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined });
    const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
    if (method === "POST") return json(batch("in_progress"));
    if (url === URL) return json(batch(++polls < 2 ? "in_progress" : "ended", polls < 2 ? {} : { results_url: `${URL}/results` }));
    assert.equal(url, `${URL}/results`);
    return new Response([
      { custom_id: "doc-2", result: { type: "succeeded", message: message("Plants use light.") } },
      { custom_id: "doc-1", result: { type: "succeeded", message: message("Tides follow the moon.") } }
    ].map((line) => JSON.stringify(line)).join("\n") + "\n");
  });
  const answers = await main(1);
  assert.deepEqual(answers, { "doc-1": "Tides follow the moon.", "doc-2": "Plants use light." });
  const path = (call: { url: string }) => call.url.replace("https://api.anthropic.com", "");
  assert.deepEqual(calls.map((call) => `${call.method} ${path(call)}`), [
    "POST /v1/messages/batches",
    `GET /v1/messages/batches/${ID}`,
    `GET /v1/messages/batches/${ID}`,
    `GET /v1/messages/batches/${ID}`,
    `GET /v1/messages/batches/${ID}/results`
  ]);
  const requests = calls[0]!.body!.requests as { custom_id: string; params: Record<string, unknown> }[];
  assert.deepEqual(requests.map((entry) => entry.custom_id), ["doc-1", "doc-2"]);
  assert.equal(requests[0]!.params.model, "claude-sonnet-4-6");
  assert.equal("stream" in requests[0]!.params, false);
});
