/**
 * Known issue 62: `runOmegaDurableTaskEpoch` did not claim an activity or `memory_write` step before running it, so two
 * drivers on one task, epoch and key both ran the side effect while its record was `started`. Now the step is claimed
 * with a leased claim written on its `started` record; a second driver inside the lease does not run it and gets a failed
 * step receipt, and an ended lease (or a started record with no claim) can be taken over.
 *
 * Each test below fails at 29d60114f130, except the one marked "unchanged". The "takes over on purpose" tests also fail
 * at the first claim fix (ea79d5adab39), which had no way to re-drive a step whose driver is known dead inside its lease.
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  FileOmegaDurableTaskJournalStore,
  InMemoryMemoryStore,
  InMemoryOmegaDurableTaskJournalStore,
  applyOmegaDurableTaskMemoryWriteStep,
  createOmegaDurableTaskMemoryWriteStep,
  runOmegaDurableTaskEpoch,
  type ContextLease,
  type OmegaDurableTaskJournalStore
} from "./index.js";

const IDS = { taskId: "charge-cards", epochId: "2026-11-19" } as const;
const AT = "2026-11-19T09:00:00.000Z";

/** An activity whose first call waits on `release`; later calls return at once. Counts every call. */
function slowFirstCall() {
  let calls = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered: () => void = () => undefined;
  const firstEntered = new Promise<void>((resolve) => { entered = resolve; });
  return {
    get calls() { return calls; },
    release: () => release(),
    firstEntered,
    step: {
      stepId: "charge",
      stepKind: "activity" as const,
      input: { amountUsd: 42 },
      handler: async () => {
        calls += 1;
        if (calls === 1) {
          entered();
          await gate;
        }
        return { result: { charged: true, call: calls } };
      }
    }
  };
}

const drive = (journal: OmegaDurableTaskJournalStore, step: ReturnType<typeof slowFirstCall>["step"], extra: { claimLeaseMs?: number } = {}) =>
  runOmegaDurableTaskEpoch({ ...IDS, journal, steps: [step], ...extra });

describe("a second durable-task driver does not run a step another driver claimed", () => {
  it("a driver that arrives while the first is inside the activity gets a failed receipt and the effect runs once", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const slow = slowFirstCall();
    const first = drive(journal, slow.step);
    await slow.firstEntered;
    const second = await drive(journal, slow.step);
    expect(slow.calls).toBe(1);
    expect(second.steps).toHaveLength(1);
    expect(second.steps[0]).toMatchObject({ stepId: "charge", status: "failed", replayed: false });
    expect(second.steps[0]?.error).toMatch(/claimed by another driver/);
    expect((await journal.get(second.steps[0]!.idempotencyKey))?.status).toBe("started");
    slow.release();
    const done = await first;
    expect(done.steps[0]).toMatchObject({ status: "succeeded", result: { charged: true, call: 1 } });
    expect((await journal.list(IDS)).map((record) => record.status)).toEqual(["succeeded"]);
  });

  it("two drivers that start together on an empty journal: one runs the activity, the other is refused", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    let effects = 0;
    const step = { stepId: "charge", stepKind: "activity" as const, input: { amountUsd: 42 }, handler: async () => {
      effects += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { result: { charged: true } };
    } };
    const receipts = await Promise.all([drive(journal, step), drive(journal, step)]);
    expect(effects).toBe(1);
    expect(receipts.map((receipt) => receipt.steps[0]?.status).sort()).toEqual(["failed", "succeeded"]);
    expect(receipts.flatMap((receipt) => receipt.steps).find((entry) => entry.status === "failed")?.error).toMatch(/claimed by another driver/);
  });

  it("the file journal refuses the second driver the same way", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "omega-ki62-"));
    try {
      const journal = new FileOmegaDurableTaskJournalStore(path.join(dir, "journal.json"));
      let effects = 0;
      const step = { stepId: "charge", stepKind: "activity" as const, handler: async () => {
        effects += 1;
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { result: { charged: true } };
      } };
      const receipts = await Promise.all([drive(journal, step), drive(journal, step), drive(journal, step)]);
      expect(effects).toBe(1);
      expect(receipts.map((receipt) => receipt.steps[0]?.status).sort()).toEqual(["failed", "failed", "succeeded"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("two drivers writing the same memory_write step: one record is written", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null });
    const block = await memory.createBlock({ label: "digest", content: "", scope: "agent", agentIds: ["digest-bot"] });
    const lease: ContextLease = {
      id: "lease-digest", issuer: { id: "lead" }, holder: { id: "digest-bot", agentId: "digest-bot" },
      refs: [{ kind: "memory", id: block.id }], permissions: ["write_back"], createdAt: AT
    };
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const run = () => runOmegaDurableTaskEpoch({
      ...IDS, journal, at: AT,
      steps: [createOmegaDurableTaskMemoryWriteStep({
        stepId: "remember", memory, lease, actorAgentId: "digest-bot",
        record: { scope: "agent", agentId: "digest-bot", kind: "semantic", content: "note", tags: [], importance: 0.8 }
      })]
    });
    const receipts = await Promise.all([run(), run()]);
    expect((await memory.list()).length).toBe(1);
    expect(receipts.map((receipt) => receipt.steps[0]?.status).sort()).toEqual(["failed", "succeeded"]);
    expect(receipts.flatMap((receipt) => receipt.steps).find((entry) => entry.status === "failed")?.error).toMatch(/claimed by another driver/);
  });

  it("a driver takes the step over once the first claim's lease has ended", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const slow = slowFirstCall();
    const first = drive(journal, slow.step, { claimLeaseMs: 5 });
    await slow.firstEntered;
    await new Promise((resolve) => setTimeout(resolve, 25));
    const second = await drive(journal, slow.step, { claimLeaseMs: 5 });
    expect(second.steps[0]).toMatchObject({ status: "succeeded", result: { charged: true, call: 2 } });
    expect(slow.calls).toBe(2);
    slow.release();
    await first;
  });

  it("unchanged: a started record with no claim (a crashed driver of an older version) is run again", async () => {
    const quick = { stepId: "charge", stepKind: "activity" as const, input: { amountUsd: 42 }, handler: async () => ({ result: { charged: true } }) };
    const key = (await drive(new InMemoryOmegaDurableTaskJournalStore(), quick)).steps[0]!.idempotencyKey;
    const orphan = new InMemoryOmegaDurableTaskJournalStore();
    await orphan.save({ ...IDS, stepId: "charge", idempotencyKey: key, stepKind: "activity", status: "started", input: { amountUsd: 42 }, metadata: { sequence: 1 } });
    const receipt = await drive(orphan, quick);
    expect(receipt.steps[0]).toMatchObject({ status: "succeeded" });
  });
});

/** A step whose handler never returns: its driver holds a live claim, as a killed process's would. */
const hangs = { stepId: "ship", stepKind: "activity" as const, input: { orderId: "1042" }, handler: () => new Promise<never>(() => undefined) };

/** The same step, answering at once and counting its calls. */
function answers() {
  let calls = 0;
  return {
    get calls() { return calls; },
    step: { stepId: "ship", stepKind: "activity" as const, input: { orderId: "1042" }, handler: async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { result: { shipped: true } };
    } }
  };
}

/** Start a driver that hangs inside "ship" and wait until its claim is saved. */
async function crashInsideShip(journal: OmegaDurableTaskJournalStore) {
  void runOmegaDurableTaskEpoch({ ...IDS, journal, steps: [hangs] });
  while ((await journal.list({ stepId: "ship" })).length === 0) await new Promise((resolve) => setImmediate(resolve));
  const [record] = await journal.list({ stepId: "ship" });
  return record!;
}

async function digestWrite() {
  const memory = new InMemoryMemoryStore({ embedder: null });
  const block = await memory.createBlock({ label: "digest", content: "", scope: "agent", agentIds: ["digest-bot"] });
  const lease: ContextLease = {
    id: "lease-digest", issuer: { id: "lead" }, holder: { id: "digest-bot", agentId: "digest-bot" },
    refs: [{ kind: "memory", id: block.id }], permissions: ["write_back"], createdAt: AT
  };
  const record = { scope: "agent" as const, agentId: "digest-bot", kind: "semantic" as const, content: "note", tags: [], importance: 0.8 };
  return { memory, lease, record };
}

describe("a re-drive takes over a live claim on purpose (takeOverStepIds, takeOverClaim)", () => {
  it("a re-drive that names the step in takeOverStepIds runs it; one that does not is refused and runs nothing", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const held = await crashInsideShip(journal);
    const carrier = answers();
    const refused = await runOmegaDurableTaskEpoch({ ...IDS, journal, steps: [carrier.step] });
    expect(refused.steps[0]).toMatchObject({ stepId: "ship", status: "failed" });
    expect(refused.steps[0]?.error).toMatch(/claimed by another driver/);
    expect(carrier.calls).toBe(0);
    const unnamed = await runOmegaDurableTaskEpoch({ ...IDS, journal, steps: [carrier.step], takeOverStepIds: ["charge"] });
    expect(unnamed.steps[0]?.status).toBe("failed");
    expect(carrier.calls).toBe(0);
    const redriven = await runOmegaDurableTaskEpoch({ ...IDS, journal, steps: [carrier.step], takeOverStepIds: ["ship"] });
    expect(redriven.status).toBe("succeeded");
    expect(redriven.steps[0]).toMatchObject({ stepId: "ship", status: "succeeded", replayed: false, result: { shipped: true } });
    expect(redriven.steps[0]?.idempotencyKey).toBe(held.idempotencyKey);
    expect(carrier.calls).toBe(1);
  });

  it("the takeover's claim names the claim it replaced", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const held = await crashInsideShip(journal);
    const first = (held.metadata as { claim?: { id?: string } } | undefined)?.claim;
    expect(typeof first?.id).toBe("string");
    let open: () => void = () => undefined;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    let entered: () => void = () => undefined;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    const redrive = runOmegaDurableTaskEpoch({ ...IDS, journal, takeOverStepIds: ["ship"], steps: [{ ...hangs, handler: async () => {
      entered();
      await opened;
      return { result: { shipped: true } };
    } }] });
    await Promise.race([inside, redrive]); // a refused re-drive returns without entering the step
    const [record] = await journal.list({ stepId: "ship" });
    const second = (record?.metadata as { claim?: { id?: string; takesOver?: string } } | undefined)?.claim;
    expect(record?.status).toBe("started");
    expect(second?.takesOver).toBe(first?.id);
    expect(second?.id).not.toBe(first?.id);
    open();
    expect((await redrive).status).toBe("succeeded");
  });

  it("two re-drives that both take over the same claim: one runs the step, the other is refused", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    await crashInsideShip(journal);
    const carrier = answers();
    const redrive = () => runOmegaDurableTaskEpoch({ ...IDS, journal, steps: [carrier.step], takeOverStepIds: ["ship"] });
    const receipts = await Promise.all([redrive(), redrive()]);
    expect(carrier.calls).toBe(1);
    expect(receipts.map((receipt) => receipt.steps[0]?.status).sort()).toEqual(["failed", "succeeded"]);
    expect(receipts.flatMap((receipt) => receipt.steps).find((entry) => entry.status === "failed")?.error).toMatch(/claimed by another driver/);
  });

  it("applyOmegaDurableTaskMemoryWriteStep with takeOverClaim writes over the claim a write that threw left; without it the write is refused", async () => {
    const { memory, lease, record } = await digestWrite();
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const write = { ...IDS, stepId: "remember", journal, memory, lease, actorAgentId: "digest-bot", record, at: AT };
    vi.spyOn(memory, "put").mockRejectedValueOnce(new Error("disk full"));
    await expect(applyOmegaDurableTaskMemoryWriteStep(write)).rejects.toThrow("disk full");
    const refused = await applyOmegaDurableTaskMemoryWriteStep(write);
    expect(refused.status).toBe("failed");
    expect(refused.error).toMatch(/claimed by another driver/);
    expect(await memory.list()).toHaveLength(0);
    const taken = await applyOmegaDurableTaskMemoryWriteStep({ ...write, takeOverClaim: true });
    expect(taken.status).toBe("succeeded");
    expect(await memory.list()).toHaveLength(1);
  });

  it("an epoch re-drive takes over a memory_write step named in takeOverStepIds", async () => {
    const { memory, lease, record } = await digestWrite();
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const steps = [createOmegaDurableTaskMemoryWriteStep({ stepId: "remember", memory, lease, actorAgentId: "digest-bot", record })];
    vi.spyOn(memory, "put").mockRejectedValueOnce(new Error("disk full"));
    await expect(runOmegaDurableTaskEpoch({ ...IDS, journal, steps, at: AT })).rejects.toThrow("disk full");
    const refused = await runOmegaDurableTaskEpoch({ ...IDS, journal, steps, at: AT });
    expect(refused.steps[0]).toMatchObject({ stepId: "remember", status: "failed" });
    expect(refused.steps[0]?.error).toMatch(/claimed by another driver/);
    const redriven = await runOmegaDurableTaskEpoch({ ...IDS, journal, steps, at: AT, takeOverStepIds: ["remember"] });
    expect(redriven.steps[0]).toMatchObject({ stepId: "remember", status: "succeeded" });
    expect(await memory.list()).toHaveLength(1);
  });
});
