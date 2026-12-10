// The harness work queue is durable with a rootDir: a second boot on the same directory sees the
// completed item as done and the other one still queued.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./work-queue.ts";

test("queue state survives a reboot on the same rootDir", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), ["2026-09-25: done", "2026-09-26: queued"]);
});
