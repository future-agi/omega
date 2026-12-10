// The managed sandbox, keyless: the real local provider runs node and cat, the artifact store keeps
// the snapshot, and the secret broker decides every key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./managed-sandbox.ts";

export const EXPECTED = [
  "publish: token set: true",
  "asks for DATABASE_URL: secret_denied",
  "hibernate: hibernated, snapshot kept in the artifact store",
  "resume: active, VERSION 2.5.0",
  "meter: 2 execs, 22 output bytes",
  "secret audit: grant REGISTRY_TOKEN, inject REGISTRY_TOKEN, deny DATABASE_URL"
];

test("a granted secret reaches one command, an ungranted one refuses the command, files survive hibernation", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.ok(!JSON.stringify(result.audit).includes("docs-example-registry-token"), "the audit never holds a value");
  assert.equal(result.audit.find((entry) => entry.kind === "deny")?.reason, "not_granted");
});
