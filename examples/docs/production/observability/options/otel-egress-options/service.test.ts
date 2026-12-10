// serviceName and serviceVersion become resource attributes and the scope version; omitted, they are
// omega and 0.0.1.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { startCollector } from "../../collector.ts";
import { main } from "./service.ts";

const reply = () => ({ exchanges: [replyExchange(MODELS.openai, { id: "01", text: "4." })] });

for (const [labelled, name, version] of [
  [true, "support-api", "2.3.0"],
  [false, "omega", "0.0.1"]
] as const) {
  test(`${labelled ? "set" : "omitted"}: service.name=${name}, service.version=${version}`, async () => {
    const collector = await startCollector();
    try {
      await withReplay(reply(), () => main(collector.url, labelled));
      assert.deepEqual(collector.resource(), [
        `service.name=${name}`,
        `service.version=${version}`,
        "telemetry.sdk.name=omega"
      ]);
      const scope = collector.posts[0]!.body.resourceSpans[0].scopeSpans[0].scope;
      assert.deepEqual(scope, { name: "@omega/core", version });
    } finally {
      await collector.close();
    }
  });
}
