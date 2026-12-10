// The runtime probe reports a missing runtime as data, with a typed reason, instead of throwing.
// CI proves only the missing-runtime path: whether a runtime is present differs between hosts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./runtime-probe.ts";

test("a runtime binary that does not exist is reported as daemon_unavailable", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const probe = await main("/nonexistent/omega-docs-container-cli", "alpine:latest");
  assert.equal(probe.available, false);
  assert.equal(probe.reason, "daemon_unavailable");
  assert.equal(probe.binaryPath, "/nonexistent/omega-docs-container-cli");
  assert.ok((probe.detail ?? "").length > 0, "the probe carries the runtime's own error text");
  assert.equal(log.mock.calls[0]!.arguments[0], "/nonexistent/omega-docs-container-cli with alpine:latest: daemon_unavailable");
});
