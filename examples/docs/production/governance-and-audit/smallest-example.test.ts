// The webhook call is denied before it runs, both decisions are in the keyed ledger, and the ledger
// verifies, with a signed height anchor beside the file.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./smallest-example.ts";
import { RECORDED, TEST_KEY, main as noKey } from "./smallest-example-no-key.ts";
import { main as tools, outbox } from "./tools.ts";

test("the denied tool never runs; the ledger holds allow and deny and verifies", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-audit-test-"));
  process.env.AUDIT_LOG_KEY = TEST_KEY;
  try {
    const file = join(dir, "audit-log.json");
    const { result, requests } = await withReplay({ exchanges: RECORDED }, () => main(file));
    assert.equal((await tools()).postWebhook.name, "post_webhook");
    assert.deepEqual(outbox, [], "post_webhook never ran");
    const denied = result.result.toolResults.find((call) => call.name === "post_webhook")!;
    assert.equal(denied.ok, false);
    assert.deepEqual(denied.metadata?.syscallDenied, true);
    assert.equal(requests[1]!.view.toolResults.length, 2, "the model saw both results");
    const entries = await result.auditLog.list();
    assert.deepEqual(entries.map((e) => [e.authorization.decision, e.authorization.resourceId, e.alg, e.anchored]), [
      ["deny", "post_webhook", "hmac-sha256", true],
      ["allow", "read_ticket", "hmac-sha256", true]
    ]);
    assert.deepEqual(await result.auditLog.verifyChain(), { ok: true, length: 2 });
    assert.ok(existsSync(`${file}.anchor`), "a keyed file store writes a height anchor");
  } finally {
    delete process.env.AUDIT_LOG_KEY;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("with no key in the environment, the example refuses to start", async () => {
  delete process.env.AUDIT_LOG_KEY;
  await assert.rejects(main("unused.json"), /Set AUDIT_LOG_KEY/);
});

test("the output script prints the calls, the ledger and the verdict", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "read_ticket: ran",
    'post_webhook: {"error":"syscall denied","reason":"capability \'send\' on surface \'network\' (requirement \'oncall.notify\') is not granted to principal \'agent:support-desk\'."}',
    "ledger: deny send on network for post_webhook",
    "ledger: allow read on document for read_ticket",
    'chain: {"ok":true,"length":2}'
  ]);
});
