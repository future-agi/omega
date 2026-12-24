/**
 * An episode kept from a trajectory leads back to it: an id of plain digits is not masked as a card, phone or social
 * security number. The text of the episode is scrubbed as before. Synthetic values only.
 */
import { describe, expect, it } from "vitest";
import { luhnValid } from "./guards/index.js";
import { InMemoryMemoryStore } from "./stores/memory.js";
import {
  TRAJECT_EPISODE_METADATA_KEY,
  createTrajectMemoryBridge,
  type TrajectRecordLike,
} from "./traject-memory-bridge.js";
import type { JsonObject } from "./types.js";

/** An id of `length` digits that passes the card check. */
function cardShapedId(length: number): string {
  const stem = "4".padEnd(length - 1, "1");
  for (let last = 0; last < 10; last += 1) if (luhnValid(`${stem}${last}`)) return `${stem}${last}`;
  throw new Error("no check digit");
}
const CARD = "4242424242424242";
const KEY = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");

function bridgeFor(id: string, change: Partial<TrajectRecordLike> = {}, action = "read_file") {
  const trajectory = {
    trajectoryId: id,
    runId: id,
    agentId: id,
    orgId: "org",
    tenantId: "org",
    surface: "harness",
    status: "succeeded",
    totalReward: 1,
    causalLift: 0,
    pcaeReceiptIds: [id],
    steps: [
      {
        stepIndex: 0,
        stateDigest: "d0",
        action: { kind: "tool", name: action },
        outcome: { reward: 1, ok: true },
        pcaeReceiptId: id,
      },
    ],
    ...change,
  } as unknown as TrajectRecordLike;
  const trajectDb = {
    getTrajectory: (wanted: string) => (wanted === id ? trajectory : undefined),
    forkAtStep: async () => {
      throw new Error("not used");
    },
  };
  const memoryStore = new InMemoryMemoryStore();
  return {
    trajectDb,
    memoryStore,
    bridge: createTrajectMemoryBridge({ trajectDb: trajectDb as never, memoryStore }),
  };
}

describe("the ids of a trajectory episode", () => {
  it.each([13, 14, 15, 16, 17, 18, 19].map(cardShapedId).concat("+15555550123", "123-45-6789"))(
    "%s leads from the recalled episode back to its trajectory",
    async (id) => {
      const { trajectDb, bridge } = bridgeFor(id);
      const { record } = await bridge.persistTrajectoryEpisode(id);
      expect(record.agentId).toBe(id);
      const [episode] = await bridge.recallTrajectoryEpisodes({
        text: "trajectory episode harness read_file",
        scopes: ["agent"],
        agentId: id,
        orgId: "org",
      });
      expect(episode).toMatchObject({
        memoryId: record.id,
        trajectoryId: id,
        agentId: id,
        pcaeReceiptIds: [id],
      });
      expect(episode!.stepPointers[0]!.pcaeReceiptId).toBe(id);
      expect((record.metadata![TRAJECT_EPISODE_METADATA_KEY] as JsonObject).runId).toBe(id);
      expect(trajectDb.getTrajectory(episode!.trajectoryId)).toBeDefined();
    },
  );

  it("still recalls an episode whose ids were masked by an older version, and keeps its trajectory again with the true id", async () => {
    const id = cardShapedId(16);
    const { bridge, memoryStore } = bridgeFor(id);
    const old =
      await bridgeFor("[REDACTED_CARD]").bridge.persistTrajectoryEpisode("[REDACTED_CARD]");
    await memoryStore.importPortableState({
      blocks: [],
      links: [],
      operations: [],
      records: [old.record],
    });
    const recall = (agentId: string) =>
      bridge.recallTrajectoryEpisodes({
        text: "trajectory episode harness read_file",
        scopes: ["agent"],
        agentId,
        orgId: "org",
      });
    expect((await recall("[REDACTED_CARD]"))[0]).toMatchObject({
      memoryId: old.record.id,
      trajectoryId: "[REDACTED_CARD]",
    });
    await bridge.persistTrajectoryEpisode(id);
    expect((await recall(id))[0]).toMatchObject({ trajectoryId: id });
    expect(await memoryStore.delete(old.record.id)).toBe(true);
  });

  it("still scrubs a card number in the text, a tag and a step, and a key or an email address used as an id", async () => {
    const { bridge, memoryStore } = bridgeFor(
      "trj_1",
      { runId: KEY, agentId: "ada@example.com" },
      `pay ${CARD}`,
    );
    await bridge.persistTrajectoryEpisode("trj_1", {
      summaryPrefix: `Paid with ${CARD}`,
      tags: [CARD],
    });
    const stored = JSON.stringify(await memoryStore.list());
    expect(stored).toContain("trj_1");
    for (const value of [CARD, KEY, "ada@example.com"]) expect(stored).not.toContain(value);
  });

  it("still scrubs a value the caller named as sensitive in an id", async () => {
    const id = cardShapedId(16);
    const { bridge, memoryStore } = bridgeFor(id);
    await bridge.persistTrajectoryEpisode(id, { customSensitiveStrings: [id] });
    expect(JSON.stringify(await memoryStore.list())).not.toContain(id);
  });
});
