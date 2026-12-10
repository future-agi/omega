// Dispatch filter: planId matches the dispatch, the other fields must all match one delivery record
// of it, the whole dispatch is returned, limit keeps the newest dispatches, and 0 or a negative
// limit returns all. The file store filters the same way.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileA2AAgentCardTrustProviderRotationAlertDispatchStore } from "@omega/core";
import { filledStore } from "./dispatches.ts";
import { main } from "./filter.ts";
import { main as output } from "./filter-output.ts";

test("dispatch filter", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0]).replace(/ {2,}/g, " | ")), [
    "no filter | fx-desk 09:06 (dry run), fx-desk 09:07, hotel-desk 10:00",
    "planId | fx-desk 09:06 (dry run), fx-desk 09:07",
    "deliveryId | fx-desk 09:06 (dry run), fx-desk 09:07",
    "peerId hotel-desk | hotel-desk 10:00",
    "releaseId fx-2026.09 | fx-desk 09:06 (dry run), fx-desk 09:07",
    "agentId travel-desk | fx-desk 09:06 (dry run), fx-desk 09:07, hotel-desk 10:00",
    "production, dry_run | fx-desk 09:06 (dry run)",
    "status delivered | fx-desk 09:07, hotel-desk 10:00",
    "on-call, failed | hotel-desk 10:00",
    "audit-log, failed | none",
    "key changed, info | fx-desk 09:06 (dry run), fx-desk 09:07, hotel-desk 10:00",
    "limit 1 | hotel-desk 10:00",
    "limit 0 | fx-desk 09:06 (dry run), fx-desk 09:07, hotel-desk 10:00"
  ]);
});

test("the whole dispatch comes back; negative limits return all; the file store agrees", async (t) => {
  t.mock.method(console, "log", () => {});
  const store = await filledStore();
  const [delivered] = await store.listDispatches({ status: "failed" });
  assert.deepEqual(new Set(delivered!.records.map((record) => record.status)), new Set(["failed", "delivered"]),
    "records that do not match are still in the returned dispatch");
  assert.equal((await store.listDispatches({ limit: -2 })).length, 3);
  assert.equal((await store.listDispatches({ planId: "no-such-plan", status: "failed" })).length, 0);

  const dir = await mkdtemp(join(tmpdir(), "omega-ot5-dispatch-"));
  try {
    const file = new FileA2AAgentCardTrustProviderRotationAlertDispatchStore(join(dir, "dispatches.json"));
    for (const dispatch of await main(store)) await file.recordDispatch(dispatch);
    const reopened = new FileA2AAgentCardTrustProviderRotationAlertDispatchStore(join(dir, "dispatches.json"));
    assert.deepEqual((await reopened.listDispatches({ sinkId: "on-call", status: "failed" })).map((d) => d.id),
      (await store.listDispatches({ sinkId: "on-call", status: "failed" })).map((d) => d.id));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
