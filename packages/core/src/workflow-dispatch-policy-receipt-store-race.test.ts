import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { FileWorkflowDispatchPolicyPromotionReceiptStore } from "./workflow-dispatch-policy-receipt-store.js";
import { createWorkflowDispatchPolicyPromotionReceipt } from "./workflow-dispatch-policy-receipts.js";

const io = vi.hoisted(() => ({
  afterRead: undefined as undefined | ((file: unknown) => Promise<void>),
  beforeMkdir: undefined as undefined | ((dir: unknown) => Promise<void>)
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    readFile: async (...args: Parameters<typeof fs.readFile>) => {
      const bytes = await fs.readFile(...args);
      await io.afterRead?.(args[0]);
      return bytes;
    },
    mkdir: async (...args: Parameters<typeof fs.mkdir>) => {
      await io.beforeMkdir?.(args[0]);
      return fs.mkdir(...args);
    }
  };
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function receipt(id: string | number) {
  return createWorkflowDispatchPolicyPromotionReceipt({
    receiptId: `receipt-${id}`,
    candidateId: `candidate-${id}`,
    promotedAt: "2026-01-01T00:00:00.000Z",
    policyPatch: "Require acknowledgement.",
    evidence: "Dispatch replay score 54 to 72.",
    promotionGate: "Replay passes.",
    currentScore: 54,
    expectedScore: 72,
    scoreDelta: 18
  });
}

async function expectPersisted(filePath: string, ids: readonly string[]) {
  const fresh = new FileWorkflowDispatchPolicyPromotionReceiptStore(filePath);
  expect((await fresh.list()).map((value) => value.receiptId).sort()).toEqual([...ids].sort());
  for (const id of ids) {
    await expect(fresh.get(id)).resolves.toMatchObject({ receiptId: id });
  }
}

describe("file dispatch policy receipt durability", () => {
  it("preserves 30 acknowledged writes while four readers poll a cold instance", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-dispatch-receipt-poll-"));
    const coldReadCaptured = deferred();
    const releaseColdRead = deferred();
    const flushEntered = deferred();
    const releaseFlush = deferred();
    const pending: Promise<unknown>[] = [];
    const readerErrors: unknown[] = [];
    const polls = [0, 0, 0, 0];
    let running = true;
    try {
      const filePath = path.join(dir, "receipts.json");
      const seed = await new FileWorkflowDispatchPolicyPromotionReceiptStore(filePath).save(receipt("seed"));
      const store = new FileWorkflowDispatchPolicyPromotionReceiptStore(filePath);
      let reads = 0;
      let writerRead = false;
      let flushHeld = false;
      io.afterRead = async (file) => {
        if (file !== filePath) return;
        reads += 1;
        if (reads === 1) {
          // Capture real seed bytes before the writer loads, but return them later.
          coldReadCaptured.resolve();
          await releaseColdRead.promise;
        } else {
          writerRead = true;
        }
      };
      io.beforeMkdir = async (directory) => {
        // Ignore the lock helper's mkdir calls before the writer reads the file.
        if (directory === dir && writerRead && !flushHeld) {
          flushHeld = true;
          flushEntered.resolve();
          await releaseFlush.promise;
        }
      };
      const poll = async (index: number) => {
        while (running) {
          if (index % 2 === 0) await store.get(seed.receiptId);
          else await store.list();
          polls[index] = (polls[index] ?? 0) + 1;
          await yieldTurn();
        }
      };
      const startPoller = (index: number) => {
        pending.push(poll(index).catch((error) => { readerErrors.push(error); }));
      };

      const coldRead = store.get(seed.receiptId);
      pending.push(coldRead);
      await coldReadCaptured.promise;
      const firstWrite = store.save(receipt(0));
      pending.push(firstWrite);
      await flushEntered.promise;
      for (let index = 1; index < 4; index += 1) startPoller(index);
      releaseColdRead.resolve();
      await expect(coldRead).resolves.toMatchObject({ receiptId: seed.receiptId });
      startPoller(0);
      releaseFlush.resolve();
      const acknowledged = [(await firstWrite).receiptId];
      for (let index = 1; index < 30; index += 1) {
        acknowledged.push((await store.save(receipt(index))).receiptId);
      }
      running = false;
      await Promise.all(pending);
      expect(readerErrors).toEqual([]);
      expect(polls.every((count) => count > 0)).toBe(true);
      expect(acknowledged).toHaveLength(30);
      await expectPersisted(filePath, [seed.receiptId, ...acknowledged]);
    } finally {
      running = false;
      releaseColdRead.resolve();
      releaseFlush.resolve();
      await Promise.allSettled(pending);
      io.afterRead = undefined;
      io.beforeMkdir = undefined;
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it.each([1, 2])("preserves concurrent saves through %i instance(s)", async (instanceCount) => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-dispatch-receipt-writers-"));
    try {
      const filePath = path.join(dir, "receipts.json");
      const seed = await new FileWorkflowDispatchPolicyPromotionReceiptStore(filePath).save(receipt("seed"));
      const stores = Array.from({ length: instanceCount }, () => new FileWorkflowDispatchPolicyPromotionReceiptStore(filePath));
      // Capture failures as assertion data: a shared temporary-file rename failure
      // must fail this test, not silently reduce the acknowledged set.
      const outcomes = await Promise.all(Array.from({ length: 30 }, (_, index) =>
        stores[index % instanceCount]!.save(receipt(index)).then(
          (saved) => ({ status: "fulfilled" as const, receiptId: saved.receiptId }),
          (error: unknown) => ({ status: "rejected" as const, error })
        )
      ));
      expect(outcomes.filter((outcome) => outcome.status === "rejected")).toEqual([]);
      const acknowledged = outcomes.flatMap((outcome) => outcome.status === "fulfilled" ? [outcome.receiptId] : []);
      expect(acknowledged).toHaveLength(30);
      await expectPersisted(filePath, [seed.receiptId, ...acknowledged]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("reloads inside every save after two instances have read the same snapshot", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-dispatch-receipt-stale-"));
    try {
      const filePath = path.join(dir, "receipts.json");
      const seed = await new FileWorkflowDispatchPolicyPromotionReceiptStore(filePath).save(receipt("seed"));
      const first = new FileWorkflowDispatchPolicyPromotionReceiptStore(filePath);
      const second = new FileWorkflowDispatchPolicyPromotionReceiptStore(filePath);
      await Promise.all([first.list(), second.list()]);
      const a = await first.save(receipt("a"));
      const b = await second.save(receipt("b"));
      // Repeat writes to reject a lock-only fix that still caches after its first save.
      const c = await first.save(receipt("c"));
      const d = await second.save(receipt("d"));
      await expectPersisted(filePath, [seed.receiptId, a.receiptId, b.receiptId, c.receiptId, d.receiptId]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
