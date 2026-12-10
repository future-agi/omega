// In code, the lifecycle check refuses a retired adapter before any request, and records nothing.
// The decision that counts is the one with the latest reviewedAt, which the example sets.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileOmegaRuntimeAdapterRegistry } from "@omega/core";
import { main } from "./govern-in-code.ts";
import { main as output } from "./govern-in-code-output.ts";
import { startStandInRuntime } from "./stand-in-runtime.ts";

test("a promoted adapter is called once; the retired one is refused without a request", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const runtime = await output();
  assert.equal(runtime.invocations().length, 1);
  assert.equal(typeof main, "function");
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "promoted: succeeded",
    "retired: refused, adapter_retired",
    "invocations recorded: 1",
    "runtime received: 1 job"
  ]);
});

test("the example orders its decisions by reviewedAt, the field the latest lookup sorts on", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = await mkdtemp(join(tmpdir(), "omega-adapter-store-"));
  const runtime = await startStandInRuntime({ finish: "succeeded" });
  try {
    const store = join(dir, "runtime-adapters.json");
    await main(runtime.url, store);
    const registry = new FileOmegaRuntimeAdapterRegistry(store);
    const records = await registry.listLifecycle({ adapterId: "incident-summarizer" });
    assert.deepEqual(
      records.map((record) => [record.lifecycle.status, record.lifecycle.reviewedAt, record.source]).sort(),
      [
        ["promoted", "2026-09-25T09:00:00.000Z", "ops"],
        ["retired", "2026-09-25T10:00:00.000Z", "ops"]
      ]
    );
    const latest = await registry.latestLifecycle("incident-summarizer");
    assert.equal(latest?.lifecycle.status, "retired");
    assert.equal(latest?.lifecycle.reviewedAt, "2026-09-25T10:00:00.000Z");
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});
