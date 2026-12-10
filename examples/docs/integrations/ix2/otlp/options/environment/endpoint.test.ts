// The endpoint variables: none set means no exporter; the traces variable wins over the general one and
// is used as given; /v1/traces is appended to the general one unless present.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startStandIn } from "../../../stand-in.ts";
import { exportOneRun, main } from "./endpoint.ts";
import { main as output } from "./endpoint-output.ts";

test("each setting posts to the path the rule gives, or builds no exporter", async () => {
  const collector = await startStandIn();
  try {
    const results = await main(collector.url);
    assert.equal(results["nothing set"], "no exporter");
    assert.equal(await exportOneRun({ OTEL_EXPORTER_OTLP_ENDPOINT: "   " }), "no exporter", "blank counts as unset");
    assert.deepEqual(
      collector.requests.map((request) => request.path),
      ["/v1/traces", "/v1/traces", "/custom/traces"]
    );
  } finally {
    await collector.close();
  }
});

test("the output script prints each setting's outcome", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(
    log.mock.calls.map((call) => String(call.arguments[0])),
    [
      "nothing set              no exporter",
      "base URL                 1 span exported, POST /v1/traces",
      "URL ending in /v1/traces 1 span exported, POST /v1/traces",
      "both variables           1 span exported, POST /custom/traces"
    ]
  );
});
