import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createMemoryConsolidationPlanFromBundle,
  createMemoryConsolidationReceipt,
  FileMemoryConsolidationReceiptStore,
  InMemoryMemoryConsolidationReceiptStore,
  InMemoryMemoryStore
} from "@omega/memory";
import { main } from "./receipts.ts";

test("fields combine; limit keeps the most recent; limit 0 returns every match", async () => {
  assert.deepEqual(await main(), {
    nightly: ["09-23 held", "09-24 ready"],
    readyByLead: ["09-24 ready"],
    lastTwo: ["09-24 ready", "09-25 blocked"],
    latestNightly: "ready",
    limitZero: 3
  });
});

async function receipts() {
  const memory = new InMemoryMemoryStore();
  const scope = { scope: "workspace", workspaceId: "acme", kind: "semantic", importance: 0.6 } as const;
  for (const content of ["Refunds need a receipt.", "Refunds need a receipt."]) {
    await memory.put({ tags: [], ...scope, content });
  }
  const first = await memory.exportSnapshot();
  await memory.put({ tags: [], ...scope, content: "Ship on Fridays." });
  const second = await memory.exportSnapshot();
  const planA = createMemoryConsolidationPlanFromBundle(first);
  const planB = createMemoryConsolidationPlanFromBundle(second);
  const a = createMemoryConsolidationReceipt(planA, {
    now: "2026-09-23T02:00:00.000Z",
    cycleId: "cycle-a",
    actorId: "rest-cycle",
    metadata: { scheduleId: "nightly" }
  });
  const b = createMemoryConsolidationReceipt(planB, {
    now: "2026-09-24T02:00:00.000Z",
    cycleId: "cycle-b",
    actorId: "ops-oncall",
    reviewStatus: "approved"
  });
  return { a, b, first, second, planA };
}

test("every identity field narrows the list, in the file store and the in-memory store alike", async () => {
  const { a, b, first, planA } = await receipts();
  const file = new FileMemoryConsolidationReceiptStore(join(mkdtempSync(join(tmpdir(), "omega-r-")), "r.json"));
  for (const store of [file, new InMemoryMemoryConsolidationReceiptStore()]) {
    await store.save(b);
    await store.save(a);
    const ids = async (filter: Parameters<typeof store.list>[0]) => (await store.list(filter)).map((r) => r.id);
    assert.deepEqual(await ids({}), [a.id, b.id], "oldest first, whatever the save order");
    assert.deepEqual(await ids({ cycleId: "cycle-b" }), [b.id]);
    assert.deepEqual(await ids({ planId: planA.id }), [a.id]);
    assert.deepEqual(await ids({ sourceBundleId: first.id }), [a.id]);
    assert.deepEqual(await ids({ sourceSnapshotId: first.snapshot.id }), [a.id]);
    assert.deepEqual(await ids({ scheduleId: "nightly" }), [a.id]);
    assert.deepEqual(await ids({ actorId: "ops-oncall" }), [b.id]);
    assert.deepEqual(await ids({ applyDecision: "apply" }), [b.id]);
    assert.deepEqual(await ids({ reviewStatus: "pending" }), [a.id]);
    assert.deepEqual(await ids({ limit: -1 }), [a.id, b.id]);
    assert.equal((await store.latest())?.id, b.id);
    assert.equal(await store.latest({ actorId: "nobody" }), undefined);
  }
});

test("the file store reads what another instance saved", async () => {
  const { a } = await receipts();
  const path = join(mkdtempSync(join(tmpdir(), "omega-r-")), "r.json");
  await new FileMemoryConsolidationReceiptStore(path).save(a);
  assert.deepEqual((await new FileMemoryConsolidationReceiptStore(path).list({ scheduleId: "nightly" })).map((r) => r.id), [a.id]);
});
