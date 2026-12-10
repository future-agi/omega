import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  FileWorkflowCommunicationPolicyStore,
  createWorkflowCommunicationPolicyRecord,
  type WorkflowCommunicationPolicyCreateInput,
  type WorkflowCommunicationPolicyRecord
} from "./workflow-communication-policies.js";

function policyInput(policyId: string): WorkflowCommunicationPolicyCreateInput {
  return { policyId, profile: { id: `${policyId}-profile`, minHandoffs: 1 } };
}

async function withPolicyFile(
  run: (filePath: string, seed: WorkflowCommunicationPolicyRecord) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-communication-policy-race-"));
  try {
    const filePath = path.join(dir, "policies.json");
    const seed = createWorkflowCommunicationPolicyRecord(policyInput("seed"));
    await writeFile(filePath, `${JSON.stringify({ version: 1, policies: [seed] })}\n`, "utf8");
    await run(filePath, seed);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function expectPersistedIds(filePath: string, ids: readonly string[]): Promise<void> {
  const records = await new FileWorkflowCommunicationPolicyStore(filePath).list();
  expect(records.map((record) => record.id).sort()).toEqual([...ids].sort());
}

describe("FileWorkflowCommunicationPolicyStore concurrent persistence", () => {
  it("retains 30 acknowledged saves while four readers poll the same cold instance", async () => {
    await withPolicyFile(async (filePath, seed) => {
      const store = new FileWorkflowCommunicationPolicyStore(filePath);
      const acknowledged: string[] = [];
      let writing = true;
      // Start save before the readers so their initial loads can finish during its flush.
      const writer = (async () => {
        try {
          for (let index = 0; index < 30; index += 1) {
            acknowledged.push((await store.save(policyInput(`read-race-${index}`))).id);
          }
        } finally {
          writing = false;
        }
      })();
      const readers = Array.from({ length: 4 }, async (_, reader) => {
        do {
          if (reader % 3 === 0) await store.list();
          else if (reader % 3 === 1) await store.get(seed.id);
          else await store.latest();
          // RC1 caches reads after load; yield instead of starving the writer's I/O.
          await yieldTurn();
        } while (writing);
      });
      const outcomes = await Promise.allSettled([writer, ...readers]);
      expect(outcomes.filter((outcome) => outcome.status === "rejected")).toEqual([]);
      expect(acknowledged).toHaveLength(30);
      await expectPersistedIds(filePath, [seed.id, ...acknowledged]);
    });
  }, 30_000);

  it.each([1, 2])("retains simultaneous saves through %i store instance(s)", async (instanceCount) => {
    await withPolicyFile(async (filePath, seed) => {
      const stores = Array.from({ length: instanceCount }, () => new FileWorkflowCommunicationPolicyStore(filePath));
      await Promise.all(stores.map((store) => store.list()));
      const outcomes = await Promise.allSettled(Array.from({ length: 30 }, (_, index) =>
        stores[index % instanceCount]!.save(policyInput(`concurrent-${index}`))
      ));
      // Wait for all writes before asserting or cleaning up, including RC1 rename failures.
      expect(outcomes.filter((outcome) => outcome.status === "rejected")).toEqual([]);
      const acknowledged = outcomes.flatMap((outcome) => outcome.status === "fulfilled" ? [outcome.value.id] : []);
      expect(acknowledged).toHaveLength(30);
      await expectPersistedIds(filePath, [seed.id, ...acknowledged]);
    });
  }, 30_000);

  it("merges acknowledged saves from two already-loaded writers", async () => {
    await withPolicyFile(async (filePath, seed) => {
      const first = new FileWorkflowCommunicationPolicyStore(filePath);
      const second = new FileWorkflowCommunicationPolicyStore(filePath);
      await Promise.all([first.list(), second.list()]);
      // This interleaving loses the first save on RC1 even without temp-file collisions.
      const left = await first.save(policyInput("left"));
      const right = await second.save(policyInput("right"));
      await expectPersistedIds(filePath, [seed.id, left.id, right.id]);
      expect(await first.get(right.id)).toMatchObject({ id: right.id });
      expect(await second.latest({ policyId: "left", status: "candidate" })).toMatchObject({ id: left.id });
      expect(await first.list()).toHaveLength(3);
    });
  }, 30_000);

  it("reviews fresh records without erasing another writer's saves or review metadata", async () => {
    await withPolicyFile(async (filePath, seed) => {
      const first = new FileWorkflowCommunicationPolicyStore(filePath);
      const second = new FileWorkflowCommunicationPolicyStore(filePath);
      await Promise.all([first.list(), second.list()]);
      await first.promote(seed.id, { reviewerId: "reviewer-one", metadata: { approval: "checked" } });
      const added = await first.save(policyInput("added-before-review"));
      const reviewed = await second.review(seed.id, { status: "accepted", reviewNotes: "confirmed" });
      expect(reviewed).toMatchObject({ reviewerId: "reviewer-one", metadata: { approval: "checked" } });
      await first.retire(seed.id);
      await expectPersistedIds(filePath, [seed.id, added.id]);
      expect(await new FileWorkflowCommunicationPolicyStore(filePath).get(seed.id)).toMatchObject({
        status: "retired", reviewerId: "reviewer-one", reviewNotes: "confirmed", metadata: { approval: "checked" }
      });
    });
  }, 30_000);
});
