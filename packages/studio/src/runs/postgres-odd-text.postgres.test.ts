// Runs whose texts hold a NUL or half of an emoji, on a real Postgres server: their rows are text and keep them, and the
// statements that look into those rows go on working. Runs only when
// OMEGA_TEST_POSTGRES_URL names a database.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AT,
  TRACE,
  checkpoint,
  owner,
  started,
} from "../../fixtures/run-store-contract-support.js";
import {
  createPostgresStudioRunStore,
  dropPostgresStudioRunStoreSchema,
  type PostgresStudioRunStore,
} from "./postgres-run-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const ODD = "a NUL \u0000 and half \ud83d";
const HOOK = "https://hooks.example.test/done";

describe.skipIf(url === undefined || url === "")(
  "texts that the JSON functions of Postgres refuse (OMEGA_TEST_POSTGRES_URL)",
  () => {
    const schema = `omega_odd_text_${process.pid}`;
    let store: PostgresStudioRunStore;
    beforeAll(async () => {
      store = await createPostgresStudioRunStore(url!, {
        schema,
        max: 4,
        runEvents: {
          environment: "production",
          revision: 3,
          directOrigins: ["https://hooks.example.test"],
        },
      });
      await store.index.start(
        started("odd", {
          input: { input: { text: ODD, chat: { after: "first" } } },
          workflow: { ...started("odd").workflow, name: ODD },
        } as never),
        owner("a1"),
      );
      const event = { timestamp: AT, workflowId: "flow", workflowRunId: "odd", traceId: TRACE };
      await store.events.append("odd", "a1", {
        ...event,
        kind: "workflow.started",
        metadata: { note: ODD },
      });
      await store.events.append("odd", "a1", {
        ...event,
        kind: "studio.model.called",
        metadata: { modelCall: { callId: "model_run_1_1", content: ODD } },
      });
      await store.events.append("odd", "a1", {
        ...event,
        kind: "workflow.step.finished",
        step: { runtimeRunId: "run_2", output: `${ODD} "runtimeRunId":"run_3"` },
      });
      await store.notices.setWebhook("odd", { webhook: HOOK, webhookContext: { note: ODD } });
      await store.index.settle("odd", owner("a1"), "succeeded", {
        steps: [],
        checkpoints: [checkpoint("c1")],
        at: AT,
      });
    });
    afterAll(async () => {
      await store.close();
      await dropPostgresStudioRunStoreSchema(url!, schema);
    });

    it("keeps them in the run's own rows", async () => {
      expect((await store.index.get("odd"))?.input).toMatchObject({ input: { text: ODD } });
      expect((await store.events.list("odd"))[0]?.event).toMatchObject({ metadata: { note: ODD } });
    });

    it("shows the run's notice", async () => {
      expect((await store.policies.get("odd"))?.runEvents).toMatchObject([
        { attempt: 1, event: "run.completed", state: "pending" },
      ]);
    });

    it("finds the run of an agent run, by a call or a step, and not by a text that quotes one", async () => {
      expect(await store.events.workflowRunOfAgent("run_1")).toBe("odd");
      expect(await store.events.workflowRunOfAgent("run_2")).toBe("odd");
      expect(await store.events.workflowRunOfAgent("run_3")).toBeUndefined();
    });

    it("takes a thread name with a NUL", async () => {
      await store.threads.create({
        id: "t1",
        entryId: "flow",
        name: "a\u0000b",
        metadata: { note: ODD },
        createdAt: AT,
        updatedAt: AT,
      } as never);
      expect(await store.threads.get("t1")).toMatchObject({
        name: "a\ufffdb",
        metadata: { note: ODD },
      });
    });

    it("deletes a run, names the turns that came after it, and takes an aged run away", async () => {
      for (const id of ["first", "second"]) {
        await store.index.start(started(id), owner("a1"));
        await store.index.settle(id, owner("a1"), "succeeded", {
          steps: [],
          checkpoints: [checkpoint("c1")],
          at: AT,
        });
      }
      const after: unknown[] = [];
      await store.deletion.deleteRun({
        runId: "first",
        at: AT,
        check: ({ dependents }) => {
          after.push(...dependents);
        },
      });
      expect(after).toMatchObject([{ input: { text: ODD } }]);
      await store.deletion.deleteRun({
        runId: "second",
        at: AT,
        check: ({ dependents }) => {
          expect(dependents).toEqual([]);
        },
      });
      // The runs of an Omega Agents session stay, by their workflow's mark or by their first event's.
      for (const [id, workflow, metadata] of [
        [
          "agent-1",
          { ...started("x").workflow, name: ODD, metadata: { studioAdapter: "omega-agent" } },
          {},
        ],
        ["agent-2", started("x").workflow, { omegaAgentSessionId: ODD }],
      ] as const) {
        await store.index.start(started(id, { workflow }), owner("a1"));
        await store.events.append(id, "a1", { kind: "workflow.started", timestamp: AT, metadata });
        await store.index.settle(id, owner("a1"), "succeeded", {
          steps: [],
          checkpoints: [checkpoint("c1")],
          at: AT,
        });
      }
      const report = await store.retention.apply({ now: new Date("2030-01-01T00:00:00.000Z") });
      expect({ deleted: report.deletedRunIds, kept: [...report.skippedRunIds].sort() }).toEqual({
        deleted: ["odd"],
        kept: ["agent-1", "agent-2"],
      });
    });
  },
);
