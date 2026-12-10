// Each channel server runs as its own Node process. A webhook signed with the platform's documented
// scheme (computed with node:crypto, not @omega/gateway) is accepted, a forged one is refused with
// 401, the agent's model call carries the user's text, and the reply reaches the platform API over
// HTTP with the credential the server was given.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WHATSAPP_GRAPH_API_VERSION } from "@omega/gateway";
import { main } from "./server-process.ts";
import { VENDOR_HOSTS, redirectedUrl } from "./vendor-redirect.ts";
import { startVendorStandIn } from "./vendor-stand-in.ts";

const REPLY = "Yes: order 88 left the warehouse this morning.";

test("vendor-redirect sends only the vendor hosts to the stand-in", () => {
  assert.deepEqual(VENDOR_HOSTS, ["api.telegram.org", "slack.com", "graph.facebook.com", "api.openai.com"]);
  assert.equal(
    redirectedUrl("http://127.0.0.1:9", new URL("https://slack.com/api/chat.postMessage?x=1")),
    "http://127.0.0.1:9/slack.com/api/chat.postMessage?x=1"
  );
  assert.equal(redirectedUrl("http://127.0.0.1:9", new URL("https://example.com/")), undefined);
});

test("the stand-in answers the model in JSON or as a stream, and refuses a host it does not know", async () => {
  const vendor = await startVendorStandIn("Hi.");
  try {
    const ask = (stream: boolean) =>
      fetch(`${vendor.url}/api.openai.com/v1/responses`, {
        method: "POST",
        body: JSON.stringify({ stream, input: [{ role: "user", content: [{ type: "input_text", text: "Hello" }] }] })
      });
    const json = await (await ask(false)).json();
    assert.equal(json.output[0].content[0].text, "Hi.");
    const stream = await ask(true);
    assert.equal(stream.headers.get("content-type"), "text/event-stream");
    assert.match(await stream.text(), /event: response\.completed/);
    assert.deepEqual(vendor.modelCalls.map((call) => [call.stream, call.lastUserText]), [[false, "Hello"], [true, "Hello"]]);
    assert.equal((await fetch(`${vendor.url}/example.com/`)).status, 404);
  } finally {
    await vendor.close();
  }
});

test("slack-server.ts as a process: signed in, agent, chat.postMessage out", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines, sends, vendor } = await main("slack");
  assert.equal(lines[0], 'signed   -> 202 {"ok":true,"status":"accepted"}');
  assert.equal(lines[1], 'tampered -> 401 {"ok":false,"reason":"invalid_signature"}');
  assert.deepEqual(vendor.modelCalls.map((call) => call.lastUserText), ["Is order 88 shipped?"]);
  assert.deepEqual(sends.map((call) => [call.api, call.body]), [["chat.postMessage", { channel: "D0C1", text: REPLY }]]);
  assert.deepEqual(vendor.credentials, ["Bearer xoxb-local"]);
});

test("telegram-server.ts as a process: secret token in, agent, sendMessage out", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines, vendor } = await main("telegram");
  assert.equal(lines[0], 'signed   -> 202 {"ok":true,"status":"accepted"}');
  assert.equal(lines[1], 'no token -> 401 {"ok":false,"reason":"invalid_signature"}');
  assert.deepEqual(vendor.platformCalls.map((call) => call.api), ["sendChatAction", "sendMessage"]);
  assert.equal(vendor.platformCalls[1]!.body.text, REPLY);
  assert.deepEqual(vendor.credentials, ["123456:local", "123456:local"]);
});

test("whatsapp-server.ts as a process: X-Hub-Signature-256 in, agent, Cloud API messages out", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines, sends, vendor } = await main("whatsapp");
  assert.equal(lines[0], 'signed   -> 202 {"ok":true,"status":"accepted"}');
  assert.equal(lines[1], 'tampered -> 401 {"ok":false,"reason":"invalid_signature"}');
  assert.equal(sends[0]!.url, `https://graph.facebook.com/${WHATSAPP_GRAPH_API_VERSION}/1098765/messages`);
  assert.deepEqual(sends[0]!.body.text, { body: REPLY });
  assert.deepEqual(vendor.credentials, ["Bearer EAA-local"]);
});
