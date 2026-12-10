// OTEL_EXPORTER_OTLP_HEADERS: percent-decoded pairs, invalid encoding kept, malformed pairs skipped,
// and every header reaches the collector.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseOtlpHeaders } from "@omega/core";
import { EXAMPLES } from "./headers.ts";
import { main as output } from "./headers-output.ts";

test("the parser decodes, keeps invalid encodings, and skips pairs with no key or no =", () => {
  assert.deepEqual(parseOtlpHeaders(EXAMPLES[0]), { authorization: "Bearer collector-token", "x-scope-orgid": "acme" });
  assert.deepEqual(parseOtlpHeaders(EXAMPLES[1]), { "x-note": "100%" });
  assert.deepEqual(parseOtlpHeaders(EXAMPLES[2]), { "x-tenant": "acme" });
  assert.deepEqual(parseOtlpHeaders(EXAMPLES[3]), {});
  assert.deepEqual(parseOtlpHeaders(undefined), {});
  assert.deepEqual(parseOtlpHeaders("x-key%3Aname=a%2Cb"), { "x-key:name": "a,b" }, "keys are decoded too");
});

test("the decoded headers are on the POST", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const collector = await output();
  assert.equal(collector.requests.length, 1);
  assert.equal(collector.requests[0]!.headers.authorization, "Bearer collector-token");
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    `"authorization=Bearer%20collector-token,x-scope-orgid=acme" -> {"authorization":"Bearer collector-token","x-scope-orgid":"acme"}`,
    `"x-note=100%" -> {"x-note":"100%"}`,
    `"authorization,=orphan,x-tenant=acme" -> {"x-tenant":"acme"}`,
    `"" -> {}`,
    "collector got authorization: Bearer collector-token",
    "collector got x-scope-orgid: acme"
  ]);
});
