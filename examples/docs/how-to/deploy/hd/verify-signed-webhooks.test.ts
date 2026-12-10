// Tests for "Verify signed webhooks": what each request gets, what reaches the model, the refusals
// the server adds, and the two variations (secret rotation with overlap, and your own timestamp scheme).
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
  ECHO_PLATFORM,
  GATEWAY_SIGNATURE_HEADER,
  createGatewayRunner,
  createGatewayWebhookRegistry,
  decodeEchoBody,
  signHmacHeader,
  signTimestampedRequest
} from "@omega/gateway";
import { withReplay } from "@omega/core/testing";
import { REPLY, SECRET, main as check } from "./verify-signed-webhooks-check.ts";
import {
  main,
  registerFresh,
  registerWithOverlap,
  signFresh
} from "./verify-signed-webhooks.ts";

test("check: only the signed request from an allowed sender runs the agent", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { exchanges, lines, requests } = await check();
  const got = Object.fromEntries(exchanges.map(([name, response]) => [name, response]));
  assert.deepEqual(got.signed, {
    status: 200,
    body: { ok: true, status: "ok", sessionKey: "echo:dm:cust-1", reply: REPLY }
  });
  assert.deepEqual(got.replayed, { status: 200, body: { ok: true, status: "duplicate", sessionKey: "echo:dm:cust-1" } });
  for (const name of ["unsigned", "tampered", "wrong key"]) {
    assert.deepEqual(got[name], { status: 401, body: { ok: false, reason: "invalid_signature" } }, name);
  }
  assert.deepEqual(got.stranger, { status: 200, body: { ok: false, status: "denied", sessionKey: "echo:dm:c-9" } });
  // One model request: the fixture holds one exchange, and withReplay fails on a second.
  assert.equal(requests.length, 1);
  const shown = requests[0]!.view.messages.map((m) => m.text).join("\n");
  assert.match(shown, /Order 1042 arrived damaged\./);
  assert.doesNotMatch(shown, /Refund me|late/);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});

test("with no secret configured, every request is refused with 503 before the agent", async () => {
  const server = await main({ PORT: "0" });
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks/orders`;
    const rawBody = JSON.stringify({ chatId: "cust-1", text: "hi", messageId: "m-9" });
    const { result } = await withReplay({ exchanges: [] }, async () => {
      const signed = await fetch(url, {
        method: "POST",
        headers: { [GATEWAY_SIGNATURE_HEADER]: signHmacHeader("", rawBody) },
        body: rawBody
      });
      const tooBig = await fetch(url, { method: "POST", body: "x".repeat(70 * 1024) });
      const elsewhere = await fetch(url.replace("/webhooks/orders", "/other"), { method: "POST", body: "{}" });
      return [signed.status, await signed.json(), tooBig.status, elsewhere.status];
    });
    assert.deepEqual(result, [503, { ok: false, reason: "gateway_not_configured", platform: "echo" }, 413, 404]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function registryWithoutModel() {
  const turns: string[] = [];
  const runner = createGatewayRunner({
    brain: { runTurn: async ({ text }) => { turns.push(text); return "ok"; } },
    authorize: () => true
  });
  return { registry: createGatewayWebhookRegistry({ runner }), turns };
}

const body = (id: string) => JSON.stringify({ chatId: "cust-1", text: `message ${id}`, messageId: id });
const signedBy = (secret: string, rawBody: string, now = Date.now()) => {
  const headers = signTimestampedRequest(secret, rawBody, now);
  return (name: string) => headers[name];
};

test("variation: during the overlap both secrets verify; afterwards only the new one", async () => {
  const { registry, turns } = registryWithoutModel();
  registerWithOverlap(registry, "new-secret", "old-secret");
  const handle = (secret: string, id: string) =>
    registry.handle({ platform: ECHO_PLATFORM, rawBody: body(id), header: signedBy(secret, body(id)) });
  assert.equal((await handle("old-secret", "a")).status, 200);
  assert.equal((await handle("new-secret", "b")).status, 200);
  assert.equal((await handle("other-secret", "c")).status, 401);
  assert.deepEqual(turns, ["message a", "message b"]);

  registry.register({ platform: ECHO_PLATFORM, secret: "new-secret", decode: decodeEchoBody });
  assert.equal((await handle("old-secret", "d")).status, 401);
  assert.equal((await handle("new-secret", "e")).status, 200);
});

test("default: echo refuses a stale, future-dated or body-only signature", async () => {
  const { registry, turns } = registryWithoutModel();
  registry.register({ platform: ECHO_PLATFORM, secret: SECRET, decode: decodeEchoBody });
  const handle = (id: string, header: (name: string) => string | undefined) =>
    registry.handle({ platform: ECHO_PLATFORM, rawBody: body(id), header });
  assert.equal((await handle("d1", signedBy(SECRET, body("d1")))).status, 200);
  const minute = 60_000;
  assert.equal((await handle("d2", signedBy(SECRET, body("d2"), Date.now() - 10 * minute))).status, 401);
  assert.equal((await handle("d3", signedBy(SECRET, body("d3"), Date.now() + 10 * minute))).status, 401);
  const bodyOnly = (name: string) => (name === GATEWAY_SIGNATURE_HEADER ? signHmacHeader(SECRET, body("d4")) : undefined);
  assert.equal((await handle("d4", bodyOnly)).status, 401);
  assert.deepEqual(turns, ["message d1"]);
});

test("variation: a timestamped signature is accepted fresh and refused after five minutes", async () => {
  const { registry, turns } = registryWithoutModel();
  registerFresh(registry, SECRET);
  const handle = (rawBody: string, headers: Record<string, string>) =>
    registry.handle({ platform: ECHO_PLATFORM, rawBody, header: (name) => headers[name] });
  assert.equal((await handle(body("f1"), signFresh(SECRET, body("f1")))).status, 200);
  const tenMinutesAgo = signFresh(SECRET, body("f2"), Date.now() - 10 * 60_000);
  assert.equal((await handle(body("f2"), tenMinutesAgo)).status, 401);
  const bodyOnly = { [GATEWAY_SIGNATURE_HEADER]: signHmacHeader(SECRET, body("f3")) };
  assert.equal((await handle(body("f3"), bodyOnly)).status, 401);
  const fresh = signFresh(SECRET, body("f4"));
  assert.equal((await handle(body("f4").replace("f4", "f5"), fresh)).status, 401);
  assert.deepEqual(turns, ["message f1"]);
});
