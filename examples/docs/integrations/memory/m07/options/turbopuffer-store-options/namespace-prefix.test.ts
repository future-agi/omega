// Each prefix writes to its own `<prefix>_records` namespace, each store lists only its own, and a
// prefix outside the documented namespace alphabet is refused before any request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeTurbopufferTransport } from "../../../../../../../packages/memory/src/backends/memory-turbopuffer-fake.ts";
import { withServed } from "../../wire.ts";
import { main } from "./namespace-prefix.ts";

const BASE = "https://gcp-us-central1.turbopuffer.com";

test("namespacePrefix separates tenants and is validated", async () => {
  const fake = createFakeTurbopufferTransport();
  const { result, calls } = await withServed(BASE, (method, path, body) => fake.request(method, path, body), () =>
    main({ baseUrl: BASE, apiKey: "docs-example-key" })
  );
  assert.deepEqual(result.seen, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  const writes = calls.filter((call) => call.method === "POST" && !call.path.endsWith("/query")).map((call) => call.path);
  assert.deepEqual(writes, ["/v2/namespaces/acme_memory_records", "/v2/namespaces/globex_memory_records"]);
  assert.match(result.refused, /namespacePrefix "acme memory" is not a documented namespace name/);
});
