// Annotation queues of servers that share one Postgres database: reviewers who ask at the same moment through different
// servers. What one server does with a queue is in annotation-queues.test.ts, on both stores. Runs only when
// OMEGA_TEST_POSTGRES_URL names a database.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { StudioRunFeedback } from "@omega/studio-protocol";
import { AT, owner, started } from "../../fixtures/run-store-contract-support.js";
import {
  createPostgresStudioRunStore,
  dropPostgresStudioRunStoreSchema,
  type PostgresStudioRunStore,
} from "../runs/postgres-run-store.js";
import type { AnnotationQueueReview } from "./store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SOON = "2026-11-18T00:30:00.000Z";
const everywhere = () => true;

describe.skipIf(url === undefined || url === "")(
  "annotation queues of two servers (OMEGA_TEST_POSTGRES_URL)",
  () => {
    const schema = `omega_queues_shared_${process.pid}`;
    let a: PostgresStudioRunStore, b: PostgresStudioRunStore;
    const runs = Array.from({ length: 8 }, (_, index) => `run-${String(index)}`);
    const queue = (id: string) => ({
      protocol: "studio-annotation-queue/1" as const,
      id,
      name: id,
      description: null,
      instructions: null,
      feedbackKeys: null,
      createdAt: AT,
      actor: "ann",
    });
    beforeAll(async () => {
      [a, b] = [
        await createPostgresStudioRunStore(url!, { schema, max: 6 }),
        await createPostgresStudioRunStore(url!, { schema, max: 6 }),
      ];
      for (const id of runs) await a.index.start(started(id), owner(`${id}-1`));
    }, 60_000);
    afterAll(async () => {
      await a.close();
      await b.close();
      await dropPostgresStudioRunStoreSchema(url!, schema);
    });
    const filled = async (id: string) => {
      expect(await a.annotationQueues.create(queue(id))).toBe(true);
      let n = 0;
      expect(
        await a.annotationQueues.addItems(
          id,
          runs,
          everywhere,
          () => `${id}-item-${String((n += 1))}`,
          AT,
        ),
      ).toEqual({ added: 8, skipped: [] });
    };

    it("creates one queue of a name, and queues a run once", async () => {
      expect(
        (
          await Promise.all(
            [a, b, a, b].map((server, index) =>
              server.annotationQueues.create({ ...queue(`same-${String(index)}`), name: "same" }),
            ),
          )
        ).filter(Boolean),
      ).toHaveLength(1);
      await a.annotationQueues.create(queue("once"));
      const added = await Promise.all(
        [a, b].map((server, index) =>
          server.annotationQueues.addItems(
            "once",
            ["run-0", "absent"],
            everywhere,
            () => `once-${String(index)}-${String(Math.random())}`,
            AT,
          ),
        ),
      );
      expect(added.map((result) => result.added).sort()).toEqual([0, 1]);
      expect(added.flatMap((result) => result.skipped.map((item) => item.reason)).sort()).toEqual([
        "already_queued",
        "not_found",
        "not_found",
      ]);
    });

    it("adds the same runs in opposite order at the same moment, and none to a queue that is gone", async () => {
      let n = 0;
      const add = (server: PostgresStudioRunStore, id: string, ids: readonly string[]) =>
        server.annotationQueues.addItems(
          id,
          ids,
          everywhere,
          () => `order-${String((n += 1))}`,
          AT,
        );
      for (let time = 0; time < 12; time += 1) {
        const id = `order-of-${String(time)}`;
        await a.annotationQueues.create(queue(id));
        const added = await Promise.all([add(a, id, runs), add(b, id, runs.toReversed())]);
        expect(added.map((result) => result.added).sort()).toEqual([0, 8]);
      }
      expect(await add(a, "gone", ["run-0"])).toEqual({
        added: 0,
        skipped: [{ runId: "run-0", reason: "not_found" }],
      });
    }, 30_000);

    it("gives every reviewer another item, and the same one again to who holds it", async () => {
      await filled("claims");
      const claim = (index: number) =>
        (index % 2 === 0 ? a : b).annotationQueues.claim(
          "claims",
          `reviewer-${String(index)}`,
          AT,
          SOON,
          everywhere,
        );
      const claimed = await Promise.all(runs.map((_, index) => claim(index)));
      expect(new Set(claimed.map((item) => item?.id)).size).toBe(8);
      expect(
        await b.annotationQueues.claim("claims", "one-more", AT, SOON, everywhere),
      ).toBeUndefined();
      expect((await claim(3))?.id).toBe(claimed[3]?.id);
    });

    it("takes one review of an item, with its feedback or without any", async () => {
      await filled("reviews");
      const entry = (runId: string, id: string): StudioRunFeedback => ({
        protocol: "studio-run-feedback/1",
        id,
        runId,
        key: "ok",
        score: 1,
        value: null,
        comment: null,
        correction: null,
        source: "api",
        actor: "ann",
        createdAt: AT,
      });
      const review = (id: string, limit = 100): AnnotationQueueReview => ({
        visible: everywhere,
        limit,
        full: () => new Error("full"),
        reviewer: id,
        now: AT,
        note: "seen",
        feedback: (item) => {
          if (item === undefined || item.status === "done") throw new Error("reviewed");
          return [entry(item.runId, `${id}-1`), entry(item.runId, `${id}-2`)];
        },
      });
      const outcomes = await Promise.allSettled([
        a.annotationQueues.review("reviews", "reviews-item-1", review("first")),
        b.annotationQueues.review("reviews", "reviews-item-1", review("second")),
      ]);
      expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect((await a.feedback.page("run-0", { limit: 10 })).items).toHaveLength(2);
      await expect(
        b.annotationQueues.review("reviews", "reviews-item-2", review("third", 1)),
      ).rejects.toThrow("full");
      expect((await a.feedback.page("run-1", { limit: 10 })).items).toEqual([]);
      expect((await a.annotationQueues.item("reviews", "reviews-item-2"))?.status).toBe("pending");
      expect(await b.annotationQueues.counts("reviews")).toEqual({ pending: 7, done: 1 });
    });

    it("pages a long queue, and loses an item with its run", async () => {
      await filled("pages");
      const odd = (runId: string) => Promise.resolve(Number(runId.slice(4)) % 2 === 1);
      const first = await b.annotationQueues.itemPage("pages", { limit: 3 }, odd);
      const rest = await a.annotationQueues.itemPage(
        "pages",
        { limit: 3, after: first.last! },
        odd,
      );
      expect([
        first.items.map((item) => item.runId),
        first.more,
        rest.items.map((item) => item.runId),
        rest.more,
      ]).toEqual([["run-7", "run-5", "run-3"], true, ["run-1"], false]);
      await a.deletion.deleteRun({ runId: "run-7", at: AT, check: () => undefined });
      expect(await b.annotationQueues.itemRunIds("pages")).not.toContain("run-7");
    });
  },
);
