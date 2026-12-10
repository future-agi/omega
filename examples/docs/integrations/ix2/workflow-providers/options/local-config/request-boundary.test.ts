// The request boundary: the token is required, a body must be declared JSON, a browser origin must be
// allowlisted, a body over maxRequestBytes is refused, and a foreign Host (DNS rebinding) is refused.
// Each refusal names its rule in `code`.
import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { startOmegaLocalWorkflowRuntimeProvider } from "@omega/workflow-local-provider";
import { main } from "./request-boundary.ts";

test("each refusal has its own status, and the token and an allowed origin pass", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { provider, answers } = await main();
  assert.equal(provider.token, "invoice-batch-token-2026");
  assert.deepEqual(provider.headers, { authorization: "Bearer invoice-batch-token-2026" });
  assert.deepEqual(answers, {
    "no token": 401,
    "the token": 200,
    "text/plain": 415,
    "other origin": 403,
    "allowed origin": 200,
    "100 KB body": 413
  });
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "no token       401",
    "the token      200",
    "text/plain     415",
    "other origin   403",
    "allowed origin 200",
    "100 KB body    413"
  ]);
});

test("a Host other than 127.0.0.1:<port> or localhost:<port> is refused with 421", async () => {
  const provider = await startOmegaLocalWorkflowRuntimeProvider({ id: "invoice-batch" });
  try {
    const port = new URL(provider.url).port;
    const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const sent = request({ host: "127.0.0.1", port, path: "/manifest", headers: { host: `rebound.example:${port}` } }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      });
      sent.on("error", reject);
      sent.end();
    });
    assert.equal(answer.status, 421);
    assert.equal(JSON.parse(answer.body).code, "host_not_allowed");
  } finally {
    await provider.close();
  }
});

test("each refusal names its rule in code, beside status failed and the reason in output", async () => {
  const provider = await startOmegaLocalWorkflowRuntimeProvider({ id: "invoice-batch", maxRequestBytes: 64 * 1024 });
  try {
    const json = { "content-type": "application/json" };
    const signed = { ...json, ...provider.headers };
    const packet = JSON.stringify({ protocol: "omega-runtime-adapter-bridge/v0", adapterId: "invoice-batch", invocation: { objective: "x" } });
    const refusal = async (headers: Record<string, string>, body = packet) => {
      const response = await fetch(provider.url, { method: "POST", headers, body });
      const answer = await response.json() as { status: string; code: string; output: string };
      assert.equal(answer.status, "failed");
      assert.match(answer.output, /^Request refused: /);
      return [response.status, answer.code];
    };
    assert.deepEqual(await refusal(json), [401, "token_required"]);
    assert.deepEqual(await refusal({ ...signed, "content-type": "text/plain" }), [415, "content_type_not_json"]);
    assert.deepEqual(await refusal({ ...signed, origin: "https://evil.example" }), [403, "origin_not_allowed"]);
    assert.deepEqual(await refusal(signed, " ".repeat(100 * 1024) + packet), [413, "body_too_large"]);
    assert.deepEqual(await refusal(signed, "{"), [400, "body_not_json"]);
    assert.deepEqual(await refusal(signed, "[]"), [400, "body_not_object"]);
  } finally {
    await provider.close();
  }
});

test("a token shorter than 16 characters is refused at start", async () => {
  await assert.rejects(() => startOmegaLocalWorkflowRuntimeProvider({ token: "short" }), /at least 16 characters/);
});
