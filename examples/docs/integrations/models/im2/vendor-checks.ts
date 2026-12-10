// The checks every vendor page's minimal example must pass, registered by <vendor>.test.ts: the run
// answers through the vendor's endpoint in the Chat Completions wire format, the key travels as a
// bearer token read from the vendor's variable, and a missing key sends no Authorization header.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ANSWER, captureWire, weatherExchanges } from "./vendor-wire.ts";

export interface VendorCase {
  /** The `vendor:model` string the example uses. */
  readonly model: string;
  /** The model name the vendor must receive: everything after the first colon. */
  readonly sentModel: string;
  readonly endpoint: string;
  readonly keyVariable: string;
  readonly example: () => Promise<{ readonly content: unknown; readonly usage?: unknown }>;
}

export function checkVendor(vendor: VendorCase): void {
  test(`${vendor.model}: two calls to ${vendor.endpoint}, the key from ${vendor.keyVariable}`, async (t) => {
    t.mock.method(console, "log", () => {});
    const { result, requests } = await captureWire(
      weatherExchanges(vendor.model),
      { [vendor.keyVariable]: "placeholder-key" },
      vendor.example
    );
    assert.equal(result.content, ANSWER);
    assert.deepEqual(
      requests.map((request) => `${request.method} ${request.url}`),
      [`POST ${vendor.endpoint}`, `POST ${vendor.endpoint}`]
    );
    for (const request of requests) {
      assert.equal(request.headers.authorization, "Bearer placeholder-key");
      assert.equal(request.headers["content-type"], "application/json");
      assert.equal(request.recorded.view.wire, "chat-completions");
      assert.equal(request.recorded.body.model, vendor.sentModel);
      assert.equal(request.recorded.body.stream, true, "the runtime streams by default");
      assert.deepEqual(request.recorded.body.stream_options, { include_usage: true });
    }
    // Two replies of 50 input and 10 output tokens each, from the final stream chunks.
    assert.deepEqual(result.usage, { inputTokens: 100, outputTokens: 20, totalTokens: 120 });
  });

  test(`${vendor.model}: with ${vendor.keyVariable} unset, no Authorization header is sent`, async (t) => {
    t.mock.method(console, "log", () => {});
    const saved = process.env[vendor.keyVariable];
    delete process.env[vendor.keyVariable];
    t.after(() => {
      if (saved !== undefined) process.env[vendor.keyVariable] = saved;
    });
    const { requests } = await captureWire(weatherExchanges(vendor.model), {}, vendor.example);
    assert.equal(requests[0]!.headers.authorization, undefined);
  });
}

/** The lines the output block on the vendor's page shows. */
export function expectedOutput(vendor: VendorCase): string[] {
  return [
    `request 1: POST ${vendor.endpoint}`,
    "  accept: text/event-stream",
    `  authorization: Bearer <${vendor.keyVariable}>`,
    "  content-type: application/json",
    `  body: model ${JSON.stringify(vendor.sentModel)}, tools [get_weather], stream true`,
    '        stream_options {"include_usage":true}',
    `request 2: POST ${vendor.endpoint}`,
    `  body: model ${JSON.stringify(vendor.sentModel)}, tool result {"city":"Lisbon","forecast":"sunny, 24 degrees"}`,
    `answer: ${ANSWER}`
  ];
}
