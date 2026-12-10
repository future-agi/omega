// evaluatedAt moves the lease check: 9 hours after resolvedAt passes a one-day maxAgeMs, 48 hours
// blocks. Without the options, both times default to now, so the same check passes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createStaticOmegaSecretProvider } from "@omega/core";
import { main } from "./resolution-times.ts";

test("resolvedAt and evaluatedAt against maxAgeMs", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const adapter = await main();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "checked 2026-09-25T18:00:00.000Z: ready, age 9 h, passed",
    "checked 2026-09-27T09:00:00.000Z: blocked, age 48 h, failed"
  ]);
  const secrets = createStaticOmegaSecretProvider({ values: { ENGINE_TOKEN: "t" } });
  const now = await adapter.resolveCredentials(secrets);
  assert.equal(now.status, "ready", "both default to now: age 0");
  const stamped = await adapter.resolveCredentials(secrets, { resolvedAt: "2026-01-01T00:00:00.000Z" });
  assert.equal(stamped.records[0]!.evidence.resolvedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(stamped.status, "blocked", "an old resolvedAt judged now is past maxAgeMs");
});
