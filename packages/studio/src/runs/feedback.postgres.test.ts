// Feedback on runs through two servers that share one Postgres database, as two copies of `omega serve --run-store-url` do.
// Runs only when OMEGA_TEST_POSTGRES_URL names a database.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  STUDIO_RUN_FEEDBACK_LIMITS,
  STUDIO_RUN_FEEDBACK_PROTOCOL,
  StudioClient,
  type StudioRunFeedback,
} from "@omega/studio-protocol";
import { AT, checkpoint, owner, started } from "../../fixtures/run-store-contract-support.js";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { openPostgresPool } from "./postgres-connection.js";
import {
  createPostgresStudioRunStore,
  dropPostgresStudioRunStoreSchema,
  type PostgresStudioRunStore,
} from "./postgres-run-store.js";
import { openStudioRunStoreUrl } from "./run-store-url.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));

describe.skipIf(url === undefined || url === "")(
  "feedback on runs in Postgres (OMEGA_TEST_POSTGRES_URL)",
  () => {
    const cleanups: Array<() => unknown> = [];
    const closeAll = async () => {
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    };

    describe("two servers on one database", () => {
      let a: StudioClient, b: StudioClient, runId: string;
      beforeAll(async () => {
        const schema = `omega_feedback_served_${process.pid}`;
        cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
        const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
        const serve = async () => {
          const dir = await mkdtemp(path.join(tmpdir(), "studio-feedback-pg-"));
          cleanups.push(() => rm(dir, { recursive: true, force: true }));
          const remote = await openStudioRunStoreUrl(url!, {
            schema,
            masks: { key: Buffer.alloc(32, 7), deployment: "feedback" },
          });
          const devStore = await StudioDevStore.open({
            location: path.join(dir, "studio.sqlite"),
            runStore: remote.store,
            runs: remote.runs,
          });
          const server = await startStudioServer({
            project,
            devStore,
            ...(remote.masks === undefined ? {} : { sharedMasks: remote.masks }),
          });
          cleanups.push(
            () => remote.close(),
            () => devStore.close(),
            () => server.close(),
          );
          return new StudioClient({ baseUrl: server.url, token: server.token });
        };
        a = await serve();
        b = await serve();
        runId = (await a.run({ entry: "router", input: { question: "Which lane?" } })).id;
      }, 60_000);
      afterAll(closeAll, 60_000);

      it("keep, page, find, count and delete the same feedback, and lose it with its run", async () => {
        const { feedback: thumbs } = await a.send<{ feedback: StudioRunFeedback }>(
          "POST",
          `/studio/v1/runs/${runId}/feedback`,
          { key: "thumbs", value: true, comment: "good" },
        );
        const { feedback: score } = await b.send<{ feedback: StudioRunFeedback }>(
          "POST",
          `/studio/v1/runs/${runId}/feedback`,
          { key: "correctness", score: 0.5 },
        );
        expect((await b.listRunFeedback(runId)).feedback.map((item) => item.id)).toEqual([
          score.id,
          thumbs.id,
        ]);
        const first = await a.send<{ feedback: StudioRunFeedback[]; nextCursor: string }>(
          "GET",
          `/studio/v1/runs/${runId}/feedback?limit=1`,
        );
        const second = await b.send<{ feedback: StudioRunFeedback[]; nextCursor: null }>(
          "GET",
          `/studio/v1/runs/${runId}/feedback?limit=1&cursor=${first.nextCursor}`,
        );
        expect([first.feedback[0]?.id, second.feedback[0]?.id, second.nextCursor]).toEqual([
          score.id,
          thumbs.id,
          null,
        ]);
        const found = async (client: StudioClient, filter: string) =>
          (
            await client.send<{ runs: { id: string }[] }>("GET", `/studio/v1/runs?${filter}`)
          ).runs.map((run) => run.id);
        expect([
          await found(b, "feedbackKey=thumbs"),
          await found(b, "feedbackKey=thumbs&feedbackValue=true"),
          await found(b, "feedbackKey=thumbs&feedbackValue=false"),
        ]).toEqual([[runId], [runId], []]);
        expect(JSON.stringify(await b.send("GET", "/studio/v1/runs/analytics"))).toContain(
          '"correctness"',
        );
        await b.send("DELETE", `/studio/v1/runs/${runId}/feedback/${thumbs.id}`);
        expect((await a.listRunFeedback(runId)).feedback.map((item) => item.id)).toEqual([
          score.id,
        ]);
        await a.send("DELETE", `/studio/v1/runs/${runId}`);
        await expect(b.listRunFeedback(runId)).rejects.toMatchObject({ status: 404 });
        expect(await found(b, "feedbackKey=correctness")).toEqual([]);
      }, 60_000);
    });

    describe("the store", () => {
      const schema = `omega_feedback_${process.pid}`;
      let store: PostgresStudioRunStore, other: PostgresStudioRunStore;
      const item = (runId: string, index: number): StudioRunFeedback => ({
        protocol: STUDIO_RUN_FEEDBACK_PROTOCOL,
        id: `feedback_${runId}_${String(index)}`,
        runId,
        key: "note",
        score: null,
        value: "a \u0000 b",
        comment: "half \ud83d",
        correction: null,
        source: "api",
        actor: "local",
        createdAt: AT,
      });
      beforeAll(async () => {
        cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
        store = await createPostgresStudioRunStore(url!, { schema, max: 4 });
        cleanups.push(() => store.close());
        other = await createPostgresStudioRunStore(url!, { schema, max: 4 });
        cleanups.push(() => other.close());
        await store.index.start(started("r1"), owner("a1"));
        await store.index.settle("r1", owner("a1"), "succeeded", {
          steps: [],
          checkpoints: [checkpoint("c1")],
          at: AT,
        });
      }, 60_000);
      afterAll(closeAll, 60_000);

      it("never passes the limit of a run, also when two servers write at once, and refuses a run that is gone", async () => {
        const limit = Math.min(5, STUDIO_RUN_FEEDBACK_LIMITS.items);
        const outcomes = await Promise.all(
          Array.from({ length: 12 }, (_, index) =>
            (index % 2 === 0 ? store : other).feedback.save(item("r1", index), limit),
          ),
        );
        expect(outcomes.filter((outcome) => outcome === "saved")).toHaveLength(limit);
        expect(outcomes.filter((outcome) => outcome === "full")).toHaveLength(12 - limit);
        expect((await other.feedback.page("r1", { limit: 100 })).items).toHaveLength(limit);
        expect([...(await store.feedback.runsWith("note", "a \u0000 b"))]).toEqual(["r1"]);
        expect(await store.feedback.save(item("absent", 1), limit)).toBe("gone");
      });

      it.each(["a new database", "a database from before the table"])(
        "is made once when servers start together on %s",
        async (which) => {
          const fresh = `omega_feedback_start_${process.pid}_${which.length}`;
          cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, fresh));
          if (which !== "a new database") {
            await (await createPostgresStudioRunStore(url!, { schema: fresh, max: 1 })).close();
            const pool = await openPostgresPool(url!, fresh, 1);
            try {
              await pool.query("DROP TABLE studio_run_feedback");
            } finally {
              await pool.end();
            }
          }
          const opened = await Promise.all(
            Array.from({ length: 8 }, () =>
              createPostgresStudioRunStore(url!, { schema: fresh, max: 2 }),
            ),
          );
          expect(
            await Promise.all(opened.map((server) => server.feedback.runsWith("note"))),
          ).toEqual(opened.map(() => new Set()));
          await Promise.all(opened.map((server) => server.close()));
        },
        60_000,
      );

      it("leaves the schema's version as it is, so an older release opens the database too", async () => {
        const pool = await openPostgresPool(url!, schema, 1);
        try {
          expect(
            (await pool.query("SELECT MAX(version) AS version FROM studio_schema_migrations")).rows,
          ).toEqual([{ version: 18 }]);
          await pool.query("DELETE FROM studio_runs WHERE id = 'r1'"); // As a release that does not know the table deletes a run.
          expect(
            (await pool.query("SELECT COUNT(*)::int AS n FROM studio_run_feedback")).rows,
          ).toEqual([{ n: 0 }]);
        } finally {
          await pool.end();
        }
      });
    });
  },
);
